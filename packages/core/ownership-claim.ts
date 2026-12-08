import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { debuglog } from 'node:util';
import { quotedPath } from './quoted-path.ts';
import {
  captureProcessIdentity,
  captureProcessToken,
  fromEarlierBoot,
  inspectProcessIdentity,
  processTokenBootId,
  type ProcessRecord,
} from './process-identity.ts';

export type ClaimMode = 'exclusive' | 'shared';

export interface ClaimDetails {
  readonly [key: string]: unknown;
}

export interface ClaimOwner {
  pid: number;
  processToken: string;
}

export interface ClaimHolder {
  path: string;
  claimId: string;
  mode: ClaimMode;
  owner: ClaimOwner;
  startedAt: string;
  details: ClaimDetails;
  child: ClaimOwner | null;
  childDeclared: boolean;
  childPending?: boolean;
}

export interface ClaimHandle {
  root: string;
  path: string;
  claimId: string;
  mode: ClaimMode;
  owner: ClaimOwner;
  startedAt: string;
  details: ClaimDetails;
  label: string;
}

export interface ClaimAttempt {
  acquired?: ClaimHandle;
  held?: ClaimHolder;
  waitingFor?: ClaimHolder[];
  pending?: ClaimHandle;
  reaped: ClaimHolder[];
}

export interface ClaimSetState {
  exclusive: ClaimHolder | null;
  shared: ClaimHolder[];
  reaped: ClaimHolder[];
}

export interface ClaimProblem {
  path: string;
  reason: string;
  engineDirs?: string[];
  pendingChild?: boolean;
  /** The holder, when the problem is a claim whose liveness could not be decided. */
  owner?: ClaimOwner;
  startedAt?: string;
  /** The Stim home its holder named, for a claim in a store several homes share. */
  home?: string;
  /** The details its holder recorded, when the claim could be read. */
  details?: ClaimDetails;
}

export interface ClaimSurvey {
  live: ClaimHolder[];
  dead: ClaimHolder[];
  unresolved: ClaimProblem[];
  orphans: string[];
}

export interface ClaimOptions {
  root: string;
  mode: ClaimMode;
  details?: ClaimDetails;
  label?: string;
  /** The process whose liveness the claim follows: this process by default, or a process this one started and verified. */
  owner?: ClaimOwner;
}

export const CLAIM_REFUSED = 'STIM_CLAIM_REFUSED';
export const CLAIM_UNAVAILABLE = 'STIM_CLAIM_UNAVAILABLE';

const EXCLUSIVE_DIR = 'exclusive';
const SHARED_DIR = 'shared';
const CLAIM_SUFFIX = '.claim';
const CHILD_SUFFIX = '.child';
const STAGING_PREFIX = '.staging-';
const PUBLISH_ATTEMPTS = 64;
const WIN32_SETTLE_MS = 2000;
const WIN32_SETTLE_STEP_MS = 5;
const debug = debuglog('stim:claim');

export class ClaimRefusedError extends Error {
  readonly code: string = CLAIM_REFUSED;
  readonly claimPath: string;
  readonly reason: string;
  readonly removeCommand: string;
  readonly blockingFile: boolean;

  constructor({
    claimPath,
    root,
    reason,
    label,
    blockingFile = false,
  }: {
    claimPath: string;
    root: string;
    reason: string;
    label: string;
    blockingFile?: boolean;
  }) {
    const removeCommand = blockingFile
      ? `mv -i ${quotedPath(claimPath)} ${quotedPath(`${claimPath}.stim-backup`)}`
      : claimRemoveCommand(claimPath.startsWith(root) ? claimPath : root);
    super(
      blockingFile
        ? `The ${label} claim store is blocked by a non-directory path at ${claimPath}. Inspect it before moving it aside; its contents may be unrelated to Stim. Preserve it with the command below (an existing backup prompts before overwriting), then run the command again:\n  ${removeCommand}`
        : `Stim cannot tell whether the ${label} claim at ${claimPath} is still held: ${reason}. ` +
            'It will not remove a claim it cannot prove is dead, and it will not wait on one either. ' +
            `If nothing is using it, remove the claim and run the command again:\n  ${removeCommand}`,
    );
    this.claimPath = claimPath;
    this.reason = reason;
    this.removeCommand = removeCommand;
    this.blockingFile = blockingFile;
  }
}

