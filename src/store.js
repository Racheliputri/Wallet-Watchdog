import fs from 'node:fs/promises';
import path from 'node:path';

const SAFE_WALLET_RE = /^[A-Za-z0-9_-]+$/;
const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}$/;

const fileLocks = new Map();

/**
 * Serialize in-process read-modify-write operations targeting the same file path.
 *
 * @template T
 * @param {string} filePath
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function withFileLock(filePath, task) {
  const previous = fileLocks.get(filePath) ?? Promise.resolve();
  const next = previous.then(task, task);
  const cleanup = next.then(
    () => {
      if (fileLocks.get(filePath) === cleanup) {
        fileLocks.delete(filePath);
      }
    },
    () => {
      if (fileLocks.get(filePath) === cleanup) {
        fileLocks.delete(filePath);
      }
    }
  );
  fileLocks.set(filePath, cleanup);
  return next;
}

/**
 * Resolve the base data directory for store operations.
 *
 * @param {string} [dataDir]
 * @returns {string}
 */
function resolveDataDir(dataDir) {
  const dir = dataDir || process.env.DATA_DIR || './data';
  return path.resolve(dir);
}

/**
 * Validate a wallet identifier before using it in file paths.
 *
 * @param {string} wallet
 * @returns {string}
 */
function assertSafeWallet(wallet) {
  if (typeof wallet !== 'string' || !SAFE_WALLET_RE.test(wallet)) {
    throw new Error(`Invalid wallet identifier: "${String(wallet)}"`);
  }
  return wallet;
}

/**
 * Normalize a date input into YYYY-MM-DD format.
 *
 * @param {string | Date | undefined} dateInput
 * @returns {string}
 */
