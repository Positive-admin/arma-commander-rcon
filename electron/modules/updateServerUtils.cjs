'use strict';

/**
 * SELF-HOSTED DIFFERENTIAL UPDATE SERVER MODULE (`/api/updates/*`)
 *
 * Allows the Arma Commander 24/7 Server (running on any local PC or VPS,
 * including inside Russia without VPN) to serve `latest.yml`, `server.yml`,
 * `Arma-Commander-Setup-*.exe`, `Arma-Commander-Server-Setup-*.exe`, and
 * their `.blockmap` files with full HTTP `Range` (`206 Partial Content`)
 * support required by `electron-updater` for small delta updates.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALLOWED_UPDATE_FILE_REGEX =
  /^(?:latest\.yml|server\.yml|Arma-Commander-(?:Setup|Server-Setup|Portable)-\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\.exe(?:\.blockmap)?)$/;

function isSafeUpdateAssetFilename(rawName) {
  const name = String(rawName || '').trim();
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
    return false;
  }
  return ALLOWED_UPDATE_FILE_REGEX.test(name);
}

function ensureUpdatesDirectory(baseDir) {
  const updatesDir = path.join(baseDir || process.cwd(), 'updates');
  if (!fs.existsSync(updatesDir)) {
    fs.mkdirSync(updatesDir, { recursive: true });
  }
  return updatesDir;
}

function computeFileSha512Base64(filePath) {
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

function compareSemverDesc(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function buildManifestYaml(version, exeName, exeFullPath, releaseDateIso) {
  const stat = fs.statSync(exeFullPath);
  const sha512 = computeFileSha512Base64(exeFullPath);
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${exeName}`,
    `    sha512: ${sha512}`,
    `    size: ${stat.size}`,
    `path: ${exeName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDateIso || new Date().toISOString()}'`,
    '',
  ].join('\n');
}

/**
 * Automatically ensures `latest.yml` and `server.yml` match the highest-version
 * Setup .exe files currently placed inside `updatesDir`.
 */
