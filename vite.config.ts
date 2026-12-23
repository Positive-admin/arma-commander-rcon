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
  return '1.0.0';
}

export default defineConfig(() => {
  const compiledVersion = resolveCompiledAppVersion();
  return {
    base: './',
    clearScreen: false,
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
      port: 5173,
      strictPort: true,
    },
    build: {
      target: ['es2022', 'chrome105'],
      minify: 'esbuild' as const,
      cssMinify: true,
      sourcemap: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 4000,
    },
  };
});
