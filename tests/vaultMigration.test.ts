import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  resolveOrCreateVaultSecret,
  encryptAndSaveVaultFile,
  decryptVaultFile,
} from '../src/server/bootstrap';

test('Vault auto-generates unique .vault-key (0600) and transparently migrates legacy FIXED_SALT_KEY vault', () => {
  const prevEnv1 = process.env.ARMA_VAULT_SECRET;
  const prevEnv2 = process.env.ARMA_VAULT_SECRET_KEY;
  delete process.env.ARMA_VAULT_SECRET;
  delete process.env.ARMA_VAULT_SECRET_KEY;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arma-vault-test-'));
  const vaultPath = path.join(tmpDir, 'db-config.vault');
  const keyPath = path.join(tmpDir, '.vault-key');

  try {
    // 1. Simulate legacy db-config.vault encrypted with old static key
    const legacyKey = crypto.scryptSync('ArmaCommanderMasterVaultSecretSalt2026', 'arma-commander-salt-v1', 32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
    const sampleCfg = { host: '127.0.0.1', port: 3306, user: 'arma', password: 'secret-db-password', database: 'arma_rcon' };
    let ciphertext = cipher.update(JSON.stringify(sampleCfg), 'utf8', 'hex');
    ciphertext += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    fs.writeFileSync(
      vaultPath,
      JSON.stringify({ iv: iv.toString('hex'), authTag, ciphertext }, null, 2),
      'utf8'
    );

    // 2. Decrypt triggers auto-generation of .vault-key + one-time re-encryption to keyVersion 2
    const decrypted = decryptVaultFile(vaultPath);
    assert.deepEqual(decrypted, sampleCfg);
    assert.equal(fs.existsSync(keyPath), true, '.vault-key must be auto-created');

    const generatedSecret = fs.readFileSync(keyPath, 'utf8').trim();
    assert.equal(generatedSecret.length, 64, 'Auto-generated key must be 256-bit hex (64 chars)');

    if (process.platform !== 'win32') {
      const mode = fs.statSync(keyPath).mode & 0o777;
      assert.equal(mode, 0o600, '.vault-key permissions must be 0600');
    }

    const migratedRaw = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
    assert.equal(migratedRaw.keyVersion, 2, 'Vault file must be re-encrypted with keyVersion 2');

    // 3. Subsequent resolveOrCreateVaultSecret reuses the exact same generated key
    assert.equal(resolveOrCreateVaultSecret(tmpDir), generatedSecret);

    // 4. Direct save + decrypt roundtrip works cleanly
    const updatedCfg = { ...sampleCfg, host: '10.0.0.15' };
    assert.equal(encryptAndSaveVaultFile(vaultPath, updatedCfg), true);
    assert.deepEqual(decryptVaultFile(vaultPath), updatedCfg);
  } finally {
    if (prevEnv1 !== undefined) process.env.ARMA_VAULT_SECRET = prevEnv1;
    if (prevEnv2 !== undefined) process.env.ARMA_VAULT_SECRET_KEY = prevEnv2;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
