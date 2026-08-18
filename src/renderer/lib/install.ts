import { type InstallConfiguration } from "../../types";
import { GUEST_TOKEN_PATH, NOVNC_URL, WINBOAT_API_URL, WINBOAT_DIR } from "./constants";
import { createLogger } from "../utils/log";
import { guestServerOemDir } from "../utils/guestServer";
import { createNanoEvents, type Emitter } from "nanoevents";
import { Winboat } from "./winboat";
import { ContainerManager } from "./containers/container";
import { WinboatConfig } from "./config";
import { createContainer } from "./containers/common";
import { getBlockDevice } from "./blockdevices";

const fs: typeof import("fs") = require("fs");
const path: typeof import("path") = require("path");
const crypto: typeof import("crypto") = require("node:crypto");
const nodeFetch: typeof import("node-fetch").default = require("node-fetch");
const logger = createLogger(path.join(WINBOAT_DIR, "install.log"));

export enum InstallStates {
    IDLE = "Preparing",
    CREATING_COMPOSE_FILE = "Creating Compose File",
    CREATING_OEM = "Creating OEM Assets",
    STARTING_CONTAINER = "Starting Container",
    MONITORING_PREINSTALL = "Monitoring Preinstall",
    INSTALLING_WINDOWS = "Installing Windows",
    COMPLETED = "Completed",
    INSTALL_ERROR = "Install Error",
}

interface InstallEvents {
    stateChanged: (state: InstallStates) => void;
    preinstallMsg: (msg: string) => void;
    error: (error: Error) => void;
}

export class InstallManager {
    conf: InstallConfiguration;
    emitter: Emitter<InstallEvents>;
    state: InstallStates;
    preinstallMsg: string;
    container: ContainerManager;

    constructor(conf: InstallConfiguration) {
        this.conf = conf;
        this.state = InstallStates.IDLE;
        this.preinstallMsg = "";
        this.emitter = createNanoEvents<InstallEvents>();
        this.container = createContainer(conf.container);
    }

    changeState(newState: InstallStates) {
        this.state = newState;
        this.emitter.emit("stateChanged", newState);
        logger.info(`New state: "${newState}"`);
    }

    setPreinstallMsg(msg: string) {
        if (msg === this.preinstallMsg) return;
        this.preinstallMsg = msg;
        this.emitter.emit("preinstallMsg", msg);
        logger.info(`Preinstall: "${msg}"`);
    }

