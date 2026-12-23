#!/usr/bin/env node
'use strict';

/**
 * PRE-PUBLISH GITHUB PRIVACY & SECRETS GUARD
 *
 * Scans the repository for accidental personal data, credentials, real public IPs,
 * real SteamID64s, personal Windows paths, API keys, or unignored runtime secret files
 * before committing/pushing to GitHub.
 *
 * Run via: npm run privacy:check
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..');

const IGNORED_DIRS = new Set([
  '.git',
  'GitHub',
  'node_modules',
  'dist',
  'dist-electron',
  'target',
  'gen',
  'binaries',
  'release',
  'release-out',
  'build',
  'coverage',
  'logs',
  'updates',
]);

const IGNORED_FILES = new Set([
  'package-lock.json',
  'Cargo.lock',
  'bun.lock',
  'check-privacy.cjs',
]);

const BINARY_EXTS = new Set([
  '.exe', '.dll', '.ico', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.zip', '.7z', '.asar', '.blockmap', '.woff', '.woff2',
]);

const FORBIDDEN_RUNTIME_FILES = [
  '.env',
  '.vault-key',
  'db-config.vault',
  'mariadb-config.json',
  'server-admins.json',
  'server-settings.json',
  'server-cluster.json',
  '.server-cluster-peers.json',
  '.node-tokens.json',
  '.node-running-servers.json',
  '.server-moderation-config.json',
  '.server-moderation-audit.json',
  '.admin-personal-prefs.json',
  '.server-presets.json',
  'arma-launch-settings.json',
  'arma-tray-settings.json',
  'yandex-cloud-backup.json',
  'arma-commander-backup.json',
  'MASTER-RECOVERY-KEY.txt',
];

const RULES = [
  {
    name: 'Google/Firebase API Key',
    regex: /AIza[0-9A-Za-z_-]{20,}/g,
  },
  {
    name: 'AWS Access Key',
    regex: /AKIA[0-9A-Z]{16}/g,
  },
  {
    name: 'GitHub Personal Access Token',
    regex: /(?:ghp_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{30,})/g,
  },
  {
    name: 'Real Discord Webhook URL',
    regex: /https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d{15,}\/[A-Za-z0-9_-]{20,}/gi,
  },
  {
    name: 'Personal Windows User Path',
    regex: /C:\\\\?Users\\\\?(?!(?:Administrator|User|Default|Public)\b)[A-Za-z0-9._-]+\\\\?/gi,
  },
  {
    name: 'Personal Email Address',
    regex: /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.(?:ru|com|net|org|ua|by|kz|io|dev|me)\b/gi,
    ignoreFile: (rel) => rel === 'src/types/arma.ts' || rel.endsWith('.d.ts'),
  },
  {
    name: 'Non-Placeholder SteamID64',
    regex: /\b7656119(?!80000000\d{2}\b)\d{10}\b/g,
  },
  {
    name: 'Personal Nickname / Team Branding / Private Domain',
    regex: /\b(?:Liga|POSITIVE TEAM|Positive Team|anato|arma-ops\.net)\b/gi,
  },
  {
    name: 'Real Yandex.Disk Public Share Link',
    regex: /https?:\/\/(?:disk\.yandex\.[a-z]+\/d|yadi\.sk\/d)\/(?!YOUR_PUBLIC_FOLDER\b)[A-Za-z0-9_-]{6,}/gi,
  },
];

// RFC 1918, loopback, link-local, RFC 5737 documentation IPs, DNS resolvers, and placeholder ranges are allowed
function isAllowedIp(ip) {
  if (ip === '0.0.0.0' || ip === '127.0.0.1' || ip === '1.1.1.1' || ip === '2.2.2.2' || ip === '8.8.8.8' || ip === '1.2.3.4') {
    return true;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  if (parts[0] === 10 || parts[0] === 127 || parts[0] === 255 || parts[0] === 0) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  // RFC 5737 TEST-NET-1, TEST-NET-2, TEST-NET-3
  if (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) return true;
  if (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) return true;
  if (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) return true;
  // RFC multicast (e.g. UPnP SSDP 239.255.255.250)
  if (parts[0] >= 224 && parts[0] <= 239) return true;
  return false;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const rel = path.relative(ROOT_DIR, fullPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) || rel.startsWith('resources/steamcmd')) continue;
      walkFiles(fullPath, out);
    } else if (entry.isFile()) {
      if (IGNORED_FILES.has(entry.name)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTS.has(ext)) continue;
      out.push({ fullPath, rel });
    }
  }
  return out;
}

function runPrivacyCheck() {
  const findings = [];

  // 1. Check forbidden runtime files in root
  for (const rf of FORBIDDEN_RUNTIME_FILES) {
    if (fs.existsSync(path.join(ROOT_DIR, rf))) {
      findings.push({
        file: rf,
        line: 0,
        rule: 'Runtime Secret/State File Present in Repo Root',
        snippet: rf,
      });
    }
  }

  // 2. Scan source & config files
  const files = walkFiles(ROOT_DIR);
  const ipRegex = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;

  for (const { fullPath, rel } of files) {
    const content = fs.readFileSync(fullPath, 'utf8');
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of RULES) {
        if (rule.ignoreFile && rule.ignoreFile(rel)) continue;
        rule.regex.lastIndex = 0;
        const m = rule.regex.exec(line);
        if (m) {
          findings.push({
            file: rel,
            line: i + 1,
            rule: rule.name,
            snippet: line.trim().slice(0, 120),
          });
        }
      }

      // Check for leaked public IPv4 addresses (skip GeoIP country prefix lookup files & User-Agent strings)
      if (
        rel !== 'src/components/CountryFlag.tsx' &&
        !line.includes('User-Agent') &&
        !line.includes('Chrome/') &&
        !line.includes('AppleWebKit/')
      ) {
        ipRegex.lastIndex = 0;
        let ipMatch;
        while ((ipMatch = ipRegex.exec(line)) !== null) {
          if (!isAllowedIp(ipMatch[0])) {
            findings.push({
              file: rel,
              line: i + 1,
              rule: `Public IPv4 Address (${ipMatch[0]})`,
              snippet: line.trim().slice(0, 120),
            });
          }
        }
      }
    }
  }

  if (findings.length > 0) {
    console.error(`\n[Privacy Check FAILED] Найдено потенциальных утечек: ${findings.length}\n`);
    for (const f of findings) {
      console.error(`  - [${f.rule}] ${f.file}${f.line ? `:${f.line}` : ''}\n      ${f.snippet}`);
    }
    process.exit(1);
  }

  console.log(`[Privacy Check PASSED] Проверено файлов: ${files.length}. Персональных данных, секретов, реальных IP и никнеймов не обнаружено.`);
}

runPrivacyCheck();
