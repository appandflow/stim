import { isJsonObject, readStateFile } from './json-file.ts';
import { discoveryCensusFile } from './paths.ts';

/**
 * A checkout Stim does not fully manage: `scan` ones the full scan found outside a home dot-folder, `dot-folder` ones
 * under one, both reported only, so Stim does nothing with them, `untracked` ones only automatic discovery would reach, so Stim
 * does nothing with them while `maintenance.autoDiscover` is off, and `unchecked` ones could not be revalidated this time
 * because a read did not answer (neither managed nor gone; any measurement is from an earlier run).
 */
export interface CensusFind {
  path: string;
  kind: 'scan' | 'dot-folder' | 'untracked' | 'unchecked';
  /** The folder whose direct children include the checkout, the one `maintenance.managedFolders` would take. */
  folder: string;
  /** Whether `maintenance.managedFolders` can name `folder`: the home folder and the folders holding it cannot. */
  adoptable: boolean;
  /** When its build output was last measured, epoch ms; 0 when it was not measured yet. */
  evaluatedAt: number;
  /**
   * When the daemon last tried to measure it, epoch ms, whether or not the run got far enough to measure anything; it
   * only orders the work, so a checkout whose run is cut short does not stay first. Absent in a file written before it
   * existed, which reads as never tried.
   */
  attemptedAt?: number;
  /** The recognised build directories in it, the ones Stim would clear. */
  dirs: number;
  /** How many of them were measured, and how many were tried and failed or timed out (the rest are not measured yet). */
  measuredDirs: number;
  failedDirs: number;
  /** How many of the measured directories were walked by a `du` that exited non-zero: their bytes are a lower bound. */
  partialDirs: number;
  /** The bytes of the measured directories; never an estimate of the others. */
  bytes: number;
  /** Listing its build directories failed or did not answer, so nothing about its output is known. */
  unreadable: boolean;
  /**
   * When git last wrote in the checkout (epoch ms): the newest modification time of the git directory's HEAD, index and
   * logs/HEAD. Null is unknown, never old. It says nothing about edits made without touching git.
   */
  gitActivityAt: number | null;
}

/**
 * What the daemon derived from the last full scan for the doctor listing and the low-disk line: which finds Stim does
 * not fully manage, and the size of their build output. Commands read it and never walk the disk.
 */
export interface DiscoveryCensus {
  /** Version 1 classifications are stale. Only the daemon reuses their measurements. */
  version: 1 | 2;
  /** When the daemon last wrote it, epoch ms. */
  at: number;
  /** The `ranAt` of the scan it was derived from. */
  scanRanAt: number;
  /** The `maintenance.managedFolders` entries it was classified under, as absolute paths. */
  roots: string[];
  /** The existing, non-broad folders of `roots` with symlinks resolved, as the classification used; commands compare strings only. */
  canonicalRoots: string[];
  /** The `maintenance.autoDiscover` value it was classified under; absent in a file written before it existed, which was on. */
  autoDiscover?: boolean;
  /** With `autoDiscover` false, when the `untracked` list was last computed, epoch ms; it is reused for a day. */
  untrackedAt?: number;
  /** Some find has a directory not measured yet, so another run continues. */
  pending: boolean;
  finds: CensusFind[];
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

function parseFind(value: unknown, version: DiscoveryCensus['version']): CensusFind | null {
  if (
    !isJsonObject(value) ||
    typeof value.path !== 'string' ||
    (value.kind !== 'scan' &&
      value.kind !== 'dot-folder' &&
      value.kind !== 'untracked' &&
      value.kind !== 'unchecked' &&
      !(version === 1 && value.kind === 'reduce-only')) ||
    typeof value.folder !== 'string' ||
    typeof value.adoptable !== 'boolean' ||
    !finite(value.evaluatedAt) ||
    !finite(value.dirs) ||
    !finite(value.measuredDirs) ||
    !finite(value.failedDirs) ||
    !finite(value.partialDirs) ||
    !finite(value.bytes) ||
    typeof value.unreadable !== 'boolean' ||
    (value.gitActivityAt !== null && !finite(value.gitActivityAt)) ||
    (value.attemptedAt !== undefined && !finite(value.attemptedAt))
  )
    return null;
  return {
    path: value.path,
    kind: value.kind === 'reduce-only' ? 'scan' : value.kind,
    folder: value.folder,
    adoptable: value.adoptable,
    evaluatedAt: value.evaluatedAt,
    dirs: value.dirs,
    measuredDirs: value.measuredDirs,
    failedDirs: value.failedDirs,
    partialDirs: value.partialDirs,
    bytes: value.bytes,
    unreadable: value.unreadable,
    gitActivityAt: value.gitActivityAt,
    ...(value.attemptedAt === undefined ? {} : { attemptedAt: value.attemptedAt }),
  };
}

/** Rejects missing, corrupt or unsupported payloads without throwing. */
export function parseDiscoveryCensus(value: unknown): DiscoveryCensus | null {
  if (
    !isJsonObject(value) ||
    (value.version !== 1 && value.version !== 2) ||
    !finite(value.at) ||
    !finite(value.scanRanAt) ||
    !strings(value.roots) ||
    !strings(value.canonicalRoots) ||
    typeof value.pending !== 'boolean' ||
    (value.autoDiscover !== undefined && typeof value.autoDiscover !== 'boolean') ||
    (value.untrackedAt !== undefined && !finite(value.untrackedAt)) ||
    !Array.isArray(value.finds)
  )
    return null;
  const finds: CensusFind[] = [];
  for (const entry of value.finds) {
    const find = parseFind(entry, value.version);
    if (!find) return null;
    finds.push(find);
  }
  return {
    version: value.version,
    at: value.at,
    scanRanAt: value.scanRanAt,
    roots: value.roots,
    canonicalRoots: value.canonicalRoots,
    ...(value.autoDiscover === undefined ? {} : { autoDiscover: value.autoDiscover }),
    ...(value.untrackedAt === undefined ? {} : { untrackedAt: value.untrackedAt }),
    pending: value.pending,
    finds,
  };
}

/**
 * The census file: `absent` (the daemon has not written one), `unreadable` (it exists and could not be read), or `read`
 * with the census, which is null when the contents do not parse or are another version.
 */
export type DiscoveryCensusFile =
  | { status: 'absent' }
  | { status: 'unreadable' }
  | { status: 'read'; census: DiscoveryCensus | null };

export function readDiscoveryCensusFile(): DiscoveryCensusFile {
  let text: string;
  try {
    text = readStateFile(discoveryCensusFile());
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? { status: 'absent' }
      : { status: 'unreadable' };
  }
  try {
    return { status: 'read', census: parseDiscoveryCensus(JSON.parse(text)) };
  } catch {
    return { status: 'read', census: null };
  }
}
