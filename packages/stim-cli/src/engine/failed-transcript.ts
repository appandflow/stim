import { copyFileSync } from 'node:fs';
import { isDiskFull, readTail, reportDiskFull } from '../disk-full.ts';

const TAIL_BYTES = 64 * 1024;

/**
 * Copies a failed build's transcript beside the log, where the next build in the workspace, which truncates the
 * log, leaves it. The name does not end in `.ndjson`, so `stim logs` keeps reading only the current run. A later
 * failed build replaces it. Returns the copy's path, or the log's own path when it cannot be copied. A build that
 * ran out of disk is reported as `disk_full` on the volume of the log.
 */
export function retainFailedTranscript(logFile: string): string {
  if (isDiskFull(readTail(logFile, TAIL_BYTES))) reportDiskFull('a native build', logFile);
  const kept = `${logFile}.failed`;
  try {
    copyFileSync(logFile, kept);
    return kept;
  } catch (error) {
    if (isDiskFull(error)) reportDiskFull('copying a failed build transcript', kept);
    return logFile;
  }
}