export class ClaimUnavailableError extends Error {
  readonly code: string = CLAIM_UNAVAILABLE;
  readonly reason: string;
  readonly remedy: string;

  constructor(reason: string, { claimPath, remedy }: { claimPath?: string; remedy?: string } = {}) {
    super(
      claimPath
        ? `Stim could not write the ownership claim at ${claimPath}: ${reason}.`
        : `Stim could not record a process identity, so it cannot take an ownership claim: ${reason}.`,
    );
    this.reason = reason;
    this.remedy =
      remedy ??
      (claimPath
        ? `Restore write access to the existing claim store at ${quotedPath(claimPath)} (check parent permissions, an antivirus or endpoint agent holding its files, symlink targets, mount access and sandbox rules)`
        : 'Reinstall Stim so the unique-pid native module for this platform is present');
  }
}

const powershellPath = (path: string): string => `'${path.replaceAll(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;

/** A shell-quoted removal command for one claim or child file, or recursively for a directory; PowerShell on Windows. */
export function claimRemoveCommand(path: string): string {
  const onlyThisFile = path.endsWith(CLAIM_SUFFIX) || path.endsWith(CHILD_SUFFIX);
  if (process.platform === 'win32') {
    return `Remove-Item ${onlyThisFile ? '' : '-Recurse '}-Force -LiteralPath ${powershellPath(path)}`;
  }
  return `rm ${onlyThisFile ? '-f' : '-rf'} ${quotedPath(path)}`;
}

/** `claimRemoveCommand` that, for a claim file, also names its child file (on Windows, only when it exists). */
export function claimFilesRemoveCommand(path: string): string {
  if (process.platform === 'win32') {
    return path.endsWith(CLAIM_SUFFIX) && existsSync(childPath(path))
      ? `Remove-Item -Force -LiteralPath ${powershellPath(path)}, ${powershellPath(childPath(path))}`
      : claimRemoveCommand(path);
  }
  return path.endsWith(CLAIM_SUFFIX)
    ? `rm -f ${quotedPath(path)} ${quotedPath(childPath(path))}`
    : claimRemoveCommand(path);
}

/** Removal commands run one after another: `&&` in a POSIX shell, `;` in PowerShell, where `Remove-Item` fails on an absent path. */
export function joinRemoveCommands(commands: readonly string[]): string {
  return commands.join(process.platform === 'win32' ? '; ' : ' && ');
}

/** An unresolved claim as one clause: why, who held it (pid, claim time and whether it still runs), and where it is. */
export function claimProblemText(problem: ClaimProblem): string {
  const status = problem.owner ? inspectProcessIdentity(problem.owner) : null;
  const holder = problem.owner
    ? `; its owner pid ${problem.owner.pid}${problem.startedAt ? ` (claimed ${problem.startedAt})` : ''} ${
        status === 'gone' ? 'is no longer running' : status === 'same' ? 'is running' : 'could not be identified'
      }`
    : '';
  return `${problem.reason}${holder}; the claim is at ${problem.path}`;
}

/** An unresolved claim as one line: `claimProblemText` and the command that removes it once nothing uses it. */
export function describeClaimProblem(
  problem: ClaimProblem,
  removeCommand: string = claimFilesRemoveCommand(problem.path),
): string {
  return `${claimProblemText(problem)}. If nothing is using it, run: ${removeCommand}`;
}

export function isClaimRefusal(err: unknown): err is ClaimRefusedError {
  return (err as { code?: string })?.code === CLAIM_REFUSED;
}

export function isClaimUnavailable(err: unknown): err is ClaimUnavailableError {
  return (err as { code?: string })?.code === CLAIM_UNAVAILABLE;
}

export interface ClaimFailure {
  code: string;
  message: string;
  remedy: string;
}

/** Convert an unresolved claim, unavailable identity or inaccessible warm claim store into command recovery guidance. */
export function claimFailure(err: unknown, retryCommand: string | null): ClaimFailure | null {
  const retry = retryCommand === null ? 'retry the same Stim command' : `run \`${retryCommand}\` again`;
  if (isClaimRefusal(err)) {
    return {
      code: CLAIM_REFUSED,
      message: err.message,
      remedy: `Run \`${err.removeCommand}\`, then ${retry}.`,
    };
  }
  if (isClaimUnavailable(err)) {
    return {
      code: CLAIM_UNAVAILABLE,
      message: err.message,
      remedy: err.remedy
        ? `${err.remedy}, then ${retry}.`
        : `Check that no process from the failed command is still running, then ${retry}.`,
    };
  }
  return null;
}

