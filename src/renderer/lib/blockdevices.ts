import { execFileAsync } from "./exec-helper";

export type BlockDevicePartition = {
    /** Partition device path, e.g. "/dev/sda1" */
    path: string;
    /** Filesystem type, e.g. "ntfs"; null when none detected */
    fstype: string | null;
    /** Paths this partition is mounted at; empty when not mounted */
    mountpoints: string[];
    sizeBytes: number;
};

export type BlockDevice = {
    /** Whole-disk device path, e.g. "/dev/sda"; never a partition */
    path: string;
    /** Device model as reported by lsblk; empty string when unknown */
    model: string;
    sizeBytes: number;
    /** Math.floor(sizeBytes / 1024^3) */
    sizeGB: number;
    /** Whether the media is removable (lsblk RM == 1) */
    isRemovable: boolean;
    /** Whether this disk hosts the filesystem of the running Linux system */
    isRootDisk: boolean;
    /** Partitions on this disk */
    partitions: BlockDevicePartition[];
    /** All mountpoints of the disk's partitions and stacked volumes; useful for display */
    mountpoints: string[];
    /** True when the disk must NOT be selectable as an install target */
    blocked: boolean;
    /** Human-readable reason when blocked, otherwise null */
    blockedReason: string | null;
};

/** Raw lsblk entry shape; fields are nullable and vary between lsblk versions */
type LsblkEntry = {
    path?: string | null;
    type?: string | null;
    size?: string | null;
    fstype?: string | null;
    mountpoints?: (string | null)[] | null;
    mountpoint?: string | null; // Legacy single value from lsblk < 2.36
    model?: string | null;
    rm?: boolean | string | null;
    pkname?: string | null;
    kname?: string | null;
    name?: string | null;
    children?: LsblkEntry[] | null;
};

// lsblk sizes use decimal (SI, base-1000) units and are locale-formatted,
// so the decimal separator may be "," instead of "." (e.g. "476,9G")
const SIZE_REGEX = /^([\d.,]+)\s*([BKMGTEZY]?)$/;
const SIZE_UNITS: Record<string, number> = {
    "": 1,
    B: 1,
    K: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
    P: 1e15,
    E: 1e18,
    Z: 1e21,
    Y: 1e24,
};

/**
 * Parses an lsblk SIZE string (e.g. "500G", "476.9G", "1024B", "1.5T") into bytes.
 * Returns 0 for missing or unparseable values.
 */
export function parseLsblkSize(size: string | null | undefined): number {
    if (!size) return 0;

    const match = SIZE_REGEX.exec(size.trim());
    if (!match) return 0;

    const value = parseFloat(match[1].replace(",", "."));
    const unit = SIZE_UNITS[match[2]] ?? 1;

    return Math.round(value * unit);
}

function getErrorText(error: unknown): string {
    if (typeof error === "object" && error !== null) {
        const e = error as { message?: string; stderr?: string };
        return [e.stderr, e.message].filter(Boolean).join("\n");
    }
    return String(error);
}

/** Extracts non-null mountpoints from an lsblk entry, with a fallback for old lsblk versions */
function extractMountpoints(entry: LsblkEntry): string[] {
    if (Array.isArray(entry.mountpoints)) {
        return entry.mountpoints.filter((mp): mp is string => !!mp);
    }
    return entry.mountpoint ? [entry.mountpoint] : [];
}

/**
 * Registers an alias (e.g. "/dev/sda" or "/dev/mapper/luks-...") pointing to an
 * entry's canonical path. The first registration for a key wins, so canonical
 * paths registered before alternative names take precedence.
 */
function registerAlias(aliasIndex: Map<string, string>, alias: string | null | undefined, canonicalPath: string) {
    if (!alias || aliasIndex.has(alias)) return;
    aliasIndex.set(alias, canonicalPath);
}

/**
 * Resolves the parent path of an entry from its PKNAME. Device-mapper parents
 * are referenced by kernel name (e.g. "dm-0") while their canonical path may be
 * a /dev/mapper name, so both spellings are looked up in the alias index.
 */