    sleep(ms: number) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    async createComposeFile() {
        this.changeState(InstallStates.CREATING_COMPOSE_FILE);

        // Ensure the .winboat directory exists
        if (!fs.existsSync(WINBOAT_DIR)) {
            fs.mkdirSync(WINBOAT_DIR, { recursive: true });
            logger.info(`Created WinBoat directory: ${WINBOAT_DIR}`);
        }

        // Ensure the installation directory exists
        if (!fs.existsSync(this.conf.installFolder)) {
            fs.mkdirSync(this.conf.installFolder, { recursive: true });
            logger.info(`Created installation directory: ${this.conf.installFolder}`);
        }

        // Configure the compose file
        const composeContent = this.container.defaultCompose;

        composeContent.services.windows.environment.RAM_SIZE = `${this.conf.ramGB}G`;
        composeContent.services.windows.environment.CPU_CORES = `${this.conf.cpuCores}`;

        // Primary disk configuration: either a virtual disk image (default) or a
        // physical block device passed through to the container
        if (this.conf.diskMode === "device") {
            const devicePath = validateDiskDevicePath(this.conf.diskDevicePath);

            // Re-validate against the current system state; the drive may have been
            // unplugged or become unsafe since it was selected in the setup UI
            const device = await getBlockDevice(devicePath);
            if (!device) {
                throw new Error(`The physical drive '${devicePath}' is no longer present on this system`);
            }
            if (device.blocked) {
                throw new Error(
                    `The physical drive '${devicePath}' must not be used as an install target: ${device.blockedReason}`,
                );
            }

            // The container formats the device mapped to /disk1 and uses it as the
            // main drive; its size is fixed by hardware, so DISK_SIZE is dropped
            const deviceEntry = `${devicePath}:/disk1`;
            const devices = composeContent.services.windows.devices;

            if (!devices.includes(deviceEntry)) {
                devices.push(deviceEntry);
            }

            delete (composeContent.services.windows.environment as { DISK_SIZE?: string }).DISK_SIZE;

            // Ensure device access is allowed regardless of the runtime template's default
            composeContent.services.windows.privileged = true;

            logger.info(`Installing to physical disk '${devicePath}' mapped to /disk1 (device mode)`);
        } else {
            composeContent.services.windows.environment.DISK_SIZE = `${this.conf.diskSpaceGB}G`;
        }

        composeContent.services.windows.environment.VERSION = this.conf.windowsVersion;
        composeContent.services.windows.environment.LANGUAGE = this.conf.windowsLanguage;
        composeContent.services.windows.environment.USERNAME = this.conf.username;
        composeContent.services.windows.environment.PASSWORD = this.conf.password;

        // Boot image mapping
        if (this.conf.customIsoPath) {
            composeContent.services.windows.volumes.push(`${this.conf.customIsoPath}:/boot.iso`);
        }

        // Storage folder mapping
        const storageFolderIdx = composeContent.services.windows.volumes.findIndex(vol => vol.includes("/storage"));

        if (storageFolderIdx === -1) {
            logger.warn("No /storage volume found in compose template, adding one...");
            composeContent.services.windows.volumes.push(`${this.conf.installFolder}:/storage`);
        } else {
            composeContent.services.windows.volumes[storageFolderIdx] = `${this.conf.installFolder}:/storage`;
        }

        // Shared folder mapping
        const sharedFolderIdx = composeContent.services.windows.volumes.findIndex(vol => vol.includes("/shared"));

        if (!this.conf.sharedFolderPath) {
            // Remove shared folder if not enabled
            if (sharedFolderIdx !== -1) {
                composeContent.services.windows.volumes.splice(sharedFolderIdx, 1);
                logger.info("Removed shared folder as per user configuration");
            }
        } else {
            // Add or update shared folder
            const volumeStr = `${this.conf.sharedFolderPath}:/shared`;

            if (sharedFolderIdx === -1) {
                composeContent.services.windows.volumes.push(volumeStr);
                logger.info(`Added shared folder: ${this.conf.sharedFolderPath}`);
            } else {
                composeContent.services.windows.volumes[sharedFolderIdx] = volumeStr;
                logger.info(`Updated shared folder to: ${this.conf.sharedFolderPath}`);
            }
        }

        // Write the compose file
        this.container.writeCompose(composeContent);
    }

    async createOEMAssets() {
        this.changeState(InstallStates.CREATING_OEM);
        logger.info("Creating OEM assets");

        const oemPath = path.join(WINBOAT_DIR, "oem");

        // Create OEM directory if it doesn’t exist
        if (!fs.existsSync(oemPath)) {
            fs.mkdirSync(oemPath, { recursive: true });
            logger.info(`Created OEM directory: ${oemPath}`);
        }

        // The OEM payload (server\, updater\, install.bat, nssm.exe, ...) is built
        // into the guest server resource's `oem` directory.
        const appPath = guestServerOemDir();

        logger.info(`Guest server source path: ${appPath}`);

        // Check if the source directory exists
        if (!fs.existsSync(appPath)) {
            const error = new Error(`Guest server directory not found at: ${appPath}`);
            logger.error(error.message);
            throw error;
        }

        const copyRecursive = (src: string, dest: string) => {
            const stats = fs.statSync(src);

            if (stats.isDirectory()) {
                // Create directory if it doesn't exist
                if (!fs.existsSync(dest)) {
                    fs.mkdirSync(dest, { recursive: true });
                }

                // Copy all contents
                fs.readdirSync(src).forEach(entry => {
                    const srcPath = path.join(src, entry);
                    const destPath = path.join(dest, entry);
                    copyRecursive(srcPath, destPath);
                });

                logger.info(`Copied directory ${src} to ${dest}`);
            } else {
                // Copy file
                fs.copyFileSync(src, dest);
                logger.info(`Copied file ${src} to ${dest}`);
            }
        };

        // Copy all files from guest_server to oemPath
        try {
            fs.readdirSync(appPath).forEach(entry => {
                const srcPath = path.join(appPath, entry);
                const destPath = path.join(oemPath, entry);
                copyRecursive(srcPath, destPath);
            });
            logger.info("OEM assets created successfully");
        } catch (error) {
            logger.error(`Failed to copy OEM assets: ${error}`);
            throw error;
        }

        // Generate the guest authentication token, will be placed in OEM
        try {
            const token = crypto.randomUUID();
            fs.writeFileSync(GUEST_TOKEN_PATH, token, { encoding: "utf8" });
            fs.writeFileSync(path.join(oemPath, "guest_token"), token, { encoding: "utf8" });
        } catch (error) {
            logger.error(`Failed to create guest token: ${error}`);
            throw error;
        }
    }

