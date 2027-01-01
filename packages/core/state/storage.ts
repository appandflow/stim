import { spawn } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { configDir } from '../config-dir.ts';
import { machineSettingValue } from './settings-registry.ts';
import { trackWorker } from './workers.ts';

const CHECK_TIMEOUT_MS = 10_000;
const RECHECK_MS = 30_000;
/** The folder in `storage.dir` that holds everything Stim keeps there. */
export const STORAGE_FOLDER = 'stim-storage';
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

const PROBE_NOW = `
const { args, options, done, port } = require('node:worker_threads').workerData;
const run = require('node:util').promisify(require('node:child_process').execFile);
run(process.execPath, args, options)
  .then(({ stdout }) => stdout, (error) => (error.killed ? null : error.message))
  .then((answer) => {
    port.postMessage(answer);
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
  });
`;
const CODE = 'STIM_STORAGE_UNAVAILABLE';

/** Why the storage directory cannot be used now. */
export type StorageProblem = { code: typeof CODE; message: string; remedy: string };

const problemOf = (message: string, remedy: string): StorageProblem => ({ code: CODE, message, remedy });

export class StorageUnavailableError extends Error implements StorageProblem {
  readonly code: typeof CODE = CODE;
  readonly remedy: string;

  constructor({ message, remedy }: StorageProblem) {
    super(message);
    this.name = 'StorageUnavailableError';
    this.remedy = remedy;
  }
}

type Probe = { problem: StorageProblem | null; real?: string };

function describe(dir: string, answer: string | null, timeoutMs: number): Probe {
  if (answer?.startsWith('ok ')) return { problem: null, real: answer.slice(3) };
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
            `is missing or has no ${STORAGE_FOLDER} folder made by Stim, as when its disk is not connected`,
            `Connect the disk that holds it. ${wait} \`stim settings set storage.dir <directory>\` starts again with an empty directory.`,
          ]
        : [`cannot be used (${answer})`, `Give this user read and write access to it. ${wait}`];
  return { problem: problemOf(`The storage directory ${dir} (storage.dir) ${reason}.`, `${remedy} ${revert}`) };
}

/**
 * Reads the storage directory `dir` in a child process: macOS can hold an `open` on another volume until a person answers
 * a dialog, and only the end of its process ends that call. `create` first makes the folder Stim uses inside `dir`,
 * which has to exist. Nothing it starts keeps this process alive.
 */