function resolveParentPath(pkname: string | null | undefined, aliasIndex: Map<string, string>): string | null {
    if (!pkname) return null;
    return aliasIndex.get(`/dev/${pkname}`) ?? aliasIndex.get(`/dev/mapper/${pkname}`) ?? null;
}

/**
 * Collects the mountpoints of every descendant of the given path, including
 * stacked volumes (LUKS/LVM/RAID) below the partitions, by walking the parent
 * links transitively.
 */
function collectDescendantMountpoints(
    path: string,
    childrenByPath: Map<string, string[]>,
    pathToEntry: Map<string, LsblkEntry>,
): string[] {
    const mountpoints: string[] = [];

    const queue = [...(childrenByPath.get(path) ?? [])];
    while (queue.length > 0) {
        const descendantPath = queue.shift()!;
        const entry = pathToEntry.get(descendantPath);
        if (entry) {
            mountpoints.push(...extractMountpoints(entry));
        }
        queue.push(...(childrenByPath.get(descendantPath) ?? []));
    }

    return mountpoints;
}

/**
 * lsblk nests entries in `children` regardless of -o, so the tree is flattened
 * first; parent links (PKNAME) rebuild the hierarchy afterwards.
 */
function flattenEntries(entries: LsblkEntry[]): LsblkEntry[] {
    const flattened: LsblkEntry[] = [];
    const queue = [...entries];

    while (queue.length > 0) {
        const entry = queue.shift()!;
        flattened.push(entry);
        if (Array.isArray(entry.children)) {
            queue.push(...entry.children);
        }
    }

    return flattened;
}

async function execLsblk(): Promise<LsblkEntry[]> {
    try {
        const { stdout } = await execFileAsync("lsblk", [
            "-J",
            "-o",
            "PATH,TYPE,SIZE,FSTYPE,MOUNTPOINTS,MODEL,RM,PKNAME,KNAME,NAME",
        ]);
        const parsed = JSON.parse(stdout) as { blockdevices?: LsblkEntry[] | null };
        return parsed.blockdevices ?? [];
    } catch (e) {
        throw new Error(`Failed to enumerate block devices via lsblk: ${getErrorText(e)}`);
    }
}

/** Returns the source of the root filesystem, e.g. "/dev/sda2" or "/dev/mapper/root" */
async function getRootSource(): Promise<string | null> {
    try {
        const { stdout } = await execFileAsync("findmnt", ["-n", "-o", "SOURCE", "/"]);
        // findmnt appends the subvolume to btrfs sources (e.g. "/dev/sda2[/@]"); strip it
        const source = stdout.trim().replace(/\[.*\]$/, "");
        return source.length > 0 ? source : null;
    } catch (e) {
        throw new Error(`Failed to determine the root filesystem source via findmnt: ${getErrorText(e)}`);
    }
}

/**
 * Resolves the root filesystem source (e.g. "/dev/sda2" or "/dev/mapper/xyz")
 * to the whole-disk path hosting it by walking the PKNAME parent chain of the
 * lsblk tree. Returns null when the source can't be resolved to a known disk.
 */
function resolveRootDiskPath(
    rootSource: string | null,
    diskPaths: Set<string>,
    parentByPath: Map<string, string | null>,
): string | null {
    if (!rootSource) return null;

    let current: string | null | undefined = rootSource;
    while (current) {
        if (diskPaths.has(current)) return current;
        current = parentByPath.get(current);
    }

    return null;
}

/**
 * Enumerates whole-disk block devices with safety classification. Partitions of
 * each disk are included in `partitions`; loop and zram devices are skipped.
 * Disks hosting the running Linux system or any mounted filesystem — including
 * mounts of stacked volumes like LUKS or LVM below the partitions — are flagged
 * as `blocked` and must not be offered as install targets. Merely containing
 * unmounted crypto_LUKS/LVM2_member volumes does not block a disk.
 * @throws Error when lsblk or findmnt can't be executed or fail
 */