function refreshUpdateManifestsInDir(updatesDir) {
  if (!fs.existsSync(updatesDir)) return { clientVersion: '', serverVersion: '' };
  const entries = fs.readdirSync(updatesDir);

  const clientExes = [];
  const serverExes = [];

  for (const name of entries) {
    const mClient = name.match(/^Arma-Commander-Setup-(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\.exe$/);
    if (mClient) clientExes.push({ name, version: mClient[1] });
    const mServer = name.match(/^Arma-Commander-Server-Setup-(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\.exe$/);
    if (mServer) serverExes.push({ name, version: mServer[1] });
  }

  clientExes.sort((a, b) => compareSemverDesc(a.version, b.version));
  serverExes.sort((a, b) => compareSemverDesc(a.version, b.version));

  let clientVersion = '';
  if (clientExes.length > 0) {
    const top = clientExes[0];
    clientVersion = top.version;
    const exePath = path.join(updatesDir, top.name);
    const yamlPath = path.join(updatesDir, 'latest.yml');
    const exeMtime = fs.statSync(exePath).mtimeMs;
    const needsRegen =
      !fs.existsSync(yamlPath) ||
      fs.statSync(yamlPath).mtimeMs < exeMtime ||
      !fs.readFileSync(yamlPath, 'utf8').includes(top.name);
    if (needsRegen) {
      const yaml = buildManifestYaml(top.version, top.name, exePath, new Date(exeMtime).toISOString());
      fs.writeFileSync(yamlPath, yaml, 'utf8');
    }
  }

  let serverVersion = '';
  if (serverExes.length > 0) {
    const top = serverExes[0];
    serverVersion = top.version;
    const exePath = path.join(updatesDir, top.name);
    const yamlPath = path.join(updatesDir, 'server.yml');
    const exeMtime = fs.statSync(exePath).mtimeMs;
    const needsRegen =
      !fs.existsSync(yamlPath) ||
      fs.statSync(yamlPath).mtimeMs < exeMtime ||
      !fs.readFileSync(yamlPath, 'utf8').includes(top.name);
    if (needsRegen) {
      const yaml = buildManifestYaml(top.version, top.name, exePath, new Date(exeMtime).toISOString());
      fs.writeFileSync(yamlPath, yaml, 'utf8');
    }
  }

  return { clientVersion, serverVersion };
}

function listUpdateServerAssets(updatesDir) {
  const exists = fs.existsSync(updatesDir);
  if (!exists) {
    return {
      updatesDir,
      clientVersion: '',
      serverVersion: '',
      hasClientSetup: false,
      hasClientBlockmap: false,
      hasLatestYml: false,
      hasServerSetup: false,
      hasServerBlockmap: false,
      hasServerYml: false,
      readyForClientDelta: false,
      readyForServerDelta: false,
      files: [],
    };
  }

  const versions = refreshUpdateManifestsInDir(updatesDir);
  const rawNames = fs.readdirSync(updatesDir).filter((n) => isSafeUpdateAssetFilename(n));
  const files = rawNames
    .map((name) => {
      const fullPath = path.join(updatesDir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) return null;
        return {
          name,
          size: stat.size,
          updatedAt: stat.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));

  const nameSet = new Set(files.map((f) => f.name));
  const hasLatestYml = nameSet.has('latest.yml');
  const hasClientSetup = Boolean(versions.clientVersion && nameSet.has(`Arma-Commander-Setup-${versions.clientVersion}.exe`));
  const hasClientBlockmap = Boolean(
    versions.clientVersion && nameSet.has(`Arma-Commander-Setup-${versions.clientVersion}.exe.blockmap`)
  );
  const hasServerYml = nameSet.has('server.yml');
  const hasServerSetup = Boolean(
    versions.serverVersion && nameSet.has(`Arma-Commander-Server-Setup-${versions.serverVersion}.exe`)
  );
  const hasServerBlockmap = Boolean(
    versions.serverVersion && nameSet.has(`Arma-Commander-Server-Setup-${versions.serverVersion}.exe.blockmap`)
  );

  return {
    updatesDir,
    clientVersion: versions.clientVersion,
    serverVersion: versions.serverVersion,
    hasClientSetup,
    hasClientBlockmap,
    hasLatestYml,
    hasServerSetup,
    hasServerBlockmap,
    hasServerYml,
    readyForClientDelta: hasLatestYml && hasClientSetup && hasClientBlockmap,
    readyForServerDelta: hasServerYml && hasServerSetup && hasServerBlockmap,
    files,
  };
}

function getContentTypeForUpdateAsset(filename) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.yml')) return 'text/yaml; charset=utf-8';
  return 'application/octet-stream';
}

/**
 * Serves an update file over HTTP with full RFC 7233 `Range` (`206 Partial Content`)
 * support so `electron-updater` can fetch only changed `.blockmap` byte ranges.
 */
function serveUpdateAssetHttp(req, res, updatesDir, filename) {
  if (!isSafeUpdateAssetFilename(filename)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, error: 'Недопустимое имя файла обновления' }));
    return true;
  }

  // Auto-refresh latest.yml / server.yml on manifest request if an installer was dropped into updates/
  if (filename === 'latest.yml' || filename === 'server.yml') {
    try {
      refreshUpdateManifestsInDir(updatesDir);
    } catch {}
  }

  const resolvedDir = path.resolve(updatesDir);
  const fullPath = path.resolve(resolvedDir, filename);
  if (!fullPath.startsWith(resolvedDir + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, error: 'Forbidden path' }));
    return true;
  }

  if (!fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, error: `Файл обновления ${filename} не найден на сервере` }));
    return true;
  }

  const stat = fs.statSync(fullPath);
  const totalSize = stat.size;
  const contentType = getContentTypeForUpdateAsset(filename);
  const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': filename.endsWith('.yml') ? 'no-cache, no-store, must-revalidate' : 'public, max-age=3600',
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': String(totalSize) });
    res.end();
    return true;
  }

  const rangeHeader = String(req.headers && req.headers.range ? req.headers.range : '').trim();
  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const spec = rangeHeader.slice('bytes='.length).split(',')[0].trim();
    const dashIdx = spec.indexOf('-');
    if (dashIdx >= 0) {
      const startStr = spec.slice(0, dashIdx).trim();
      const endStr = spec.slice(dashIdx + 1).trim();
      let start = startStr ? parseInt(startStr, 10) : NaN;
      let end = endStr ? parseInt(endStr, 10) : NaN;

      if (Number.isNaN(start) && !Number.isNaN(end)) {
        // Suffix range: bytes=-500
        start = Math.max(0, totalSize - end);
        end = totalSize - 1;
      } else {
        if (Number.isNaN(start)) start = 0;
        if (Number.isNaN(end) || end >= totalSize) end = totalSize - 1;
      }

      if (start < 0 || start >= totalSize || end < start) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalSize}`,
        });
        res.end();
        return true;
      }

      const chunkSize = end - start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(chunkSize),
      });
      const stream = fs.createReadStream(fullPath, { start, end });
      stream.on('error', () => {
        try { res.end(); } catch {}
      });
      stream.pipe(res);
      return true;
    }
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': String(totalSize),
  });
  const stream = fs.createReadStream(fullPath);
  stream.on('error', () => {
    try { res.end(); } catch {}
  });
  stream.pipe(res);
  return true;
}

/**
 * Streams an uploaded release asset safely to a temp file and atomically renames it
 * into `updatesDir` (zero RAM bloat even for 150 MB installers).
 */
function saveUploadedUpdateAssetStream(req, updatesDir, filename, maxBytes = 400 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    if (!isSafeUpdateAssetFilename(filename)) {
      return reject(
        new Error(
          'Недопустимое имя файла. Разрешены только latest.yml, server.yml, Arma-Commander-Setup-*.exe(.blockmap) и Arma-Commander-Server-Setup-*.exe(.blockmap).'
        )
      );
    }

    fs.mkdirSync(updatesDir, { recursive: true });
    const finalPath = path.join(updatesDir, filename);
    const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.part`;
    const outStream = fs.createWriteStream(tmpPath);
    let receivedBytes = 0;
    let settled = false;

    const cleanupTmp = () => {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { outStream.destroy(); } catch {}
      cleanupTmp();
      reject(err);
    };

    req.on('data', (chunk) => {
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        req.pause();
        fail(new Error(`Размер файла превышает лимит ${Math.round(maxBytes / (1024 * 1024))} МБ`));
      }
    });

    req.on('error', fail);
    outStream.on('error', fail);

    outStream.on('finish', () => {
      if (settled) return;
      settled = true;
      try {
        fs.renameSync(tmpPath, finalPath);
        const status = listUpdateServerAssets(updatesDir);
        resolve({ filename, size: receivedBytes, status });
      } catch (err) {
        cleanupTmp();
        reject(err);
      }
    });

    req.pipe(outStream);
  });
}

module.exports = {
  isSafeUpdateAssetFilename,
  ensureUpdatesDirectory,
  computeFileSha512Base64,
  refreshUpdateManifestsInDir,
  listUpdateServerAssets,
  serveUpdateAssetHttp,
  saveUploadedUpdateAssetStream,
};
