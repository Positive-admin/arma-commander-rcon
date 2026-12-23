import JSZip from 'jszip';

import packageJsonRaw from '../../package.json?raw';
import cargoTomlRaw from '../../Cargo.toml?raw';
import viteConfigRaw from '../../vite.config.ts?raw';
import tsconfigRaw from '../../tsconfig.json?raw';
import indexHtmlRaw from '../../index.html?raw';
import buildPs1Raw from '../../build-v2-local.ps1?raw';
import readmeRaw from '../../README.md?raw';
import tauriConfRaw from '../../src-tauri/tauri.conf.json?raw';

export const buildBatRaw = '@echo off\r\npowershell -ExecutionPolicy Bypass -File "%~dp0build-v2-local.ps1"\r\npause\r\n';
export { buildPs1Raw };

export async function downloadProjectZip(onProgress?: (percent: number) => void): Promise<void> {
  const zip = new JSZip();

  zip.file('README.md', readmeRaw);
  zip.file('build-v2-local.ps1', buildPs1Raw);
  zip.file('Cargo.toml', cargoTomlRaw);
  zip.file('package.json', packageJsonRaw);
  zip.file('vite.config.ts', viteConfigRaw);
  zip.file('tsconfig.json', tsconfigRaw);
  zip.file('index.html', indexHtmlRaw);

  const tauriFolder = zip.folder('src-tauri');
  if (tauriFolder) {
    tauriFolder.file('tauri.conf.json', tauriConfRaw);
  }

  const blob = await zip.generateAsync(
    { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } },
    (meta) => {
      if (onProgress) onProgress(Math.round(meta.percent));
    }
  );

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'Arma-Commander-2.0-Config-Bundle.zip';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
