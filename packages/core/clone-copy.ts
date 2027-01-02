import fs from 'node:fs/promises';
import { constants } from 'node:fs';

/** A file below this size is copied in-process: starting `cp` costs more than the blocks a clone would share. */
export const CLONE_MIN_BYTES: number = 1024 * 1024;

export interface CloneCopyOptions {
  /** Resolves after the child and its owned child work have ended; rejects when it fails or `signal` aborts it. */
  runFile: (file: string, args: string[]) => Promise<unknown>;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
}

/**
 * Copies the file or directory `from` to `to`, which must not exist, sharing its blocks where the filesystem can.
 * Symbolic links inside a directory are copied as they are. A copied file gets a new modification time; files inside a
 * cloned directory keep theirs. Nothing is left at `to` when the copy fails or is cancelled.
 */
export async function cloneCopy(
  from: string,
  to: string,
  { runFile, signal, platform = process.platform }: CloneCopyOptions,
): Promise<void> {
  signal?.throwIfAborted();
  const source = await fs.stat(from);
  const directory = source.isDirectory();
  try {
    // libuv ignores COPYFILE_FICLONE on macOS and copies every byte: https://github.com/libuv/libuv/pull/5295
    if (platform === 'darwin' && (directory || source.size >= CLONE_MIN_BYTES)) {
      try {
        await runFile('cp', directory ? ['-c', '-R', from, to] : ['-c', from, to]);
        signal?.throwIfAborted();
        if (!directory) {
          // clonefile(2) keeps the source's modification time, which would hide a changed input from an incremental build.
          const now = new Date();
          await fs.utimes(to, now, now);
        }
        return;
      } catch (error) {
        if (signal?.aborted) throw error;
        await fs.rm(to, { recursive: true, force: true });
      }
    }
    if (directory)
      await fs.cp(from, to, {
        recursive: true,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
        filter: () => {
          signal?.throwIfAborted();
          return true;
        },
      });
    else await fs.copyFile(from, to, constants.COPYFILE_FICLONE);
    signal?.throwIfAborted();
  } catch (error) {
    await fs.rm(to, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