function probe(dir: string, create = false, timeoutMs = CHECK_TIMEOUT_MS): Promise<Probe> {
  return new Promise<Probe>((done) => {
    const child = spawn(process.execPath, ['-e', CHECK, dir, STORAGE_FOLDER, MARKER, ...(create ? ['create'] : [])], {
      cwd: homedir(),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let answer = '';
    const kill = () => child.kill('SIGKILL');
    process.once('exit', kill);
    const settle = (value: string | null) => {
      kill();
      clearTimeout(timer);
      process.off('exit', kill);
      child.stdout.destroy();
      done(describe(dir, value, timeoutMs));
    };
    const timer = setTimeout(() => settle(null), timeoutMs).unref();
    child.unref();
    if ('unref' in child.stdout && typeof child.stdout.unref === 'function') child.stdout.unref();
    child.stdout.on('data', (chunk) => (answer += chunk));
    child.on('error', (error) => settle(error.message));
    child.on('close', (code) => settle(answer || `exit code ${code}`));
  }).catch((error: Error) => describe(dir, error.message, timeoutMs));
}

/**
 * `probe` for a synchronous caller, which it blocks. `spawnSync` waits for its child even after the time limit, and a
 * dead disk can keep a killed child from ending, so another thread runs the child and this one waits a limited time.
 */
function probeNow(dir: string, timeoutMs = CHECK_TIMEOUT_MS): Probe {
  const done = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2: port } = new MessageChannel();
  const options = { cwd: homedir(), timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true };
  const workerData = { args: ['-e', CHECK, dir, STORAGE_FOLDER, MARKER], options, done, port };
  const worker = trackWorker(new Worker(PROBE_NOW, { eval: true, execArgv: [], workerData, transferList: [port] }));
  worker.on('error', () => {}).unref();
  Atomics.wait(done, 0, 0, timeoutMs + 250);
  return describe(dir, receiveMessageOnPort(port1)?.message ?? null, timeoutMs);
}

function keepAlive<T>(work: Promise<T>): Promise<T> {
  const hold = setInterval(() => {}, RECHECK_MS);
  return work.finally(() => clearInterval(hold));
}

/** Why `dir` cannot be the storage directory, or null; makes the folder Stim uses in it. */
export async function prepareStorage(dir: string): Promise<StorageProblem | null> {
  return (await keepAlive(probe(dir, true))).problem;
}

type Setting = { dir: string; invalid?: StorageProblem };

/** `storage.dir`, or null while it is unset. Nothing else reads the setting to find a folder. */
function storageSetting(home: string = configDir()): Setting | null {
  const file = join(home, 'config.json');
  let read: { value?: unknown; error: string | null };
  try {
    read = machineSettingValue('storage.dir', { config: JSON.parse(readFileSync(file, 'utf8')), env: {} });
  } catch (failure) {
    if (failure instanceof Error && 'code' in failure && /^(ENOENT|ENOTDIR)$/.test(String(failure.code))) return null;
    read = { error: `${file} cannot be read (${String(failure)})` };
  }
  const remedy =
    'Repair that file if it cannot be read. Otherwise ask the user which directory to use, then run `stim settings set storage.dir <directory>`.';
  if (read.error) return { dir: file, invalid: problemOf(`storage.dir cannot be used: ${read.error}`, remedy) };
  return typeof read.value === 'string' ? { dir: resolve(read.value) } : null;
}

export const storageConfigured = (): boolean => storageSetting() !== null;

interface StorageCheck {
  at: number;
  /** Undefined until the first check has answered. */
  problem: StorageProblem | null | undefined;
  /** The canonical path of the folder, once a check passed. */
  real?: string;
  running: Promise<StorageProblem | null> | null;
}

type CheckOptions = { fresh?: boolean; timeoutMs?: number; now?: boolean };

const checks = new Map<string, StorageCheck>();

/** The last check of `dir` in this thread; starts one when there is none or it is 30 s old. `now` waits for a first one. */
function checkOf(dir: string, { fresh = false, timeoutMs, now }: CheckOptions = {}): StorageCheck {
  const check: StorageCheck = checks.get(dir) ?? { at: 0, problem: undefined, running: null };
  checks.set(dir, check);
  if (now && check.problem === undefined) return Object.assign(check, probeNow(dir, timeoutMs), { at: Date.now() });
  if (check.running || (!fresh && Date.now() - check.at < RECHECK_MS)) return check;
  check.running = probe(dir, false, timeoutMs).then(({ problem, real }) => {
    Object.assign(check, { at: Date.now(), problem, running: null, ...(real ? { real } : {}) });
    return problem;
  });
  return check;
}

/**
 * Why `storage.dir` cannot be used, or null when it can or is unset, from the last check. It waits for a new check, at
 * most 10 s, when that one is over a minute old or with `fresh`.
 */
export async function checkStorage(options: CheckOptions = {}): Promise<StorageProblem | null> {
  const setting = storageSetting();
  if (!setting || setting.invalid) return setting?.invalid ?? null;
  const check = checkOf(setting.dir, options);
  const recent = !options.fresh && Date.now() - check.at < 2 * RECHECK_MS;
  return check.running && !recent ? keepAlive(check.running) : (check.problem ?? null);
}

let watched = false;

/**
 * Checks `storage.dir` now and every 30 s. From then on nothing in this thread blocks for a check, so a thread that
 * has to keep answering calls it before it reads anything else.
 */
export function watchStorage(timeoutMs?: number): void {
  if (watched) return;
  watched = true;
  storageStatus({ fresh: true, timeoutMs });
  setInterval(() => storageStatus({ fresh: true, timeoutMs }), RECHECK_MS).unref();
}

/** The build worker root that goes with the storage directory `dir`: `server.workerRoot` while the user names no other. */
export const storedWorkerRoot = (dir: string): string => join(dir, STORAGE_FOLDER, 'build-worker');

/** Whether `path` is in the folder of a storage directory, by its name alone. */
export const inStorageFolder = (path: string): boolean => `${path}${sep}`.includes(`${sep}${STORAGE_FOLDER}${sep}`);

/** Whether `path` is in a build worker root of a storage directory, by its name alone. */
export const inStoredWorkerRoot = (path: string): boolean => `${path}${sep}`.includes(storedWorkerRoot(sep) + sep);

/** A build worker's area does not count: its builds run in a Stim home of their own, which has no storage directory. */
const inStorage = (path: string): boolean => inStorageFolder(path) && !inStoredWorkerRoot(path);

/** Rejects with `STIM_STORAGE_UNAVAILABLE` unless `storage.dir` is unset, passes a new check or cannot hold `path`. */
export async function requireStorage(path?: string): Promise<void> {
  if (path !== undefined && !inStorage(path)) return;
  const problem = await checkStorage({ fresh: true });
  if (problem) throw new StorageUnavailableError(problem);
}

/**
 * The folder in `storage.dir` that holds Stim's large data, or null while that setting is unset. Every default path in
 * it comes from here, and it throws `STIM_STORAGE_UNAVAILABLE` unless the last check of that directory passed, so no
 * caller can read the directory while its reads may block. The first use in a thread runs that check and blocks for
 * it, at most `timeoutMs` or 10 s; after `watchStorage` it throws until the check has answered instead.
 */
// @ref LLP 0041#one-accessor -- a path nobody may use yet is never handed out
export function storageRoot(home?: string, timeoutMs?: number): string | null {
  const setting = storageSetting(home);
  if (!setting) return null;
  const problem = setting.invalid ?? checkOf(setting.dir, { timeoutMs, now: !watched }).problem;
  if (problem === null) return join(setting.dir, STORAGE_FOLDER);
  const checking = `The storage directory ${setting.dir} (storage.dir) is still being checked.`;
  throw new StorageUnavailableError(problem ?? problemOf(checking, 'Run the command again in a few seconds.'));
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
 * so a synchronous read of it could block. `timeoutMs` limits the check that a first use in a thread waits for.
 */
export function storageBlocked(path: string, timeoutMs?: number): boolean {
  if (!inStorage(path)) return false;
  const usable = ifStorage(() => storageRoot(undefined, timeoutMs));
  const real = usable && checks.get(dirname(usable))?.real;
  return ![usable, real].some((root) => root && `${path}${sep}`.startsWith(root + sep));
}

/** The storage directory and why it cannot be used, as far as this thread knows; null while `storage.dir` is unset. */
export function storageStatus(options?: CheckOptions): { dir: string; problem: string | null } | null {
  const setting = storageSetting();
  if (!setting) return null;
  const problem = setting.invalid ?? checkOf(setting.dir, options).problem;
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
