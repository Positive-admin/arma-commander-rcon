// Re-export CJS module for src/main/updater.js
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const updater = require('../../electron/updater.cjs');

export const checkForUpdates = updater.checkForUpdates;
export const downloadAndInstallUpdate = updater.downloadAndInstallUpdate;
export const initAutoUpdater = updater.initAutoUpdater;

export default updater;