export function exclusiveClaimDir(root: string): string {
  return join(root, EXCLUSIVE_DIR);
}

export function sharedClaimDir(root: string): string {
  return join(root, SHARED_DIR);
}

function childPath(claimPath: string): string {
  return `${claimPath.slice(0, -CLAIM_SUFFIX.length)}${CHILD_SUFFIX}`;
}

function asOwner(record: unknown): ClaimOwner | null {
  const candidate = record as { pid?: unknown; processToken?: unknown } | null;
  if (!candidate || typeof candidate !== 'object') return null;
  if (typeof candidate.pid !== 'number' || !Number.isSafeInteger(candidate.pid) || candidate.pid <= 0) return null;
  if (typeof candidate.processToken !== 'string' || !candidate.processToken) return null;
  return { pid: candidate.pid, processToken: candidate.processToken };
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run a read, listing or removal and resolve the one answer Windows leaves ambiguous. NTFS answers
 * ERROR_ACCESS_DENIED, which Node reports as EPERM, for a name whose removal by another process is still
 * in flight, and for every name below it, where POSIX answers ENOENT; measured to settle within 134 ms
 * with 12 processes on 4 cores (https://github.com/appandflow/stim/issues/883), and within 986 ms on an
 * oversubscribed hosted windows-latest runner (https://github.com/appandflow/stim/issues/943). The call
 * is reissued in small steps until a call issued WIN32_SETTLE_MS after the first EPERM still answers
 * EPERM, so a call that was itself descheduled past the window never ends it: a result or ENOENT is the
 * settled answer, and an EPERM that outlasts the window is a real denial, thrown exactly as a POSIX
 * EACCES is. This bounds the resolution of an ambiguous OS answer; it never waits on a holder.
 */
function settledAnswer<T>(path: string, call: () => T): T {
  if (process.platform !== 'win32') return call();
  let denied: number | undefined;
  for (;;) {
    const asked = Date.now();
    try {
      const result = call();
      if (denied !== undefined) debug('%s settled after %d ms', path, Date.now() - denied);
      return result;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EPERM') throw err;
      denied ??= Date.now();
      if (asked - denied >= WIN32_SETTLE_MS) {
        debug('%s still answers EPERM after %d ms', path, Date.now() - denied);
        throw err;
      }
    }
    sleepSync(WIN32_SETTLE_STEP_MS);
  }
}

class Unreadable {
  readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }
}

const NOT_JSON = new Unreadable('its record is missing, truncated or not valid JSON');

function readRecord(path: string, what: string): string | null | Unreadable {
  try {
    return settledAnswer(path, () => readFileSync(path, 'utf-8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    return new Unreadable(`its ${what} could not be read (${code || (err as Error)?.message})`);
  }
}

function readChild(
  claimPath: string,
): { record: ClaimOwner | null; pending: boolean; children?: ClaimOwner[] } | null | Unreadable {
  const text = readRecord(childPath(claimPath), 'child record');
  if (text === null || text instanceof Unreadable) return text;
  try {
    const value: unknown = JSON.parse(text);
    const record = value && typeof value === 'object' && 'record' in value ? value.record : undefined;
    const listed =
      record === null && value && typeof value === 'object' && 'children' in value && Array.isArray(value.children)
        ? value.children.map(asOwner)
        : [];
    const children =
      listed.length > 0 && listed.every((child): child is ClaimOwner => child !== null) ? listed : undefined;
    return { record: asOwner(record), pending: record === null, ...(children ? { children } : {}) };
  } catch {
    return NOT_JSON;
  }
}

function readClaim(path: string, mode: ClaimMode): ClaimHolder | null | Unreadable {
  const text = readRecord(path, 'record');
  if (text === null || text instanceof Unreadable) return text;
  let parsed;
  try {
    parsed = JSON.parse(text) as { claimId?: unknown; owner?: unknown; startedAt?: unknown; details?: unknown };
  } catch {
    return NOT_JSON;
  }
  const owner = asOwner(parsed?.owner);
  if (!owner || typeof parsed.claimId !== 'string' || !parsed.claimId) return NOT_JSON;
  const child = readChild(path);
  if (child instanceof Unreadable) return child;
  return {
    path,
    claimId: parsed.claimId,
    mode,
    owner,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    details: (parsed.details && typeof parsed.details === 'object' ? parsed.details : {}) as ClaimDetails,
    child: child?.record ?? null,
    childDeclared: child !== null,
    ...(child?.pending ? { childPending: true } : {}),
  };
}

/**
 * Whether any member of the process group `pid` leads is alive. A recorded child is resolved through
 * its group rather than through the one process, so a package manager's postinstall descendant keeps
 * the claim after the manager exits. A pgid, unlike a ProcessRecord, carries no identity: a recycled
 * one reads as alive, which holds a claim longer than it needs to be held and never frees a live one.
 */
export function processGroupAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

type Liveness = 'live' | 'dead' | 'unknown';

function recordedChildLiveness(child: ClaimOwner): Liveness {
  const status = inspectProcessIdentity(child);
  if (status === 'same') return 'live';
  if (status === 'gone') return processGroupAlive(child.pid) ? 'live' : 'dead';
  return 'unknown';
}

/** Whether `owner` ran in this boot and, on Linux, this PID namespace, where a missing pid means a gone process. */
function sameBootAndPidNamespace(owner: ClaimOwner): boolean {
  const recorded = processTokenBootId(owner.processToken);
  return recorded !== null && recorded === processTokenBootId(captureProcessToken(process.pid));
}

function childLiveness(claimPath: string, owner: ClaimOwner): Liveness | 'none' {
  const child = readChild(claimPath);
  if (child === null) return 'none';
  if (child instanceof Unreadable) return 'unknown';
  if (child.record) return recordedChildLiveness(child.record);
  // @ref LLP 0007#a-fence-records-every-child-it-starts -- a pending marker that lists its children is as dead as they are
  if (!child.children || !sameBootAndPidNamespace(owner)) return 'unknown';
  const each = child.children.map(recordedChildLiveness);
  return each.includes('live') ? 'live' : each.includes('unknown') ? 'unknown' : 'dead';
}

export function claimLiveness(holder: ClaimHolder): Liveness {
  const status = inspectProcessIdentity(holder.owner);
  if (status === 'same') return 'live';
  if (status === 'unknown') return 'unknown';
  // @ref LLP 0007#a-null-child-is-never-recovered-within-one-boot -- no process outlives a reboot
  if (holder.childPending && fromEarlierBoot(holder.owner)) return 'dead';
  const child = childLiveness(holder.path, holder.owner);
  return child === 'none' ? 'dead' : child;
}

function refuse(root: string, claimPath: string, label: string, reason: string): never {
  throw new ClaimRefusedError({ claimPath, root, label, reason });
}

function refuseNonDirectory(root: string, path: string, label: string): never {
  let blocking: string | null = null;
  for (let level = path; ; level = dirname(level)) {
    try {
      if (!statSync(level).isDirectory()) {
        blocking = level;
        break;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') break;
    }
    if (dirname(level) === level) break;
  }
  if (blocking === null) {
    throw new ClaimUnavailableError(
      'the non-directory path could not be identified; the claim store may have changed',
      { claimPath: root },
    );
  }
  throw new ClaimRefusedError({
    root,
    claimPath: blocking,
    label,
    reason: 'the claim path is a file, not a claim directory',
    blockingFile: true,
  });
}

function names(dir: string): string[] | 'unreadable' {
  try {
    return settledAnswer(dir, () => {
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      if (!entry) return [];
      return entry.isDirectory() ? readdirSync(dir).toSorted() : 'unreadable';
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    return 'unreadable';
  }
}

function survey(dir: string, mode: ClaimMode, into: ClaimSurvey): void {
  const listed = names(dir);
  if (listed === 'unreadable') {
    into.unresolved.push({ path: dir, reason: 'its directory could not be read' });
    return;
  }
  const claims = new Set(listed.filter((name) => name.endsWith(CLAIM_SUFFIX)));
  const orphans = listed.filter(
    (name) => name.endsWith(CHILD_SUFFIX) && !claims.has(`${name.slice(0, -CHILD_SUFFIX.length)}${CLAIM_SUFFIX}`),
  );
  for (const name of orphans) into.orphans.push(join(dir, name));
  for (const name of listed) {
    if (!name.endsWith(CLAIM_SUFFIX)) continue;
    const path = join(dir, name);
    const holder = readClaim(path, mode);
    if (holder === null) continue;
    if (holder instanceof Unreadable) {
      into.unresolved.push({ path, reason: holder.reason });
      continue;
    }
    const liveness = claimLiveness(holder);
    if (liveness === 'live') into.live.push(holder);
    else if (liveness === 'dead') into.dead.push(holder);
    else {
      into.unresolved.push({
        path,
        owner: holder.owner,
        startedAt: holder.startedAt,
        ...(holder.childPending ? { pendingChild: true } : {}),
        ...(typeof holder.details.home === 'string' ? { home: holder.details.home } : {}),
        details: holder.details,
        ...(Array.isArray(holder.details.engineDirs)
          ? {
              engineDirs: holder.details.engineDirs.filter(
                (entry): entry is string => typeof entry === 'string' && /^[0-9a-f]{12}$/.test(entry),
              ),
            }
          : {}),
        reason:
          holder.childDeclared && !holder.child
            ? 'it spawned the process that holds it and was killed before recording which one'
            : 'its process identity token does not decode, so the holder cannot be identified',
      });
    }
  }
  const foreign = listed.filter((name) => !orphans.includes(name));
  if (foreign.length > 0 && claims.size === 0) {
    into.unresolved.push({ path: dir, reason: 'it holds files Stim did not write' });
  }
}

/** Classify every claim in a claim set without removing anything and without refusing. */
export function readClaimSet(root: string): ClaimSurvey {
  const state: ClaimSurvey = { live: [], dead: [], unresolved: [], orphans: [] };
  try {
    const entry = settledAnswer(root, () => lstatSync(root, { throwIfNoEntry: false }));
    if (!entry) return state;
    if (!entry.isDirectory()) {
      state.unresolved.push({ path: root, reason: 'it is not a real directory' });
      return state;
    }
  } catch {
    state.unresolved.push({ path: root, reason: 'its directory could not be read' });
    return state;
  }
  survey(exclusiveClaimDir(root), 'exclusive', state);
  survey(sharedClaimDir(root), 'shared', state);
  return state;
}

function removeOrRefuse(path: string, root: string, claimPath: string, label: string): void {
  try {
    settledAnswer(path, () => unlinkSync(path));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    refuse(root, claimPath, label, `the claim left behind could not be removed (${code || (err as Error)?.message})`);
  }
}

function reap(holder: ClaimHolder, root: string, label: string): boolean {
  const again = readClaim(holder.path, holder.mode);
  if (again === null) return true;
  if (again instanceof Unreadable || again.claimId !== holder.claimId) return false;
  removeOrRefuse(childPath(holder.path), root, holder.path, label);
  removeOrRefuse(holder.path, root, holder.path, label);
  return true;
}

function tidy(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {}
}

export function inspectClaimSet(root: string, { label = 'ownership' }: { label?: string } = {}): ClaimSetState {
  const state = readClaimSet(root);
  const unresolved = state.unresolved[0];
  if (unresolved) refuse(root, unresolved.path, label, unresolved.reason);
  const reaped: ClaimHolder[] = [];
  for (const orphan of state.orphans) removeOrRefuse(orphan, root, orphan, label);
  for (const holder of state.dead) {
    if (reap(holder, root, label)) reaped.push(holder);
  }
  if (!state.live.some((holder) => holder.mode === 'exclusive')) tidy(exclusiveClaimDir(root));
  if (!state.live.some((holder) => holder.mode === 'shared')) tidy(sharedClaimDir(root));
  return {
    exclusive: state.live.find((holder) => holder.mode === 'exclusive') ?? null,
    shared: state.live.filter((holder) => holder.mode === 'shared'),
    reaped,
  };
}

export type ClaimSetClearance =
  | { status: 'cleared' }
  | { status: 'held'; holder: ClaimHolder | null }
  | { status: 'refused'; reason: string }
  | { status: 'failed'; reason: string };

function tidySet(root: string): void {
  tidy(exclusiveClaimDir(root));
  tidy(sharedClaimDir(root));
  tidy(root);
}

function removeAbandonedStaging(root: string): void {
  const listed = names(root);
  if (listed === 'unreadable') return;
  for (const name of listed) {
    if (name.startsWith(STAGING_PREFIX)) rmSync(join(root, name), { recursive: true, force: true });
  }
}

/**
 * Remove a claim set that holds nothing. Takes the set's own exclusive claim first and removes the set
 * only through the token-verified unlink and empty-directory removals that releasing a claim performs,
 * so a claim published between the survey that reported the set stale and this call is kept, not
 * deleted; a set whose state cannot be established is refused rather than removed.
 */
// @ref LLP 0007#short-transactions-and-claim-set-removal -- a cleanup survey cannot clear a new claim
export function clearFreeClaimSet({ root, label = 'ownership' }: { root: string; label?: string }): ClaimSetClearance {
  let attempt: ClaimAttempt;
  try {
    attempt = tryAcquireClaim({ root, mode: 'exclusive', label });
  } catch (err) {
    if (isClaimRefusal(err) || isClaimUnavailable(err)) return { status: 'refused', reason: err.reason };
    return { status: 'failed', reason: (err as Error)?.message ?? String(err) };
  }
  if (!attempt.acquired) {
    if (attempt.pending) releaseClaim(attempt.pending);
    return { status: 'held', holder: attempt.held ?? attempt.waitingFor?.[0] ?? null };
  }
  try {
    removeAbandonedStaging(root);
  } catch (err) {
    return { status: 'failed', reason: (err as Error)?.message ?? String(err) };
  } finally {
    releaseClaim(attempt.acquired);
  }
  tidySet(root);
  const remaining = names(root);
  if (remaining === 'unreadable') return { status: 'failed', reason: 'its directory could not be read' };
  const after = readClaimSet(root);
  if (after.live.length > 0) return { status: 'held', holder: after.live[0]! };
  if (after.unresolved.length > 0) return { status: 'refused', reason: after.unresolved[0]!.reason };
  if (remaining.length > 0) return { status: 'failed', reason: `it still holds ${remaining.join(', ')}` };
  return { status: 'cleared' };
}

function selfOwner(): ClaimOwner {
  const captured = captureProcessIdentity(process.pid);
  if (!captured.ok) throw new ClaimUnavailableError(captured.reason);
  return { pid: process.pid, processToken: captured.token };
}

interface Contention {
  denied: boolean;
}

function contention(error: unknown): Contention | null {
  if (error instanceof MissingClaimStoreError) return null;
  const { code, syscall } = (error as NodeJS.ErrnoException) ?? {};
  // Windows answers ERROR_ACCESS_DENIED, which libuv reports as EPERM, both for a MoveFileEx onto a
  // directory that already exists and for a name whose removal by another process is in flight, where
  // POSIX answers EEXIST, ENOTEMPTY or ENOENT. Only a refusal to create the staging entry can be a real
  // denial, and the caller reports it as one once it has outlasted every attempt.
  if (code === 'EPERM' && process.platform === 'win32') return { denied: syscall !== 'rename' };
  if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOENT' || code === 'EINVAL') return { denied: false };
  return null;
}

class MissingClaimStoreError extends Error {
  readonly code = 'ENOENT';
}

// Node recursive mkdir can hide EROFS as ENOENT: https://github.com/nodejs/node/issues/47098.
function createClaimDir(path: string): void {
  try {
    mkdirSync(path, { recursive: true });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  const missing: string[] = [];
  for (let level = path; ; level = dirname(level)) {
    let entry;
    try {
      entry = lstatSync(level);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      missing.push(level);
      continue;
    }
    if (entry.isSymbolicLink()) {
      try {
        statSync(level);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          throw new MissingClaimStoreError((error as Error).message, { cause: error });
        }
        throw error;
      }
    }
    break;
  }
  for (const level of missing.toReversed()) {
    try {
      mkdirSync(level);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }
  }
}

function removeStaging(staging: string, { recursive }: { recursive: boolean }): void {
  settledAnswer(staging, () => rmSync(staging, { recursive, force: true }));
}

function publishExclusive(root: string, payload: string, claimId: string, label: string): string | Contention {
  const staging = join(root, `${STAGING_PREFIX}${claimId}`);
  const target = exclusiveClaimDir(root);
  try {
    createClaimDir(staging);
    writeFileSync(join(staging, `${claimId}${CLAIM_SUFFIX}`), payload);
    renameSync(staging, target);
    return join(target, `${claimId}${CLAIM_SUFFIX}`);
  } catch (err) {
    removeStaging(staging, { recursive: true });
    const code = (err as NodeJS.ErrnoException)?.code;
    const why = contention(err);
    if (why) return why;
    if (code === 'ENOTDIR') refuseNonDirectory(root, target, label);
    throw err;
  }
}

function publishShared(root: string, payload: string, claimId: string): string | Contention {
  const staging = join(root, `${STAGING_PREFIX}${claimId}`);
  const target = join(sharedClaimDir(root), `${claimId}${CLAIM_SUFFIX}`);
  try {
    createClaimDir(sharedClaimDir(root));
    writeFileSync(staging, payload);
    renameSync(staging, target);
    return target;
  } catch (err) {
    removeStaging(staging, { recursive: false });
    const why = contention(err);
    if (why) return why;
    throw err;
  }
}

function settleOrRelease(claim: ClaimHandle): ClaimSetState {
  try {
    return inspectClaimSet(claim.root, { label: claim.label });
  } catch (err) {
    releaseClaim(claim);
    throw err;
  }
}

/**
 * On Windows, removal in progress can answer EPERM or ENOENT while a releaser removes the store.
 * A spinning contender can outpace 64 attempts; yielding lets that removal finish. A real denial
 * still spends at most PUBLISH_ATTEMPTS of these before it is reported.
 */
function yieldToRemoval(): void {
  sleepSync(WIN32_SETTLE_STEP_MS);
}

export function tryAcquireClaim({
  root,
  mode,
  details = {},
  label = 'ownership',
  owner = selfOwner(),
}: ClaimOptions): ClaimAttempt {
  const reaped: ClaimHolder[] = [];
  let denied = true;
  const retry = (why: Contention): void => {
    denied &&= why.denied;
    if (process.platform === 'win32') yieldToRemoval();
  };

  for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
    try {
      createClaimDir(root);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST' || code === 'ENOTDIR') {
        refuseNonDirectory(root, root, label);
      }
      const why = contention(err);
      if (!why) throw err;
      retry(why);
      continue;
    }
    const state = inspectClaimSet(root, { label });
    reaped.push(...state.reaped);
    if (state.exclusive) return { held: state.exclusive, reaped };

    const claimId = randomUUID();
    const startedAt = new Date().toISOString();
    const payload = JSON.stringify({ claimId, mode, owner, startedAt, details });
    const handle = (path: string): ClaimHandle => ({
      root,
      path,
      claimId,
      mode,
      owner,
      startedAt,
      details,
      label,
    });

    if (mode === 'shared') {
      const published = publishShared(root, payload, claimId);
      if (typeof published !== 'string') {
        retry(published);
        continue;
      }
      const claim = handle(published);
      const settled = settleOrRelease(claim);
      reaped.push(...settled.reaped);
      if (!settled.exclusive) return { acquired: claim, reaped };
      releaseClaim(claim);
      return { held: settled.exclusive, reaped };
    }

    const path = publishExclusive(root, payload, claimId, label);
    if (typeof path !== 'string') {
      retry(path);
      continue;
    }
    const claim = handle(path);
    const settled = settleOrRelease(claim);
    reaped.push(...settled.reaped);
    if (settled.shared.length === 0) return { acquired: claim, reaped };
    return { waitingFor: settled.shared, pending: claim, reaped };
  }

  const contender = inspectClaimSet(root, { label });
  reaped.push(...contender.reaped);
  const holder = contender.exclusive ?? (mode === 'exclusive' ? contender.shared[0] : undefined);
  if (holder) return { held: holder, reaped };
  if (denied) {
    throw new ClaimUnavailableError(`access was denied on every one of ${PUBLISH_ATTEMPTS} attempts to publish it`, {
      claimPath: root,
    });
  }
  refuse(
    root,
    root,
    label,
    `another process took and gave up the claim on every one of ${PUBLISH_ATTEMPTS} attempts to take it`,
  );
}

export function settleClaim(pending: ClaimHandle): ClaimAttempt {
  const state = inspectClaimSet(pending.root, { label: pending.label });
  if (state.shared.length === 0) return { acquired: pending, reaped: state.reaped };
  return { waitingFor: state.shared, pending, reaped: state.reaped };
}

export function releaseClaim(handle: ClaimHandle | null | undefined): boolean {
  if (!handle) return false;
  const current = readClaim(handle.path, handle.mode);
  if (current === null) return true;
  if (current instanceof Unreadable || current.claimId !== handle.claimId) return false;
  try {
    rmSync(childPath(handle.path), { force: true });
    rmSync(handle.path, { force: true });
  } catch {
    return false;
  }
  tidy(handle.mode === 'exclusive' ? exclusiveClaimDir(handle.root) : sharedClaimDir(handle.root));
  tidy(handle.root);
  return true;
}

/**
 * Declare that this claim is about to spawn the process that does the real work, before the spawn.
 * A claim marked this way and left without a child record reads as unresolvable rather than as free
 * until the machine reboots, so a parent killed between the spawn and the record cannot release a claim
 * its child still needs.
 */
export function markClaimChildPending(handle: ClaimHandle): void {
  writeChild(handle, { record: null });
}

/**
 * Record the spawned process that holds this claim. Spawn it with `detached: true` so it leads its own
 * process group: the claim then reads as held while any member of that group is alive, which is what
 * keeps a package manager's postinstall child covered after the manager itself exits.
 */
export function setClaimChild(handle: ClaimHandle, record: ProcessRecord): void {
  const child = asOwner(record);
  if (!child) throw new ClaimUnavailableError('the child process identity was not a pid and token pair');
  writeChild(handle, { record: child });
}

/**
 * Record every process a pending fence on this claim started, each spawned with `detached: true` as for `setClaimChild`.
 * The claim keeps its pending marker, so a reader that does not know the list still reads it as unresolvable; one that
 * does reads it as held while any listed child or its process group is alive. List only when every child the fence
 * started is in `records`; otherwise use `markClaimChildPending`.
 */
export function setClaimChildren(handle: ClaimHandle, records: readonly ProcessRecord[]): void {
  const children = records.map(asOwner);
  if (children.length === 0 || !children.every((child): child is ClaimOwner => child !== null))
    throw new ClaimUnavailableError('a child process identity was not a pid and token pair');
  writeChild(handle, { record: null, children });
}

export function clearClaimChild(handle: ClaimHandle): void {
  rmSync(childPath(handle.path), { force: true });
}

function writeChild(handle: ClaimHandle, body: { record: ClaimOwner | null; children?: ClaimOwner[] }): void {
  const staging = join(handle.root, `${STAGING_PREFIX}child-${handle.claimId}`);
  try {
    writeFileSync(staging, JSON.stringify(body));
    renameSync(staging, childPath(handle.path));
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
}

/**
 * Replaces the details of a claim this process holds, in place: the claim keeps its id, owner and start, so no reader
 * ever sees the set without it. Returns the handle with the new details, or null when the claim is no longer this one.
 */
export function updateClaimDetails(handle: ClaimHandle, details: ClaimDetails): ClaimHandle | null {
  const current = readClaim(handle.path, handle.mode);
  if (current === null || current instanceof Unreadable || current.claimId !== handle.claimId) return null;
  const staging = join(handle.root, `${STAGING_PREFIX}details-${handle.claimId}`);
  const payload = { claimId: handle.claimId, mode: handle.mode, owner: handle.owner, startedAt: handle.startedAt };
  try {
    writeFileSync(staging, JSON.stringify({ ...payload, details }));
    renameSync(staging, handle.path);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
  return { ...handle, details };
}