export async function listBlockDevices(): Promise<BlockDevice[]> {
    const [rawEntries, rootSource] = await Promise.all([execLsblk(), getRootSource()]);
    const entries = flattenEntries(rawEntries);

    // Parent links (PKNAME) rebuild the tree over the flattened entries.
    // Device-mapper entries can have a /dev/mapper path while their children reference
    // them by kernel name (e.g. dm-0), so an alias index resolving both spellings is
    // needed to keep parent chains intact.
    const aliasIndex = new Map<string, string>();
    const diskPaths = new Set<string>();
    const parentByPath = new Map<string, string | null>();
    const pathToEntry = new Map<string, LsblkEntry>();
    const childrenByPath = new Map<string, string[]>();

    for (const entry of entries) {
        if (!entry.path) continue;

        registerAlias(aliasIndex, entry.path, entry.path);
        registerAlias(aliasIndex, entry.kname ? `/dev/${entry.kname}` : null, entry.path);
        registerAlias(aliasIndex, entry.name ? `/dev/mapper/${entry.name}` : null, entry.path);

        pathToEntry.set(entry.path, entry);
        if (entry.type === "disk" && !entry.path.startsWith("/dev/zram")) {
            diskPaths.add(entry.path);
        }
    }

    for (const entry of entries) {
        if (!entry.path) continue;

        const parentPath = resolveParentPath(entry.pkname, aliasIndex);
        parentByPath.set(entry.path, parentPath);

        if (parentPath) {
            const children = childrenByPath.get(parentPath) ?? [];
            children.push(entry.path);
            childrenByPath.set(parentPath, children);
        }
    }

    // findmnt may report kernel names like /dev/dm-0 while lsblk lists /dev/mapper
    // paths, so normalize the root source to its canonical entry path first
    const canonicalRootSource = (rootSource ? aliasIndex.get(rootSource) : undefined) ?? rootSource ?? null;
    const rootDiskPath = resolveRootDiskPath(canonicalRootSource, diskPaths, parentByPath);
    if (rootSource && !rootDiskPath) {
        console.warn(`blockdevices: could not resolve root source '${rootSource}' to a physical disk`);
    }

    const devices: BlockDevice[] = [];

    for (const entry of entries) {
        if (entry.type !== "disk" || !entry.path || entry.path.startsWith("/dev/zram")) continue;

        const partitions: BlockDevicePartition[] = entries
            .filter(e => e.type === "part" && e.path && parentByPath.get(e.path) === entry.path)
            .map(e => ({
                path: e.path!,
                fstype: e.fstype || null,
                mountpoints: extractMountpoints(e),
                sizeBytes: parseLsblkSize(e.size),
            }));

        // Stacked-volume mounts (LUKS/LVM/RAID) below the partitions count as well,
        // while unmounted crypto_LUKS/LVM2_member content alone stays selectable
        const mountpoints = collectDescendantMountpoints(entry.path, childrenByPath, pathToEntry);
        const isRootDisk = entry.path === rootDiskPath;

        let blockedReason: string | null = null;
        if (isRootDisk) {
            blockedReason = "Contains the running Linux system";
        } else if (mountpoints.length > 0) {
            blockedReason = `Has mounted filesystems: ${mountpoints.join(", ")}`;
        }

        const sizeBytes = parseLsblkSize(entry.size);

        devices.push({
            path: entry.path,
            model: entry.model || "",
            sizeBytes,
            sizeGB: Math.floor(sizeBytes / 1024 ** 3),
            isRemovable: entry.rm === true || entry.rm === "1",
            isRootDisk,
            partitions,
            mountpoints,
            blocked: blockedReason !== null,
            blockedReason,
        });
    }

    return devices;
}

/**
 * Returns the block device at the given whole-disk path, or null if it wasn't found.
 */
export async function getBlockDevice(path: string): Promise<BlockDevice | null> {
    const devices = await listBlockDevices();
    return devices.find(device => device.path === path) ?? null;
}