    async startContainer() {
        this.changeState(InstallStates.STARTING_CONTAINER);
        logger.info("Starting container...");

        // Start the container
        await this.container.compose("up");

        logger.info("Container started successfully.");
    }

    async monitorContainerPreinstall() {
        // Sleep a bit to make sure the webserver is up in the container
        await this.sleep(3000);

        this.changeState(InstallStates.MONITORING_PREINSTALL);
        logger.info("Starting preinstall monitoring...");

        const re = new RegExp(/>([^<]+)</);
        while (true) {
            try {
                const response = await nodeFetch(`${NOVNC_URL}/msg.html`, {
                    signal: AbortSignal.timeout(500),
                });

                if (response.status === 404) {
                    logger.info("Received 404, preinstall completed");
                    return; // Exit the method when we get 404
                }

                const message = await response.text();
                const messageFormatted = re.exec(message)?.[1] || message;
                this.setPreinstallMsg(messageFormatted);
            } catch (error) {
                if (error instanceof Error && error.message.includes("404")) {
                    logger.info("Received 404, preinstall completed");
                    return; // Exit the method when fetch throws 404
                }

                logger.error(`Error monitoring container: ${error}`);
                throw error;
            }

            // Wait 500ms before next check
            await this.sleep(500);
        }
    }

    async monitorAPIHealth() {
        this.changeState(InstallStates.INSTALLING_WINDOWS);
        logger.info("Waiting for WinBoat Guest Server to wrap up installation...");

        let attempts = 0;

        while (true) {
            const start = performance.now();

            try {
                const res = await nodeFetch(`${WINBOAT_API_URL}/health`, { signal: AbortSignal.timeout(5000) });

                if (res.status === 200) {
                    logger.info("WinBoat Guest Server is up and healthy!");
                    this.changeState(InstallStates.COMPLETED);

                    const compose = Winboat.readCompose(this.container.composeFilePath);
                    const filteredVolumes = compose.services.windows.volumes.filter(
                        volume => !volume.endsWith("/boot.iso"),
                    );

                    if (compose.services.windows.volumes.length !== filteredVolumes.length) {
                        compose.services.windows.volumes = filteredVolumes;
                        this.container.writeCompose(compose);
                    }

                    return;
                }

                logger.log(`API request status: ${res.status}`);
            } catch (error) {
                // We can ignore the AbortError resulting from the timeout
                if (!(error instanceof nodeFetch.AbortError)) {
                    logger.error(error);
                }
            }

            if (++attempts % 12 === 0) {
                logger.info(`API not responding yet, still waiting after ${(attempts * 5) / 60} minutes...`);
            }

            await this.sleep(5000 - (performance.now() - start));
        }
    }

    async install() {
        logger.info("Starting installation...");

        try {
            await this.createComposeFile();
            await this.createOEMAssets();
            await this.startContainer();
            await this.monitorContainerPreinstall();
            await this.monitorAPIHealth();
        } catch (e) {
            this.changeState(InstallStates.INSTALL_ERROR);
            logger.error("Errors encountered, could not complete the installation steps.");
            logger.error(e);
            return;
        }
        this.changeState(InstallStates.COMPLETED);

        logger.info("Installation completed successfully.");
    }
}

/**
 * Finds the host storage folder configured in the compose file (i.e. the folder
 * mapped to `/storage`, which holds the Windows disk image(s)).
 * @returns `null` if the compose file couldn't be read, no `/storage` volume was
 * found, or the volume points to a legacy Docker named volume rather than a host path.
 */
function findStorageFolderPath(containerRuntime: ContainerManager): string | null {
    if (!fs.existsSync(containerRuntime.composeFilePath)) return null;

    try {
        const compose = Winboat.readCompose(containerRuntime.composeFilePath);
        const storage = compose.services.windows.volumes.find(vol => vol.includes("/storage"));
        const storageFolder = storage?.split(":").at(0) ?? null;

        // Legacy Docker named volume (e.g. "data:/storage") isn't a host path we can inspect directly
        if (!storageFolder || !path.isAbsolute(storageFolder)) return null;

        return storageFolder;
    } catch (e) {
        logger.error("Failed to read compose file while looking for the storage folder");
        logger.error(e);
        return null;
    }
}

