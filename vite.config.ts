import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { defineConfig } from 'vite';

function resolveCompiledAppVersion(): string {
  if (process.env.VITE_APP_VERSION && process.env.VITE_APP_VERSION.trim()) {
    return process.env.VITE_APP_VERSION.trim().replace(/^v/i, '');
  }
  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && pkg.version) {
        return String(pkg.version).trim().replace(/^v/i, '');
      }
    }
  } catch {
    // ignore
  }
  return '0.2.8';
}

export default defineConfig(() => {
  const compiledVersion = resolveCompiledAppVersion();
  return {
    base: './',
    define: {
      __APP_VERSION__: JSON.stringify(compiledVersion),
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(compiledVersion),
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(process.cwd(), './src'),
      },
      extensions: ['.mjs', '.js', '.ts', '.jsx', '.tsx', '.json'],
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    build: {
      minify: 'esbuild' as const,
      cssMinify: true,
      sourcemap: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 4000,
    },
  };
});
