import { spawn } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { configDir, STORAGE_FOLDER, storageRoot } from '../index.ts';

const CHECK_TIMEOUT_MS = 10_000;
const RECHECK_MS = 30_000;
const KILL_WAIT_MS = 3000;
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
  const revert = 'To keep the data in the Stim home instead, run `stim settings unset storage.dir`.';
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
            `Connect the disk that holds it. ${wait} To start again with an empty directory, run \`stim settings set storage.dir <directory>\`.`,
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
 * which has to exist. Resolves why the directory cannot be used, or null, also when the child cannot be killed.
 */
export function probeStorage(
  dir: string,
  { create = false, timeoutMs = CHECK_TIMEOUT_MS }: { create?: boolean; timeoutMs?: number } = {},
): Promise<StorageProblem | null> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['-e', CHECK, dir, STORAGE_FOLDER, MARKER, ...(create ? ['create'] : [])], {
      cwd: homedir(),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let answer = '';
    let abandon: NodeJS.Timeout | undefined;
    const settle = (value: string | null) => {
      clearTimeout(timer);
      clearTimeout(abandon);
      done(value === '' ? null : describe(dir, value, timeoutMs));
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      abandon = setTimeout(() => {
        child.unref();
        settle(null);
      }, KILL_WAIT_MS);
    }, timeoutMs);
    child.stdout.on('data', (chunk) => (answer += chunk));
    child.on('error', (error) => settle(error.message));
    child.on('close', (code, signal) => settle(signal ? null : code === 0 ? answer : answer || `exit code ${code}`));
  });
}

interface StorageCheck {
  home: string;
  root: string | null;
  at: number;
  /** Undefined until the first check of `root` has answered. */
  problem: StorageProblem | null | undefined;
  running: Promise<StorageProblem | null> | null;
}

let last: StorageCheck | null = null;

/**
 * Why `storage.dir` cannot be used now, or null when it can or is unset. The first call waits for a check; later ones
 * return the last result and check again in the background once it is 30 s old. `fresh` always waits for a new result.
 */
export async function checkStorage({
  fresh = false,
  timeoutMs,
}: { fresh?: boolean; timeoutMs?: number } = {}): Promise<StorageProblem | null> {
  const home = configDir();
  if (last && !fresh && last.home === home && Date.now() - last.at < RECHECK_MS)
    return last.problem === undefined ? last.running : last.problem;
  const root = storageRoot();
  const previous: StorageCheck | null = last?.home === home && last.root === root ? last : null;
  if (root === null) {
    last = { home, root, at: Date.now(), problem: null, running: null };
    return null;
  }
  if (previous?.running) return fresh || previous.problem === undefined ? previous.running : previous.problem;
  const check: StorageCheck = { home, root, at: Date.now(), problem: previous?.problem, running: null };
  check.running = probeStorage(dirname(root), { timeoutMs }).then((problem) => {
    check.problem = problem;
    check.at = Date.now();
    check.running = null;
    return problem;
  });
  last = check;
  return fresh || check.problem === undefined ? check.running : check.problem;
}

/** Rejects with `STIM_STORAGE_UNAVAILABLE` unless `storage.dir` is unset or answers a new check. */
export async function requireStorage(): Promise<void> {
  const problem = await checkStorage({ fresh: true });
  if (problem) throw new StorageUnavailableError(problem);
}

/**
 * Whether `path` is in the storage directory while the last `checkStorage` of this thread found it unusable or has not
 * answered yet, so a synchronous read of it could block. Reads nothing itself.
 */
export function storageBlocked(path: string): boolean {
  if (!last?.root || last.problem === null) return false;
  return path === last.root || path.startsWith(last.root + sep);
}

/** The storage directory and why it cannot be used, from this thread's last check; null while `storage.dir` is unset. */
export function storageStatus(): { dir: string; problem: string | null } | null {
  if (!last?.root) return null;
  const problem = last.problem === undefined ? 'The first check has not answered yet.' : last.problem;
  return { dir: dirname(last.root), problem: typeof problem === 'string' ? problem : (problem?.message ?? null) };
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

/** The folder of `name` in the storage directory, else in the Stim home. */
export function storagePath(...name: string[]): string {
  return join(storageRoot() ?? configDir(), ...name);
}