/**
 * Basename patterns identifying a partition rather than a whole disk
 * (e.g. sda1, nvme0n1p2, mmcblk0p3); whole disks like nvme0n1 stay valid.
 */
const PARTITION_NAME_REGEXES = [/^(sd[a-z]+|hd[a-z]+|vd[a-z]+)\d+$/, /^nvme\d+n\d+p\d+$/, /^mmcblk\d+p\d+$/];

/**
 * Best-effort sanity check that the given path refers to a whole-disk block
 * device (e.g. /dev/sdb or /dev/nvme0n1) rather than a partition. Presence and
 * the authoritative safety classification are re-checked against the current
 * system state by createComposeFile() via getBlockDevice().
 * @returns The validated path
 * @throws Error when the path is missing, not under /dev/, or looks like a partition
 */
function validateDiskDevicePath(devicePath: string | undefined): string {
    if (!devicePath) {
        throw new Error("diskMode is 'device' but no diskDevicePath was provided");
    }

    if (!path.isAbsolute(devicePath) || !devicePath.startsWith("/dev/")) {
        throw new Error(`'${devicePath}' is not a block device path under /dev/`);
    }

    const name = path.basename(devicePath);
    if (PARTITION_NAME_REGEXES.some(regex => regex.test(name))) {
        throw new Error(
            `'${devicePath}' looks like a partition; WinBoat can only install to a whole disk like /dev/sdb`,
        );
    }

    return devicePath;
}

/**
 * Checks whether a Windows disk image (e.g. `data.img`, `data2.img`, `data.qcow2`)
 * exists inside the given storage folder.
 */
function hasWindowsDiskImage(storageFolder: string): boolean {
    if (!fs.existsSync(storageFolder)) return false;

    try {
        return fs.readdirSync(storageFolder).some(entry => /^data\d*\.(img|qcow2)$/i.test(entry));
    } catch (e) {
        logger.error(`Failed to read storage folder at '${storageFolder}'`);
        logger.error(e);
        return false;
    }
}

/**
 * Checks whether the compose file passes a physical disk through to the
 * container as the main drive (device entries like "/dev/sdb:/disk1" or "/disk1").
 */
function hasDiskDeviceMapping(containerRuntime: ContainerManager): boolean {
    if (!fs.existsSync(containerRuntime.composeFilePath)) return false;

    try {
        const compose = Winboat.readCompose(containerRuntime.composeFilePath);
        return compose.services.windows.devices.some(device => device.split(":").includes("/disk1"));
    } catch (e) {
        logger.error("Failed to read compose file while looking for a disk device mapping");
        logger.error(e);
        return false;
    }
}

export async function isInstalled(): Promise<boolean> {
    // Check if a winboat container exists
    const config = WinboatConfig.readConfigObject(false);

    if (!config) return false;

    const containerRuntime = createContainer(config.containerRuntime);

    if (await containerRuntime.exists()) {
        return true;
    }

    // The container might be missing even though WinBoat was previously installed
    // e.g. the user might have manually removed the container
    // If the compose file still exists we can probably recreate it
    if (!fs.existsSync(containerRuntime.composeFilePath)) {
        return false;
    }

    // Check the installation for existing files
    const storageFolder = findStorageFolderPath(containerRuntime);
    if (storageFolder && !hasWindowsDiskImage(storageFolder)) {
        // Installs to a physical disk have no disk image in the storage folder,
        // the device mapping in the compose file is the installation artifact
        if (!hasDiskDeviceMapping(containerRuntime)) {
            logger.warn(
                `Found a WinBoat compose file, but no Windows disk image was found in the storage folder at '${storageFolder}'. Not attempting to recreate the container.`,
            );
            return false;
        }

        logger.info(
            "WinBoat container is missing but a physical disk installation was found in the compose file, attempting to recreate the container...",
        );

        return true;
    }

    logger.info(
        "WinBoat container is missing but installation artifacts (compose file and disk image) were found on disk, attempting to recreate the container...",
    );

    return true;
}
