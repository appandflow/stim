import { spawn } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { configDir } from '../config-dir.ts';
import { machineSettingValue } from './settings-registry.ts';

const CHECK_TIMEOUT_MS = 10_000;
const RECHECK_MS = 30_000;
const FOLDER = 'stim-storage';
const MARKER = 'stim-storage.json';

const CHECK = `
const fs = require('node:fs');
const path = require('node:path');
const [dir, folder, marker, create] = process.argv.slice(1);
const root = path.join(dir, folder);
const file = path.join(root, marker);
try {
  fs.readdirSync(dir);
  if (create && !fs.existsSync(file)) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ version: 1 }) + '\\n');
  }
  fs.readFileSync(file);
  fs.accessSync(root, fs.constants.W_OK);
  process.stdout.write('ok ' + fs.realpathSync(root));
} catch (error) {
  process.stdout.write(String(error.code || error.message));
}
`;

/** Why the storage directory cannot be used now. */
export interface StorageProblem {
  code: 'STIM_STORAGE_UNAVAILABLE';
  message: string;
  remedy: string;
}

export class StorageUnavailableError extends Error implements StorageProblem {
  readonly code = 'STIM_STORAGE_UNAVAILABLE';
  readonly remedy: string;

  constructor({ message, remedy }: StorageProblem) {
    super(message);
    this.name = 'StorageUnavailableError';
    this.remedy = remedy;
  }
}

function describe(dir: string, answer: string | null, timeoutMs: number): StorageProblem {
  const wait = 'Stim checks the directory again by itself, so run the command again once it answers.';
  const revert =
    'Ask the user before you change or unset storage.dir: `stim settings unset storage.dir` puts the data in the Stim home.';
  const [reason, remedy] =
    answer === null
      ? [
          `did not answer within ${timeoutMs / 1000} s`,
          process.platform === 'darwin'
            ? `macOS may not be answering its access check for that disk. A person at this Mac answers any permission dialog open on its screen, or gives Stim Host Full Disk Access in System Settings, which skips the check. Otherwise check the disk. ${wait}`
            : `Check the disk that holds it. ${wait}`,
        ]
      : answer === 'ENOENT' || answer === 'ENOTDIR'
        ? [
            `is missing or has no ${FOLDER} folder made by Stim, as when its disk is not connected`,
            `Connect the disk that holds it. ${wait} \`stim settings set storage.dir <directory>\` starts again with an empty directory.`,
          ]
        : [`cannot be used (${answer})`, `Give this user read and write access to it. ${wait}`];
  return {
    code: 'STIM_STORAGE_UNAVAILABLE',
    message: `The storage directory ${dir} (storage.dir) ${reason}.`,
    remedy: `${remedy} ${revert}`,
  };
}

/**
 * Reads the storage directory `dir` in a child process: macOS can hold an `open` on another volume until a person answers
 * a dialog, and only the end of its process ends that call. `create` first makes the folder Stim uses inside `dir`,
 * which has to exist. Nothing it starts keeps this process alive.
 */
function probe(
  dir: string,
  { create = false, timeoutMs = CHECK_TIMEOUT_MS }: { create?: boolean; timeoutMs?: number } = {},
): Promise<{ problem: StorageProblem | null; real?: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['-e', CHECK, dir, FOLDER, MARKER, ...(create ? ['create'] : [])], {
      cwd: homedir(),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let answer = '';
    const kill = () => child.kill('SIGKILL');
    process.once('exit', kill);
    const settle = (value: string | null) => {
      clearTimeout(timer);
      process.off('exit', kill);
      child.stdout.destroy();
      done(
        value?.startsWith('ok ')
          ? { problem: null, real: value.slice(3) }
          : { problem: describe(dir, value, timeoutMs) },
      );
    };
    const timer = setTimeout(() => {
      kill();
      settle(null);
    }, timeoutMs).unref();
    child.unref();
    if ('unref' in child.stdout && typeof child.stdout.unref === 'function') child.stdout.unref();
    child.stdout.on('data', (chunk) => (answer += chunk));
    child.on('error', (error) => settle(error.message));
    child.on('close', (code) => settle(answer || `exit code ${code}`));
  });
}

async function keepAlive<T>(work: Promise<T>): Promise<T> {
  const hold = setInterval(() => {}, RECHECK_MS);
  try {
    return await work;
  } finally {
    clearInterval(hold);
  }
}

/** Why `dir` cannot be the storage directory, or null; makes the folder Stim uses in it. */
export async function prepareStorage(dir: string): Promise<StorageProblem | null> {
  return (await keepAlive(probe(dir, { create: true }))).problem;
}

type Setting = { dir: string; invalid?: StorageProblem };

