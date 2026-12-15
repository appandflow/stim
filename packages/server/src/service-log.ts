import { randomBytes } from 'node:crypto';
import { constants, fstatSync, ftruncate, lstatSync, readFileSync, type BigIntStats } from 'node:fs';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { LOG_ROTATE_BYTES, rotatedLogPath, withDirLockTransaction } from '@stim-cli/core';

const ftruncateAsync = promisify(ftruncate);
const CHECK_INTERVAL_MS = 60_000;
const DEFAULT_FDS: readonly number[] = [1, 2];

function fdIsAppend(fd: number): boolean {
  if (process.platform !== 'linux') return true;
  try {
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const match = /^flags:\s*([0-7]+)/m.exec(info);
    if (!match?.[1]) return false;
    return (Number.parseInt(match[1], 8) & constants.O_APPEND) !== 0;
  } catch {
    return false;
  }
}

function matchOpenFd(fileStat: BigIntStats, fds: readonly number[]): number | null {
  for (const fd of fds) {
    try {
      const fdStat = fstatSync(fd, { bigint: true });
      if (fdStat.isFile() && fdStat.dev === fileStat.dev && fdStat.ino === fileStat.ino && fdIsAppend(fd)) return fd;
    } catch {}
  }
  return null;
}

/**
 * Copy-truncates an append-opened service log in place once it reaches `maxBytes`, keeping at most the newest
 * `maxBytes` (aligned to a line boundary when sliced) in `<logPath>.1`. launchd, systemd (`StandardOutput=append:`)
 * and Windows `service-runner` keep their open append descriptor across the process's lifetime, so renaming alone
 * would leave writes growing the rotated inode.
 */
export async function rotateOpenLog(
  logPath: string,
  { maxBytes = LOG_ROTATE_BYTES, fds = DEFAULT_FDS }: { maxBytes?: number; fds?: readonly number[] } = {},
): Promise<boolean> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return false;
  let initial: BigIntStats;
  try {
    initial = await lstat(logPath, { bigint: true });
  } catch {
    return false;
  }
  const threshold = BigInt(maxBytes);
  if (!initial.isFile() || initial.size < threshold) return false;
  if (matchOpenFd(initial, fds) === null) return false;
  return withDirLockTransaction(
    `${logPath}.lock`,
    async () => {
      let current: BigIntStats;
      try {
        current = await lstat(logPath, { bigint: true });
      } catch {
        return false;
      }
      if (!current.isFile() || current.size < threshold) return false;
      const matchedFd = matchOpenFd(current, fds);
      if (matchedFd === null) return false;
      const handle = await open(logPath, 'r');
      let kept: Buffer;
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== current.dev || opened.ino !== current.ino || opened.size < threshold) {
          return false;
        }
        const offset = opened.size > threshold ? opened.size - threshold : 0n;
        const length = Number(opened.size - offset);
        const buf = Buffer.allocUnsafe(length);
        let total = 0;
        while (total < length) {
          const { bytesRead } = await handle.read(buf, total, length - total, Number(offset) + total);
          if (bytesRead === 0) break;
          total += bytesRead;
        }
        if (total < length) return false;
        const slice = buf.subarray(0, total);
        if (offset > 0n) {
          const newline = slice.indexOf(10);
          kept = newline !== -1 && newline + 1 < slice.length ? slice.subarray(newline + 1) : slice;
        } else {
          kept = slice;
        }
      } finally {
        await handle.close();
      }
      const rotated = rotatedLogPath(logPath);
      const tmp = `${logPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await writeFile(tmp, kept, { mode: 0o600 });
        await rename(tmp, rotated);
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
      try {
        await ftruncateAsync(matchedFd, 0);
      } catch (error) {
        // On Windows, an O_APPEND handle opened with FILE_APPEND_DATA lacks FILE_WRITE_DATA for SetEndOfFile.
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (
          process.platform !== 'win32' ||
          (code !== 'EACCES' && code !== 'EPERM' && code !== 'EBADF' && code !== 'EINVAL')
        ) {
          throw error;
        }
        let pathStat: BigIntStats;
        try {
          pathStat = await lstat(logPath, { bigint: true });
        } catch (statError) {
          const statCode = statError instanceof Error && 'code' in statError ? statError.code : undefined;
          if (statCode === 'ENOENT') return false;
          throw statError;
        }
        if (!pathStat.isFile() || pathStat.dev !== current.dev || pathStat.ino !== current.ino) return false;
        let writeHandle;
        try {
          writeHandle = await open(logPath, 'r+');
        } catch (openError) {
          const openCode = openError instanceof Error && 'code' in openError ? openError.code : undefined;
          if (openCode === 'ENOENT') return false;
          throw openError;
        }
        try {
          const verified = await writeHandle.stat({ bigint: true });
          if (!verified.isFile() || verified.dev !== current.dev || verified.ino !== current.ino) return false;
          await writeHandle.truncate(0);
        } finally {
          await writeHandle.close();
        }
      }
      return true;
    },
    { waitMs: 100, pollMs: 10 },
  );
}

/** Rotates `logPath` immediately and periodically while one of `fds` points to it; no-op otherwise. */
export function startServiceLogRotation(
  logPath: string,
  options: { maxBytes?: number; intervalMs?: number; fds?: readonly number[] } = {},
): () => void {
  const fds = options.fds ?? DEFAULT_FDS;
  let attached = false;
  try {
    const st = lstatSync(logPath, { bigint: true });
    attached = st.isFile() && matchOpenFd(st, fds) !== null;
  } catch {
    attached = false;
  }
  if (!attached) return () => {};
  const intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS;
  let stopped = false;
  let inFlight = false;
  const check = () => {
    if (stopped || inFlight) return;
    inFlight = true;
    void rotateOpenLog(logPath, options)
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  };
  check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
