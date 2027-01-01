import { hungRead } from '../workspace/bounded-read.ts';

/**
 * Ends the process with `code` without joining its threads, where Node has `process.execve`. `process.exit` joins every
 * libuv pool thread, so it blocks on a filesystem call that never answers; `execve` drops them.
 */
export function exitWithoutJoining(code: number): never {
  if (process.platform !== 'win32' && process.execve) {
    process.emit('exit', code);
    process.execve('/bin/sh', ['sh', '-c', `exit ${code}`]);
  }
  process.exit(code);
}

/**
 * Ends a stimd process with its `process.exitCode`. Without `process.execve`, a stimd whose filesystem read is still
 * pending sends itself SIGKILL instead of waiting for that read.
 */
export function exitStimd(): never {
  const code = typeof process.exitCode === 'number' ? process.exitCode : 0;
  // @ref LLP 0021#a-shutdown-has-a-deadline -- no thread can hold the process alive once stimd has ended
  if ((process.platform === 'win32' || !process.execve) && hungRead() !== null) {
    process.emit('exit', code);
    process.kill(process.pid, 'SIGKILL');
  }
  exitWithoutJoining(code);
}
