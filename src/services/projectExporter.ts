import JSZip from 'jszip';

// Vite ?raw imports to package true project sources into a downloadable ZIP
import packageJsonRaw from '../../package.json?raw';
import viteConfigRaw from '../../vite.config.ts?raw';
import tsconfigRaw from '../../tsconfig.json?raw';
import indexHtmlRaw from '../../index.html?raw';
import buildBatRaw from '../../build-windows-exe.bat?raw';
import buildPs1Raw from '../../build-windows-exe.ps1?raw';
import readmeRaw from '../../README-EXE-BUILD.md?raw';
import electronMainRaw from '../../electron/main.cjs?raw';
import electronPreloadRaw from '../../electron/preload.cjs?raw';
import electronRconEngineRaw from '../../electron/rconEngine.cjs?raw';
import serverTsRaw from '../../server.ts?raw';
import mainTsxRaw from '../main.tsx?raw';
import indexCssRaw from '../index.css?raw';
import armaTypesRaw from '../types/arma.ts?raw';
import armaDbRaw from './armaDb.ts?raw';
import iconAssetsRaw from './iconAssets.ts?raw';
import uiThemeServiceRaw from './uiThemeService.ts?raw';
import networkServiceRaw from './networkService.ts?raw';
import { ICON_ICO_BASE64, ICON_PNG_BASE64, LOGO_PNG_BASE64 } from './iconAssets.ts';
import appTsxRaw from '../App.tsx?raw';
import appErrorBoundaryRaw from '../components/AppErrorBoundary.tsx?raw';
import countryFlagRaw from '../components/CountryFlag.tsx?raw';
import updateModalRaw from '../components/UpdateModal.tsx?raw';
import versionChangelogEditorRaw from '../components/VersionChangelogEditor.tsx?raw';
import versionHistoryTabRaw from '../components/VersionHistoryTab.tsx?raw';
import playerDbImportModalRaw from '../components/PlayerDbImportModal.tsx?raw';
import systemMessagesDockRaw from '../components/SystemMessagesDock.tsx?raw';
import projectChangelogRaw from '../data/projectChangelog.ts?raw';
import changelogJsonRaw from '../data/changelog.json?raw';
import natUpnpTypesRaw from '../types/nat-upnp.d.ts?raw';
import portManagerRaw from './portManager.ts?raw';
import playerDbImporterRaw from './playerDbImporter.ts?raw';
import systemMessagesRaw from './systemMessages.ts?raw';
import transactionQueueRaw from './transactionQueue.ts?raw';
import clientServerConfigRaw from './clientServerConfig.ts?raw';

import buildRunnerRaw from '../../scripts/build-runner.cjs?raw';

export { buildBatRaw, buildPs1Raw };

export async function downloadProjectZip(onProgress?: (percent: number) => void): Promise<void> {
  const zip = new JSZip();

  // Root level launcher & build scripts
  zip.file('build-windows-exe.bat', buildBatRaw);
  zip.file('build-windows-exe.ps1', buildPs1Raw);
  zip.file('README-EXE-BUILD.md', readmeRaw);

  const scriptsFolder = zip.folder('scripts');
  if (scriptsFolder) {
    scriptsFolder.file('build-runner.cjs', buildRunnerRaw);
  }

  // Target output folder for compiled EXE binaries
  zip.folder('release');

  // Project source directory containing all application source files
  const projectFolder = zip.folder('project');
  if (projectFolder) {
    projectFolder.file('package.json', packageJsonRaw);
    projectFolder.file('vite.config.ts', viteConfigRaw);
    projectFolder.file('tsconfig.json', tsconfigRaw);
    projectFolder.file('index.html', indexHtmlRaw);
    projectFolder.file('server.ts', serverTsRaw);
    projectFolder.file('build-windows-exe.bat', buildBatRaw);
    projectFolder.file('build-windows-exe.ps1', buildPs1Raw);
    projectFolder.file('.gitignore', 'node_modules\ndist\nrelease\n.env\n');

    const projectScriptsFolder = projectFolder.folder('scripts');
    if (projectScriptsFolder) {
      projectScriptsFolder.file('build-runner.cjs', buildRunnerRaw);
    }

    const electronFolder = projectFolder.folder('electron');
    if (electronFolder) {
      electronFolder.file('main.cjs', electronMainRaw);
      electronFolder.file('preload.cjs', electronPreloadRaw);
      electronFolder.file('rconEngine.cjs', electronRconEngineRaw);
    }

    const publicFolder = projectFolder.folder('public');
    projectFolder.file('icon.ico', ICON_ICO_BASE64, { base64: true });
    if (publicFolder) {
      publicFolder.file('icon.ico', ICON_ICO_BASE64, { base64: true });
      publicFolder.file('icon.png', ICON_PNG_BASE64, { base64: true });
      publicFolder.file('logo.png', LOGO_PNG_BASE64, { base64: true });
    }

    const srcFolder = projectFolder.folder('src');
    if (srcFolder) {
      srcFolder.file('main.tsx', mainTsxRaw);
      srcFolder.file('index.css', indexCssRaw);
      srcFolder.file('App.tsx', appTsxRaw);

      const componentsFolder = srcFolder.folder('components');
      if (componentsFolder) {
        componentsFolder.file('AppErrorBoundary.tsx', appErrorBoundaryRaw);
        componentsFolder.file('CountryFlag.tsx', countryFlagRaw);
        componentsFolder.file('UpdateModal.tsx', updateModalRaw);
        componentsFolder.file('VersionChangelogEditor.tsx', versionChangelogEditorRaw);
        componentsFolder.file('VersionHistoryTab.tsx', versionHistoryTabRaw);
        componentsFolder.file('PlayerDbImportModal.tsx', playerDbImportModalRaw);
        componentsFolder.file('SystemMessagesDock.tsx', systemMessagesDockRaw);
      }

      const dataFolder = srcFolder.folder('data');
      if (dataFolder) {
        dataFolder.file('projectChangelog.ts', projectChangelogRaw);
        dataFolder.file('changelog.json', changelogJsonRaw);
      }

      const typesFolder = srcFolder.folder('types');
      if (typesFolder) {
        typesFolder.file('arma.ts', armaTypesRaw);
        typesFolder.file('nat-upnp.d.ts', natUpnpTypesRaw);
      }

      const servicesFolder = srcFolder.folder('services');
      if (servicesFolder) {
        servicesFolder.file('armaDb.ts', armaDbRaw);
        servicesFolder.file('iconAssets.ts', iconAssetsRaw);
        servicesFolder.file('uiThemeService.ts', uiThemeServiceRaw);
        servicesFolder.file('portManager.ts', portManagerRaw);
        servicesFolder.file('networkService.ts', networkServiceRaw);
        servicesFolder.file('playerDbImporter.ts', playerDbImporterRaw);
        servicesFolder.file('systemMessages.ts', systemMessagesRaw);
        servicesFolder.file('transactionQueue.ts', transactionQueueRaw);
        servicesFolder.file('clientServerConfig.ts', clientServerConfigRaw);
        servicesFolder.file(
          'projectExporter.ts',
          `export const buildBatRaw = '';
export const buildPs1Raw = '';
export async function downloadProjectZip(onProgress?: (percent: number) => void): Promise<void> {
  if (onProgress) onProgress(100);
  console.log('Project is already running locally on PC.');
}
`
        );
      }
    }
  }

  // Generate ZIP blob
  const content = await zip.generateAsync({ type: 'blob' }, metadata => {
    if (onProgress) {
      onProgress(Math.round(metadata.percent));
    }
  });

  // Trigger download
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'Arma-Commander-Project.zip';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
