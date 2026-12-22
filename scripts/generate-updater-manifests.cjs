#!/usr/bin/env node
'use strict';

/**
 * ELECTRON-UPDATER MANIFEST & RELEASE NOTES GENERATOR
 *
 * Generates exact `latest.yml` (Client) and `server.yml` (Server 24/7) manifests
 * compatible with `electron-updater` differential `.blockmap` updates, plus
 * `RELEASE_NOTES.md` extracted from `src/data/changelog.json` for GitHub Releases.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const RELEASE_DIR = path.join(ROOT_DIR, 'release');
const PACKAGE_JSON_PATH = path.join(ROOT_DIR, 'package.json');
const CHANGELOG_JSON_PATH = path.join(ROOT_DIR, 'src', 'data', 'changelog.json');

function sha512Base64(filePath) {
  const hash = crypto.createHash('sha512');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('base64');
}

function writeUpdaterYaml(yamlPath, version, exeFileName, exeFullPath, releaseDateIso) {
  const stat = fs.statSync(exeFullPath);
  const sha512 = sha512Base64(exeFullPath);
  const lines = [
    `version: ${version}`,
    'files:',
    `  - url: ${exeFileName}`,
    `    sha512: ${sha512}`,
    `    size: ${stat.size}`,
    `path: ${exeFileName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDateIso}'`,
    '',
  ];
  fs.writeFileSync(yamlPath, lines.join('\n'), 'utf8');
  return { size: stat.size, sha512 };
}

function buildReleaseNotesMarkdown(version) {
  try {
    const data = JSON.parse(fs.readFileSync(CHANGELOG_JSON_PATH, 'utf8'));
    const cleanVer = String(version).trim().replace(/^v/i, '');
    const rel =
      (data.releases || []).find((r) => String(r.version || '').trim().replace(/^v/i, '') === cleanVer) ||
      (data.releases || [])[0];

    if (!rel) return `## Arma Commander RCON v${cleanVer}\n`;

    const lines = [];
    lines.push(`## Arma Commander RCON v${cleanVer} (${rel.date || ''})`);
    lines.push('');
    if (rel.title) {
      lines.push(`**${rel.title}**`);
      lines.push('');
    }
    if (rel.description) {
      lines.push(rel.description);
      lines.push('');
    }
    for (const cat of rel.categories || []) {
      lines.push(`### ${cat.name}`);
      lines.push('');
      for (const item of cat.items || []) {
        lines.push(`- ${item}`);
      }
      lines.push('');
    }
    lines.push('---');
    lines.push('');
    lines.push('### Какой файл скачать?');
    lines.push('');
    lines.push(`- **Для администраторов (с автообновлением патчами):** \`Arma-Commander-Setup-${cleanVer}.exe\``);
    lines.push(`- **Для Управляющего Сервера 24/7 (с автообновлением патчами):** \`Arma-Commander-Server-Setup-${cleanVer}.exe\``);
    lines.push(`- **Портативная версия клиента (без установки):** \`Arma-Commander-Portable-${cleanVer}.exe\``);
    lines.push('');
    lines.push('> Файлы `*.blockmap`, `latest.yml` и `server.yml` используются встроенным механизмом дифференциального автообновления — скачивать их вручную не нужно.');
    lines.push('');
    return lines.join('\n');
  } catch {
    return `## Arma Commander RCON v${version}\n`;
  }
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  const version = String(process.env.RELEASE_VERSION || pkg.version || '1.0.0').trim().replace(/^v/i, '');
  const nowIso = new Date().toISOString();

  if (!fs.existsSync(RELEASE_DIR)) {
    throw new Error(`Папка release/ не найдена: ${RELEASE_DIR}`);
  }

  const clientExeName = `Arma-Commander-Setup-${version}.exe`;
  const clientExePath = path.join(RELEASE_DIR, clientExeName);
  if (fs.existsSync(clientExePath)) {
    const info = writeUpdaterYaml(path.join(RELEASE_DIR, 'latest.yml'), version, clientExeName, clientExePath, nowIso);
    console.log(`[Manifest] latest.yml -> ${clientExeName} (${info.size} bytes)`);
  } else {
    throw new Error(`Не найден установочник клиента: ${clientExePath}`);
  }

  const serverExeName = `Arma-Commander-Server-Setup-${version}.exe`;
  const serverExePath = path.join(RELEASE_DIR, serverExeName);
  if (fs.existsSync(serverExePath)) {
    const info = writeUpdaterYaml(path.join(RELEASE_DIR, 'server.yml'), version, serverExeName, serverExePath, nowIso);
    console.log(`[Manifest] server.yml -> ${serverExeName} (${info.size} bytes)`);
  } else {
    throw new Error(`Не найден установочник сервера: ${serverExePath}`);
  }

  const notesPath = path.join(RELEASE_DIR, 'RELEASE_NOTES.md');
  fs.writeFileSync(notesPath, buildReleaseNotesMarkdown(version), 'utf8');
  console.log(`[Manifest] RELEASE_NOTES.md -> v${version}`);
}

if (require.main === module) {
  main();
}

module.exports = {
  sha512Base64,
  writeUpdaterYaml,
  buildReleaseNotesMarkdown,
};
