import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SAMPLE_WALLET = 'So11111111111111111111111111111111111111112';

/**
 * Import src/config.js with a fresh module instance inside an isolated cwd and env.
 *
 * @param {Record<string, string | undefined>} envOverrides
 * @param {string} cwd
 * @param {string} tag
 */
async function importFreshConfig(envOverrides, cwd, tag) {
  const originalCwd = process.cwd();
  const keys = [
    'COINGECKO_API_KEY',
    'WATCH_WALLETS',
    'ALERT_MOVE_PCT',
    'ALERT_PNL_USD',
    'DATA_DIR',
    'PORT',
  ];
  const savedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

  try {
    process.chdir(cwd);
    for (const key of keys) {
      if (envOverrides[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = envOverrides[key];
      }
    }
    const mod = await import(`../src/config.js?case=${tag}-${Date.now()}`);
    return mod.default;
  } finally {
    process.chdir(originalCwd);
    for (const key of keys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  }
}

test('config loads with defaults when optional env vars are unset', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wallet-watchdog-test-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const config = await importFreshConfig({ WATCH_WALLETS: SAMPLE_WALLET }, tmpDir, 'defaults');

  assert.equal(config.coingeckoApiKey, null);
  assert.deepEqual(config.watchWallets, [SAMPLE_WALLET]);
  assert.equal(config.alertMovePct, 5);
  assert.equal(config.alertPnlUsd, 100);
  assert.equal(config.dataDir, path.resolve(tmpDir, 'data'));
  assert.equal(config.port, 3000);
});

test('config throws a clear error when WATCH_WALLETS is missing', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wallet-watchdog-missing-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  await assert.rejects(
    () => importFreshConfig({}, tmpDir, 'missing'),
    /Missing required environment variables: WATCH_WALLETS/
  );
});

test('config rejects invalid Solana addresses in WATCH_WALLETS', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wallet-watchdog-invalid-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  await assert.rejects(
    () => importFreshConfig({ WATCH_WALLETS: 'not-a-valid-address' }, tmpDir, 'invalid'),
    /invalid Solana address/i
  );
});