/** `storage.dir`, or null while it is unset. Nothing else reads the setting to find a folder. */
function storageSetting(home: string = configDir()): Setting | null {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  } catch {
    return null;
  }
  const { value, error } = machineSettingValue('storage.dir', { config, env: {} });
  if (error)
    return {
      dir: join(home, 'config.json'),
      invalid: {
        code: 'STIM_STORAGE_UNAVAILABLE',
        message: `storage.dir cannot be used: ${error}`,
        remedy: 'Ask the user which directory to use, then run `stim settings set storage.dir <directory>`.',
      },
    };
  return typeof value === 'string' ? { dir: resolve(value) } : null;
}

export function storageConfigured(home?: string): boolean {
  return storageSetting(home) !== null;
}

interface StorageCheck {
  at: number;
  /** Undefined until the first check has answered. */
  problem: StorageProblem | null | undefined;
  /** The canonical path of the folder, once a check passed. */
  real?: string;
  running: Promise<StorageProblem | null> | null;
}

const checks = new Map<string, StorageCheck>();

/** The last check of `dir` in this thread; starts one when there is none or it is 30 s old. */
function checkOf(
  dir: string,
  { fresh = false, timeoutMs }: { fresh?: boolean; timeoutMs?: number } = {},
): StorageCheck {
  let check = checks.get(dir);
  if (!check) checks.set(dir, (check = { at: 0, problem: undefined, running: null }));
  if (check.running || (!fresh && Date.now() - check.at < RECHECK_MS)) return check;
  const current = check;
  current.running = probe(dir, { timeoutMs }).then(({ problem, real }) => {
    Object.assign(current, { at: Date.now(), problem, running: null, ...(real ? { real } : {}) });
    return problem;
  });
  return current;
}

/**
 * Why `storage.dir` cannot be used, or null when it can or is unset, from the last check. It waits for a new check, at
 * most 10 s, when that one is over a minute old or with `fresh`.
 */
export async function checkStorage(
  options: { fresh?: boolean; timeoutMs?: number } = {},
): Promise<StorageProblem | null> {
  const setting = storageSetting();
  if (!setting) return null;
  if (setting.invalid) return setting.invalid;
  const check = checkOf(setting.dir, options);
  const recent = !options.fresh && Date.now() - check.at < 2 * RECHECK_MS;
  return check.running && !recent ? keepAlive(check.running) : (check.problem ?? null);
}

/** Checks `storage.dir` now and every 30 s, so the synchronous reads of a long-lived thread have a recent result. */
export function watchStorage(): void {
  void checkStorage();
  setInterval(() => void checkStorage(), RECHECK_MS).unref();
}

/** Rejects with `STIM_STORAGE_UNAVAILABLE` unless `storage.dir` is unset or passes a new check. */
export async function requireStorage(): Promise<void> {
  const problem = await checkStorage({ fresh: true });
  if (problem) throw new StorageUnavailableError(problem);
}

/**
 * The folder in `storage.dir` that holds Stim's large data, or null while that setting is unset. Every default path in
 * it comes from here, and it throws `STIM_STORAGE_UNAVAILABLE` until a check of that directory passed and after one
 * failed, so no caller can read the directory while its reads may block.
 */
// @ref LLP 0041#one-accessor -- a path nobody may use yet is never handed out
export function storageRoot(home?: string): string | null {
  const setting = storageSetting(home);
  if (!setting) return null;
  const problem = setting.invalid ?? checkOf(setting.dir).problem;
  if (problem === null) return join(setting.dir, FOLDER);
  throw new StorageUnavailableError(
    problem ?? {
      code: 'STIM_STORAGE_UNAVAILABLE',
      message: `The storage directory ${setting.dir} (storage.dir) is still being checked.`,
      remedy: 'Run the command again in a few seconds.',
    },
  );
}

/** What `read` returns, or null while the storage directory it needs cannot be used. */
export function ifStorage<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof StorageUnavailableError) return null;
    throw error;
  }
}

/**
 * Whether a path Stim saved earlier is in a storage directory other than the one that is set and passed its last check,
 * so a synchronous read of it could block. It reads nothing on that disk.
 */
export function storageBlocked(path: string): boolean {
  const end = `${path}${sep}`.indexOf(`${sep}${FOLDER}${sep}`);
  if (end < 0) return false;
  const root = path.slice(0, end + 1 + FOLDER.length);
  const usable = ifStorage(storageRoot);
  return usable === null || (root !== usable && root !== checks.get(dirname(usable))?.real);
}

/** The storage directory and why it cannot be used, as far as this thread knows; null while `storage.dir` is unset. */
export function storageStatus(): { dir: string; problem: string | null } | null {
  const setting = storageSetting();
  if (!setting) return null;
  const problem = setting.invalid ?? checkOf(setting.dir).problem;
  return { dir: setting.dir, problem: problem === undefined ? 'checking' : (problem?.message ?? null) };
}

/**
 * The path on another macOS volume that `home` is or links to, or null. It reads only the link itself, never the volume.
 */
export function externalHome(home: string = configDir(), platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'darwin') return null;
  let target = home;
  try {
    target = resolve(dirname(home), readlinkSync(home));
  } catch {}
  return target.startsWith('/Volumes/') ? target : null;
}