function formatDateKey(dateInput) {
  if (dateInput === undefined) {
    return new Date().toISOString().slice(0, 10);
  }
  if (dateInput instanceof Date) {
    if (Number.isNaN(dateInput.getTime())) {
      throw new Error('Invalid Date passed to saveBrief');
    }
    return dateInput.toISOString().slice(0, 10);
  }
  if (typeof dateInput === 'string') {
    const candidate = dateInput.trim().slice(0, 10);
    if (DATE_PREFIX_RE.test(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Invalid brief date "${String(dateInput)}" (expected YYYY-MM-DD)`);
}

/**
 * Atomically write text content to a file using a same-directory temp file and rename.
 *
 * @param {string} filePath
 * @param {string} content
 * @returns {Promise<void>}
 */
async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${suffix}.tmp`);

  try {
    await fs.writeFile(tempPath, content, 'utf8');
    await fs.rename(tempPath, filePath);
  } catch (err) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Atomically write JSON data to a file.
 *
 * @param {string} filePath
 * @param {unknown} data
 * @returns {Promise<void>}
 */
async function atomicWriteJson(filePath, data) {
  await atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Read and parse a JSON file, returning fallback if it does not exist.
 *
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function readJsonOrDefault(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return fallback;
    }
    throw new Error(`Failed to read JSON file ${filePath}: ${err.message}`);
  }
}

/**
 * Load the most recent snapshot for a wallet, or null if none exists.
 *
 * @param {string} wallet
 * @param {string} [dataDir]
 * @returns {Promise<Record<string, any> | null>}
 */
export async function loadSnapshot(wallet, dataDir) {
  assertSafeWallet(wallet);
  const filePath = path.join(resolveDataDir(dataDir), 'snapshots', `${wallet}.json`);
  return readJsonOrDefault(filePath, null);
}

/**
 * Save a wallet snapshot atomically.
 *
 * @param {string} wallet
 * @param {Record<string, any>} snapshot
 * @param {string} [dataDir]
 * @returns {Promise<string>}
 */
export async function saveSnapshot(wallet, snapshot, dataDir) {
  assertSafeWallet(wallet);
  const filePath = path.join(resolveDataDir(dataDir), 'snapshots', `${wallet}.json`);
  await atomicWriteJson(filePath, snapshot);
  return filePath;
}

/**
 * Load all recorded alerts.
 *
 * @param {string} [dataDir]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function loadAlerts(dataDir) {
  const filePath = path.join(resolveDataDir(dataDir), 'alerts.json');
  const data = await readJsonOrDefault(filePath, []);
  return Array.isArray(data) ? data : [];
}

/**
 * Append an alert record to alerts.json atomically.
 *
 * @param {Record<string, any>} alert
 * @param {string} [dataDir]
 * @returns {Promise<Record<string, any>>}
 */
export async function appendAlert(alert, dataDir) {
  if (!alert || typeof alert !== 'object') {
    throw new Error('Alert must be a non-null object');
  }
  const filePath = path.join(resolveDataDir(dataDir), 'alerts.json');
  const entry = {
    ...alert,
    recordedAt: alert.recordedAt ?? new Date().toISOString(),
  };

  await withFileLock(filePath, async () => {
    const existing = await readJsonOrDefault(filePath, []);
    const alerts = Array.isArray(existing) ? existing : [];
    alerts.push(entry);
    await atomicWriteJson(filePath, alerts);
  });

  return entry;
}

/**
 * Load the brief index list.
 *
 * @param {string} [dataDir]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function loadBriefIndex(dataDir) {
  const indexPath = path.join(resolveDataDir(dataDir), 'briefs', 'index.json');
  const data = await readJsonOrDefault(indexPath, []);
  return Array.isArray(data) ? data : [];
}

/**
 * Save a markdown brief under briefs/YYYY-MM-DD-<wallet-short>.md and update briefs/index.json.
 *
 * @param {{
 *   wallet: string,
 *   content: string,
 *   date?: string | Date,
 *   [key: string]: any
 * }} brief
 * @param {string} [dataDir]
 * @returns {Promise<{
 *   filePath: string,
 *   indexPath: string,
 *   filename: string,
 *   entry: Record<string, any>
 * }>}
 */
export async function saveBrief(brief, dataDir) {
  if (!brief || typeof brief !== 'object') {
    throw new Error('Brief must be a non-null object');
  }

  const { wallet, content, date, ...meta } = brief;
  assertSafeWallet(wallet);

  if (typeof content !== 'string') {
    throw new Error('Brief content must be a string');
  }

  const baseDir = resolveDataDir(dataDir);
  const dateStr = formatDateKey(date);
  const walletShort = wallet.slice(0, 8);
  const filename = `${dateStr}-${walletShort}.md`;
  const filePath = path.join(baseDir, 'briefs', filename);
  const indexPath = path.join(baseDir, 'briefs', 'index.json');

  await atomicWriteFile(filePath, content);

  const entry = {
    ...meta,
    id: `${dateStr}-${walletShort}`,
    filename,
    path: `briefs/${filename}`,
    wallet,
    walletShort,
    date: dateStr,
    updatedAt: new Date().toISOString(),
  };

  await withFileLock(indexPath, async () => {
    const existing = await readJsonOrDefault(indexPath, []);
    const list = Array.isArray(existing) ? existing : [];
    const filtered = list.filter((item) => item && item.filename !== filename);
    filtered.push(entry);
    filtered.sort(
      (a, b) =>
        String(b.date ?? '').localeCompare(String(a.date ?? '')) ||
        String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
    );
    await atomicWriteJson(indexPath, filtered);
  });

  return { filePath, indexPath, filename, entry };
}

/**
 * Load persisted agent state, returning an empty object if none exists.
 *
 * @param {string} [dataDir]
 * @returns {Promise<Record<string, any>>}
 */
export async function loadState(dataDir) {
  const filePath = path.join(resolveDataDir(dataDir), 'state.json');
  const data = await readJsonOrDefault(filePath, {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

/**
 * Save agent state atomically.
 *
 * @param {Record<string, any>} state
 * @param {string} [dataDir]
 * @returns {Promise<string>}
 */
export async function saveState(state, dataDir) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('State must be a non-null plain object');
  }
  const filePath = path.join(resolveDataDir(dataDir), 'state.json');
  await atomicWriteJson(filePath, state);
  return filePath;
}

/**
 * Create a store instance bound to a specific data directory.
 *
 * @param {string} [dataDir]
 */
export function createStore(dataDir) {
  const resolvedDir = resolveDataDir(dataDir);
  return {
    dataDir: resolvedDir,
    loadSnapshot: (wallet) => loadSnapshot(wallet, resolvedDir),
    saveSnapshot: (wallet, snapshot) => saveSnapshot(wallet, snapshot, resolvedDir),
    loadAlerts: () => loadAlerts(resolvedDir),
    appendAlert: (alert) => appendAlert(alert, resolvedDir),
    loadBriefIndex: () => loadBriefIndex(resolvedDir),
    saveBrief: (brief) => saveBrief(brief, resolvedDir),
    loadState: () => loadState(resolvedDir),
    saveState: (state) => saveState(state, resolvedDir),
  };
}
