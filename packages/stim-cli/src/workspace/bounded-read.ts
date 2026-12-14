/** Default timeout for a bounded filesystem read of a checkout layout. */
export const READ_TIMEOUT_MS = 3000;

/**
 * The filesystem reads, of the home scan, a checkout's source scan or a discovery listing, that timed out and have
 * not settled. A timed-out native read cannot be cancelled, so while any is pending no further read of any kind starts:
 * a hung mount holds one libuv thread however many readings and scans are asked for, and concurrent reads that started
 * before either timed out stay tracked until every one settles. Module state, so the bound is per JavaScript isolate:
 * the daemon's main thread and its passes thread each have their own.
 */
const hung = new Set<{ label: string; settled?: Promise<void> }>();

export class Unanswered extends Error {}

/** The folder whose read timed out and is still pending, or null when none is. */
export function hungRead(): string | null {
  for (const entry of hung) return entry.label;
  return null;
}

/** Settles once the current pending read has settled, or null when no read is pending. */
export function pendingRead(): Promise<void> | null {
  for (const entry of hung) return entry.settled ?? null;
  return null;
}

/**
 * `start()`'s result, or an `Unanswered` rejection when it has not answered in `timeoutMs`; the read keeps running, and
 * stays tracked until it settles. It starts no read at all while any is pending.
 * When `signal` aborts first it rejects with the abort reason at once, and the unsettled read stays tracked too.
 */
export async function answered<T>(
  label: string,
  start: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const current = hungRead();
  if (current !== null) throw new Unanswered(`a read of ${current} is still pending`);
  signal?.throwIfAborted();
  const read = start();
  let timer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  let settled = false;
  const settle = () => {
    settled = true;
  };
  read.then(settle, settle);
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(new Unanswered('timed out')), timeoutMs);
        if (signal) {
          stop = () => fail(signal.reason);
          signal.addEventListener('abort', stop, { once: true });
        }
      }),
    ]);
  } catch (error) {
    if (error instanceof Unanswered || (signal?.aborted && !settled)) {
      const mine: { label: string; settled?: Promise<void> } = { label };
      hung.add(mine);
      const release = () => {
        hung.delete(mine);
      };
      mine.settled = read.then(release, release);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener('abort', stop);
  }
}
