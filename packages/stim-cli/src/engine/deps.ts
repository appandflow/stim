import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { clearTimeout as clearDrainTimeout, setTimeout as setDrainTimeout } from 'node:timers';
import { isDeepStrictEqual } from 'node:util';
import { phaseLine } from '../command-output.ts';
import { ClaimUnavailableError } from '@stim-cli/core/ownership-claim';
import { getExecutor, spawnManagedCapture } from '../exec.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import { createLineReader, stripAnsi, waitForChild } from '../process-output.ts';
import { spawnDeclared } from './spawn-claims.ts';
import { bundlerPin } from './bundler.ts';
import { nativeRunWaitNotice, runCancellationSignal } from './native-run.ts';
import { withWorkspaceProcessLock, workspaceProcessLockPath } from './workspace-process-lock.ts';
import { HEARTBEAT_INTERVAL_MS, startBuildHeartbeat } from './xcode.ts';
import { ambientContext, ambientEnv, type StimContext } from '@stim-cli/core';
import type { Input } from '../fingerprint/key.ts';
import { killOnAbort } from '../workspace/git-read.ts';
import { readWorkspaceState, updateWorkspaceStateAsync } from '../workspace/workspace-state.ts';

type SpawnFn = (cmd: string, args: string[], opts: Record<string, unknown>) => ChildProcess;

export const DEPS_ERROR = 'STIM_DEPS_FAILED';

const LAST_LINES = 20;

const BUILD_MARKER = '.last_build_configuration';

const TRANSCRIPT_LINES = 2000;
const OUTPUT_DRAIN_MS = 250;

const MAX_POD_DIAGNOSTIC_LINES = 15;

const POD_MARKER = /^\[!\]/;
const POD_CRASH_BANNER = /^\[!\] Oh no, an error occurred\./;
const POD_ERROR_SECTION = /^### Error\s*$/;
const POD_SECTION_END = /^(?:###\s|\u2015\u2015\u2015)/;
const POD_CONTINUATION = /^\s+\S/;

const RUBY_HEAD = /^(?:<internal:)?\S.*\.rb>?:\d+:in\s+(?:`[^']*'|'[^']*'):\s*\S/;
const RUBY_FRAME = /^\s*from\s+\S/;

const RUBY_CONTEXT_BEFORE = 4;

const BUNDLER_FROZEN = /frozen mode|lockfile can't be updated|in deployment mode after changing/i;
const BUNDLER_NO_COCOAPODS = /cocoapods is not currently included in the bundle|command not found: pod\b/i;
const RUBY_NATIVE_EXT_MISMATCH = /linked to incompatible .*libruby.*?(?:-\s+\S*\/([^/\s]+)\.bundle)?\s*\(LoadError\)/i;

export interface PodDiagnostics {
  source: 'cocoapods' | 'ruby';
  lines: string[];
}

export function extractPodDiagnostics(transcript: string): PodDiagnostics | null {
  if (typeof transcript !== 'string' || transcript === '') return null;
  const lines = transcript.split('\n').map((line) => line.replace(/\r$/, ''));
  return (
    extractPodBangBlocks(lines, { skipBanner: true }) ||
    extractPodErrorSection(lines) ||
    extractRubyHead(lines) ||
    extractPodBangBlocks(lines, { skipBanner: false })
  );
}

const POD_CONFLICT = /could not find compatible versions for pods? ((?:"[^"]+"(?:,\s*)?)+)/g;

/**
 * The pods CocoaPods names when `Podfile.lock` pins a version a pod in the Podfile no longer allows, which
 * `pod update <name>` resolves. A subspec such as `Firebase/Core` is named by its pod.
 */
export function podConflictNames(transcript: string): string[] {
  const names = new Set<string>();
  for (const match of transcript.matchAll(POD_CONFLICT)) {
    for (const quoted of (match[1] ?? '').matchAll(/"([^"]+)"/g)) names.add((quoted[1] ?? '').split('/')[0] ?? '');
  }
  return [...names].filter((name) => /^[A-Za-z0-9_]/.test(name));
}

function extractPodBangBlocks(lines: string[], { skipBanner }: { skipBanner: boolean }): PodDiagnostics | null {
  const blocks: string[][] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || !POD_MARKER.test(line)) continue;
    if (skipBanner && POD_CRASH_BANNER.test(line)) continue;
    const block = [line];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const next = lines[j];
      if (next === undefined || !POD_CONTINUATION.test(next)) break;
      block.push(next);
    }
    blocks.push(block);
    i = j - 1;
  }
  if (blocks.length === 0) return null;

  const out: string[] = [];
  let dropped = 0;
  for (const block of blocks) {
    const room = MAX_POD_DIAGNOSTIC_LINES - out.length;
    if (room <= 0) {
      dropped += block.length;
      continue;
    }
    out.push(...block.slice(0, room));
    dropped += Math.max(0, block.length - room);
  }
  if (dropped > 0) out.push(`(+${dropped} more [!] lines in the build log)`);
  return { source: 'cocoapods', lines: out };
}

function extractPodErrorSection(lines: string[]): PodDiagnostics | null {
  const heading = lines.findIndex((line) => POD_ERROR_SECTION.test(line));
  if (heading < 0) return null;
  const body: string[] = [];
  for (let i = heading + 1; i < lines.length && body.length < MAX_POD_DIAGNOSTIC_LINES; i += 1) {
    const line = lines[i];
    if (line === undefined) break;
    if (POD_SECTION_END.test(line) || POD_MARKER.test(line)) break;
    const trimmed = line.trim();
    if (trimmed === '```') {
      if (body.length > 0) break;
      continue;
    }
    if (trimmed === '') continue;
    body.push(line);
  }
  return body.length > 0 ? { source: 'cocoapods', lines: body } : null;
}

function extractRubyHead(lines: string[]): PodDiagnostics | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || !RUBY_HEAD.test(line) || RUBY_FRAME.test(line)) continue;
    let start = i;
    while (start > 0 && i - start < RUBY_CONTEXT_BEFORE) {
      const prev = lines[start - 1];
      if (prev === undefined || prev.trim() === '' || RUBY_FRAME.test(prev) || POD_MARKER.test(prev)) break;
      start -= 1;
    }
    let end = i + 1;
    while (end < lines.length) {
      const next = lines[end];
      if (next === undefined || next.trim() === '' || RUBY_FRAME.test(next)) break;
      end += 1;
    }
    const out = lines.slice(start, end).filter((entry) => entry.trim() !== '');
    return { source: 'ruby', lines: out.slice(0, MAX_POD_DIAGNOSTIC_LINES) };
  }
  return null;
}

const PODFILE_CHECKSUM = /^PODFILE CHECKSUM: ([0-9a-f]{40})[ \t]*$/m;

/**
 * `podfileChecksum` is the sha1 of the Podfile that `readPodState` read. Without it the Podfile is not compared with
 * the `PODFILE CHECKSUM` that `pod install` wrote into Podfile.lock.
 */
export function podsAreStale(
  lockText: unknown,
  manifestText: unknown,
  dir = 'ios/',
  podfileChecksum?: string | null,
): { noPods?: boolean; stale: boolean; reason?: string } {
  const lock = normalize(lockText);
  const manifest = normalize(manifestText);
  if (lock === null && manifest === null) return { noPods: true, stale: false };
  if (lock === null) {
    return { stale: true, reason: `${dir}Podfile.lock is missing but ${dir}Pods exists` };
  }
  if (manifest === null) {
    return { stale: true, reason: `${dir}Pods/Manifest.lock is missing (pods have never been installed here)` };
  }
  if (lock !== manifest) {
    return { stale: true, reason: `${dir}Podfile.lock and ${dir}Pods/Manifest.lock differ` };
  }
  const recorded = PODFILE_CHECKSUM.exec(lock)?.[1];
  if (recorded && podfileChecksum && podfileChecksum !== recorded) {
    return { stale: true, reason: `${dir}Podfile changed since pod install wrote ${dir}Podfile.lock` };
  }
  return { stale: false };
}

function readPodfileChecksum(file: string): string | null {
  try {
    return createHash('sha1').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

const PODS_RECORD = 'pods';

function autolinkingRows(inputs: readonly Input[]): Record<string, string> | null {
  const rows = inputs.filter((input) => input.kind === 'autolinking');
  return rows.length ? Object.fromEntries(rows.map((row) => [row.name, row.hash])) : null;
}

function recordedPods(state: Record<string, unknown> | null): Record<string, unknown> {
  const recorded = state?.[PODS_RECORD];
  return typeof recorded === 'object' && recorded !== null ? Object.fromEntries(Object.entries(recorded)) : {};
}

/**
 * Whether the fingerprint's autolinking rows differ from the ones recorded for the Pods in `dir` (`readPodState`'s
 * `dir`), or none are recorded. False for a fingerprint with no autolinking rows.
 */
export function podsAutolinkingChanged(root: string, dir: string, inputs: readonly Input[]): boolean {
  const rows = autolinkingRows(inputs);
  return rows !== null && !isDeepStrictEqual(recordedPods(readWorkspaceState(root))[dir], rows);
}

/**
 * Records the fingerprint's autolinking rows as the ones the Pods in `dir` were installed with. `adopt` writes only
 * when nothing is recorded for `dir` yet.
 */
export async function recordPodsAutolinking(
  root: string,
  dir: string,
  inputs: readonly Input[],
  { adopt = false }: { adopt?: boolean } = {},
): Promise<void> {
  const rows = autolinkingRows(inputs);
  if (!rows || (adopt && recordedPods(readWorkspaceState(root))[dir] !== undefined)) return;
  await updateWorkspaceStateAsync(root, (state) => {
    const recorded = recordedPods(state);
    return adopt && recorded[dir] !== undefined ? state : { ...state, [PODS_RECORD]: { ...recorded, [dir]: rows } };
  });
}

function normalize(text: unknown) {
  if (typeof text !== 'string') return null;
  return text.replace(/\r\n/g, '\n').trimEnd();
}

export function readPodState(
  root: string,
  directory: string = join(root, 'ios'),
): {
  hasPodfile: boolean;
  lockText: string | null;
  manifestText: string | null;
  podfileChecksum: string | null;
  dir: string;
} {
  const rel = relative(root, directory);
  return {
    hasPodfile: existsSync(join(directory, 'Podfile')),
    podfileChecksum: readPodfileChecksum(join(directory, 'Podfile')),
    lockText: readOrNull(join(directory, 'Podfile.lock')),
    manifestText: readOrNull(join(directory, 'Pods', 'Manifest.lock')),
    dir: rel ? `${rel}/` : '',
  };
}

function readOrNull(file: string) {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

export interface LoginRubyEnv {
  PATH?: string;
  GEM_HOME?: string;
  GEM_PATH?: string;
}

const LOGIN_ENV_BEGIN = '@@ruby-env-begin@@';
const LOGIN_ENV_END = '@@ruby-env-end@@';
const LOGIN_ENV_SCRIPT =
  `printf '\\n${LOGIN_ENV_BEGIN}\\nPATH=%s\\nGEM_HOME=%s\\nGEM_PATH=%s\\n${LOGIN_ENV_END}\\n' ` +
  '"$PATH" "$GEM_HOME" "$GEM_PATH" > "$1"';

export function parseLoginRubyEnv(output: string): LoginRubyEnv | null {
  const lines = output.split('\n').map((line) => line.replace(/\r$/, ''));
  const begin = lines.lastIndexOf(LOGIN_ENV_BEGIN);
  const end = lines.indexOf(LOGIN_ENV_END, begin + 1);
  if (begin < 0 || end < 0) return null;
  const out: LoginRubyEnv = {};
  for (const line of lines.slice(begin + 1, end)) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (value && (key === 'PATH' || key === 'GEM_HOME' || key === 'GEM_PATH')) out[key] = value;
  }
  return out;
}

const loginRubyEnvByEnvironment = new WeakMap<NodeJS.ProcessEnv, Map<string, LoginRubyEnv | null>>();

const LOGIN_ENV_OPTIONS = { timeoutMs: 10_000, killSignal: 'SIGKILL', detachedSilent: true } as const;

async function readLoginRubyEnvAsync(
  shell: string | undefined = ambientEnv().SHELL,
  platform: NodeJS.Platform = process.platform,
): Promise<LoginRubyEnv | null> {
  const context = ambientContext();
  context?.signal.throwIfAborted();
  if (platform !== 'darwin' || !shell || !isAbsolute(shell)) return null;
  const environment = ambientEnv();
  let cache = loginRubyEnvByEnvironment.get(environment);
  if (!cache) {
    cache = new Map();
    loginRubyEnvByEnvironment.set(environment, cache);
  }
  if (cache.has(shell)) return cache.get(shell) ?? null;
  let dir: string | null = null;
  let parsed: LoginRubyEnv | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), 'stim-ruby-env-'));
    const file = join(dir, 'env');
    await getExecutor().runFileAsync(shell, ['-lic', LOGIN_ENV_SCRIPT, 'stim', file], {
      ...LOGIN_ENV_OPTIONS,
      declareFor: context,
      onSpawn: killOnAbort(context?.signal),
    });
    parsed = parseLoginRubyEnv(readFileSync(file, 'utf-8'));
  } catch {
    parsed = null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  context?.signal.throwIfAborted();
  cache.set(shell, parsed);
  return parsed;
}

function rubyPathEntries(
  login: LoginRubyEnv,
  callerPath: string | undefined,
  exists: (p: string) => boolean,
): string[] {
  const have = new Set((callerPath ?? '').split(delimiter));
  const gemDirs = [login.GEM_HOME, ...(login.GEM_PATH ?? '').split(delimiter)].filter((dir): dir is string => !!dir);
  return (login.PATH ?? '').split(delimiter).filter((entry) => {
    if (!entry || have.has(entry)) return false;
    if (gemDirs.some((gem) => entry === gem || entry.startsWith(gem + sep))) return true;
    return exists(join(entry, 'ruby')) || exists(join(entry, 'pod'));
  });
}

function prependPath(entries: string[], existing: string | undefined): string {
  const seen = new Set<string>();
  return [...entries, ...(existing ?? '').split(delimiter)]
    .filter((entry) => entry && !seen.has(entry) && seen.add(entry))
    .join(delimiter);
}

function utf8Locale(value: string | undefined): string | undefined {
  return value && /utf-?8/i.test(value) ? value : undefined;
}

export function podEnvForRuby(
  version: string | null,
  {
    env = ambientEnv(),
    home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir(),
    exists = existsSync,
    read = readOrNull,
    loginEnv = () => null,
  }: {
    env?: NodeJS.ProcessEnv;
    home?: string;
    exists?: (p: string) => boolean;
    read?: (p: string) => string | null;
    loginEnv?: () => LoginRubyEnv | null;
  } = {},
): NodeJS.ProcessEnv {
  const out: LoginRubyEnv & NodeJS.ProcessEnv = {
    ...env,
    FORCE_COLOR: '0',
    CLICOLOR: '0',
    LANG: utf8Locale(env.LANG) ?? 'en_US.UTF-8',
    LC_ALL: utf8Locale(env.LC_ALL) ?? utf8Locale(env.LANG) ?? 'en_US.UTF-8',
  };
  const candidates: Array<{ bin: string; rvm?: string }> = version
    ? [
        { bin: join(home, '.rbenv', 'versions', version, 'bin') },
        { bin: join(home, '.rvm', 'rubies', `ruby-${version}`, 'bin'), rvm: `ruby-${version}` },
        { bin: join(home, '.asdf', 'installs', 'ruby', version, 'bin') },
        { bin: join(home, '.local', 'share', 'mise', 'installs', 'ruby', version, 'bin') },
      ]
    : [];
  for (const c of candidates) {
    if (!exists(c.bin)) continue;
    if (c.rvm) {
      const rvm = rvmRuby(join(home, '.rvm'), c.rvm, exists);
      out.PATH = prependPath(rvm.bins, out.PATH);
      if (exists(rvm.gems.home)) {
        out.GEM_HOME = rvm.gems.home;
        out.GEM_PATH = rvm.gems.path;
      }
      return out;
    }
    out.PATH = `${c.bin}${delimiter}${out.PATH ?? ''}`;
    return out;
  }
  if (env.GEM_HOME) return out;
  const fallback = defaultRuby(home, exists, read);
  if (fallback) {
    out.PATH = prependPath(fallback.bins, out.PATH);
    if (fallback.gems) {
      out.GEM_HOME = fallback.gems.home;
      out.GEM_PATH = fallback.gems.path;
    }
    return out;
  }
  const login = loginEnv();
  if (!login) return out;
  const rubyPath = rubyPathEntries(login, out.PATH, exists);
  if (rubyPath.length) out.PATH = prependPath(rubyPath, out.PATH);
  if (login.GEM_HOME) out.GEM_HOME = login.GEM_HOME;
  if (login.GEM_PATH) out.GEM_PATH = login.GEM_PATH;
  return out;
}

/** What `rvm use <name>` sets: the gemset and its `@global` gemset on `GEM_PATH` and their `bin` directories on `PATH`. */
function rvmRuby(
  rvm: string,
  name: string,
  exists: (p: string) => boolean,
): { bins: string[]; gems: { home: string; path: string } } {
  const gems = join(rvm, 'gems', name);
  const global = `${gems}@global`;
  return {
    bins: [join(gems, 'bin'), join(global, 'bin'), join(rvm, 'rubies', name, 'bin')].filter(exists),
    gems: { home: gems, path: [gems, global].join(delimiter) },
  };
}

/**
 * The Ruby a new login shell makes the default, read from the version manager's files: rvm's `default` alias in
 * `~/.rvm/config/alias`, or rbenv's global `~/.rbenv/version`.
 */
function defaultRuby(
  home: string,
  exists: (p: string) => boolean,
  read: (p: string) => string | null,
): { bins: string[]; gems?: { home: string; path: string } } | null {
  const rvm = join(home, '.rvm');
  const alias = /^default=(\S+)$/m.exec(read(join(rvm, 'config', 'alias')) ?? '')?.[1];
  if (alias && exists(join(rvm, 'rubies', alias, 'bin'))) return rvmRuby(rvm, alias, exists);
  const rbenv = read(join(home, '.rbenv', 'version'))?.trim();
  if (rbenv && exists(join(home, '.rbenv', 'versions', rbenv, 'bin'))) {
    return { bins: [join(home, '.rbenv', 'versions', rbenv, 'bin')] };
  }
  return null;
}

export async function podEnvForRubyAsync(version: string | null): Promise<NodeJS.ProcessEnv> {
  let loginNeeded = false;
  const withoutLogin = podEnvForRuby(version, {
    loginEnv: () => {
      loginNeeded = true;
      return null;
    },
  });
  if (!loginNeeded) return withoutLogin;
  const login = await readLoginRubyEnvAsync();
  return podEnvForRuby(version, { loginEnv: () => login });
}

export function readRubyVersion(
  root: string,
  { read = readFileSync }: { read?: typeof readFileSync } = {},
): string | null {
  try {
    const first = String(read(join(root, '.ruby-version'), 'utf-8'))
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    if (!first) return null;
    return first.replace(/^ruby-/, '');
  } catch {
    return null;
  }
}

export type PodInstallResult = {
  ok?: boolean;
  failed?: boolean;
  code?: string;
  reason?: string;
  remedy?: string;
  command?: string;
  conflictPods?: string[];
  notes?: string[];
  diagnosticSource?: string;
  diagnosticLines?: string[];
  lastLines?: string[];
  durationMs?: number;
};

// Bundler writes Gemfile.lock whenever it resolves: `bundle check`, `bundle install`,
// and even `bundle exec` rewrite the lockfile when it does not match the Gemfile.
// `--dry-run` and BUNDLE_FROZEN make bundler report instead of write, so the tracked
// lockfile is never edited. Gems still land wherever the project's own bundler config
// points BUNDLE_PATH (the React Native template ships `.bundle/config` with
// vendor/bundle), which is the project's dependency state, not Stim's (#137).
async function bundlerEnv(root: string, gemfile: string): Promise<NodeJS.ProcessEnv> {
  return { ...(await podEnvForRubyAsync(readRubyVersion(root))), BUNDLE_GEMFILE: gemfile, BUNDLE_FROZEN: 'true' };
}

const BUNDLE_PATH_SETTING = /^BUNDLE_PATH:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m;

function bundlePathInsideProject(root: string, env: NodeJS.ProcessEnv): { path: string; where: string } | null {
  const fromEnv = env.BUNDLE_PATH;
  const configured = fromEnv || BUNDLE_PATH_SETTING.exec(readOrNull(join(root, '.bundle', 'config')) ?? '')?.[1];
  // Bundler expands a leading ~ to $HOME, which resolve() would instead read as a
  // directory named "~" under the project.
  if (!configured || configured.startsWith('~')) return null;
  const resolved = resolve(root, configured);
  if (resolved !== root && !resolved.startsWith(root + sep)) return null;
  return {
    path: relative(root, resolved) || '.',
    where: fromEnv
      ? 'where the BUNDLE_PATH environment variable points'
      : 'where its own .bundle/config points BUNDLE_PATH',
  };
}

export type RunContext = {
  logWriter: NdjsonWriter | null | undefined;
  spawn: SpawnFn;
  now: () => number;
  heartbeatMs: number;
  onHeartbeat: (line: string) => void;
};

export type CapturedRun = {
  transcript: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
  error: unknown;
  durationMs: number;
};

export async function runCaptured(
  ctx: RunContext & {
    cmd: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    event: string;
    label?: string | null;
    estimateMs?: number | null;
    managedContext?: StimContext;
  },
): Promise<CapturedRun> {
  const startedAt = ctx.now();
  const transcript: string[] = [];
  const push = (line: unknown) => {
    const msg = stripAnsi(String(line)).trimEnd();
    if (!msg.trim()) return;
    transcript.push(msg);
    if (transcript.length > TRANSCRIPT_LINES) transcript.splice(TRANSCRIPT_LINES / 2, 1);
    ctx.logWriter?.write?.({ src: 'build', level: 'debug', msg, raw: true, event: ctx.event });
  };

  let child: ChildProcess;
  let finish: (() => Promise<void>) | undefined;
  let managedResult: ReturnType<typeof waitForChild> | undefined;
  const stdio: SpawnOptions['stdio'] = ['ignore', 'pipe', 'pipe'];
  const options = { cwd: ctx.cwd, stdio, env: ctx.env };
  try {
    if (ctx.managedContext) {
      ({
        child,
        finish,
        result: managedResult,
      } = await spawnManagedCapture(ctx.managedContext, ctx.cmd, ctx.args, options));
    } else {
      child = spawnDeclared(ambientContext(), () => ctx.spawn(ctx.cmd, ctx.args, options));
    }
  } catch (error) {
    if (ctx.managedContext && error instanceof Error && 'reportCleanup' in error) throw error;
    return { transcript, code: null, signal: null, error, durationMs: ctx.now() - startedAt };
  }

  const reader = { out: createLineReader(push), err: createLineReader(push) };
  child.stdout?.setEncoding?.('utf-8');
  child.stderr?.setEncoding?.('utf-8');
  const readOut = (chunk: unknown) => reader.out.push(chunk);
  const readErr = (chunk: unknown) => reader.err.push(chunk);
  child.stdout?.on('data', readOut);
  child.stderr?.on('data', readErr);

  const stopHeartbeat = ctx.label
    ? startBuildHeartbeat({
        intervalMs: ctx.heartbeatMs,
        elapsed: () => ctx.now() - startedAt,
        emit: ctx.onHeartbeat,
        label: ctx.label,
        estimateMs: ctx.estimateMs ?? null,
      })
    : () => {};

  let result: Awaited<ReturnType<typeof waitForChild>>;
  let drainTimeout: NodeJS.Timeout | undefined;
  let closeOutput: (() => void) | undefined;
  const outputClosed = new Promise<void>((done) => {
    closeOutput = done;
    child.once('close', done);
  });
  try {
    result = await (managedResult ?? waitForChild(child));
    if (!result.error && [child.stdout, child.stderr].some((stream) => stream?.readableEnded === false)) {
      // Node reports exit before stdio closes, and a descendant can keep the inherited pipes open.
      await Promise.race([
        outputClosed,
        new Promise<void>((done) => {
          drainTimeout = setDrainTimeout(done, OUTPUT_DRAIN_MS);
        }),
      ]);
    }
  } finally {
    clearDrainTimeout(drainTimeout);
    if (closeOutput) child.off('close', closeOutput);
    child.stdout?.off('data', readOut);
    child.stderr?.off('data', readErr);
    stopHeartbeat();
    await finish?.();
  }
  reader.out.flush();
  reader.err.flush();
  return {
    transcript,
    code: result.code ?? null,
    signal: result.signal ?? null,
    error: result.error ?? null,
    durationMs: ctx.now() - startedAt,
  };
}

type GemsResult = { bundler: boolean; note?: string; failure?: PodInstallResult };

async function ensureBundledGems(
  root: string,
  pin: { gemfile: string; lockfile: string },
  ctx: RunContext,
): Promise<GemsResult> {
  const env = await bundlerEnv(root, pin.gemfile);
  const cwd = dirname(pin.gemfile);

  const check = await runCaptured({
    ...ctx,
    cmd: 'bundle',
    args: ['check', '--dry-run'],
    cwd,
    env,
    event: 'bundle_check',
    label: 'gems',
  });
  if (check.error) return bundlerSpawnFailure('bundle check', check, pin);
  if (check.code === 0) return { bundler: true };

  const install = await runCaptured({
    ...ctx,
    cmd: 'bundle',
    args: ['install'],
    cwd,
    env,
    event: 'bundle_install',
    label: 'gems',
  });
  if (install.error) return bundlerSpawnFailure('bundle install', install, pin);
  const inProject = bundlePathInsideProject(cwd, env);
  const note = inProject
    ? `\`bundle install\` put this project's gems in ${inProject.path}${sep}, ${inProject.where}; ` +
      'Gemfile.lock itself is never written.'
    : undefined;
  if (install.code === 0) return { bundler: true, note };

  const how = install.signal ? `signal ${install.signal}` : `exit code ${install.code}`;
  const transcript = install.transcript.join('\n');
  const extracted = extractPodDiagnostics(transcript);
  return {
    bundler: false,
    failure: {
      failed: true,
      code: DEPS_ERROR,
      reason: `\`bundle install\` failed (${how}).`,
      remedy: frozenRemedy(pin, transcript) || gemInstallRemedy(root, pin),
      diagnosticSource: extracted ? extracted.source : 'tail',
      diagnosticLines: extracted ? extracted.lines : [],
      lastLines: install.transcript.slice(-LAST_LINES),
      durationMs: install.durationMs,
    },
  };
}

function bundlerSpawnFailure(
  command: string,
  run: CapturedRun,
  pin: { gemfile: string; lockfile: string },
): GemsResult {
  if (isMissingBinary(run.error)) return { bundler: false, note: missingBundlerNote(pin) };
  return {
    bundler: false,
    failure: {
      failed: true,
      code: DEPS_ERROR,
      reason: `Could not run \`${command}\`: ${(run.error as Error)?.message || run.error}`,
      remedy: `Bundler is how this project pins its CocoaPods (${pin.lockfile}). Check that \`bundle\` runs in ${dirname(pin.gemfile)}, then run again.`,
      lastLines: run.transcript.slice(-LAST_LINES),
      durationMs: run.durationMs,
    },
  };
}

function missingBundlerNote(pin: { gemfile: string; lockfile: string }): string {
  return (
    `${pin.lockfile} pins this project's CocoaPods, but \`bundle\` is not on PATH, ` +
    'so pods run as plain `pod install` with whatever CocoaPods PATH resolves to (`gem install bundler` to use the pin).'
  );
}

function frozenRemedy(pin: { gemfile: string; lockfile: string }, transcript: string): string | undefined {
  if (!BUNDLER_FROZEN.test(transcript)) return undefined;
  return (
    `Stim runs bundler with BUNDLE_FROZEN so it can never write into your checkout, and ${pin.gemfile} no longer ` +
    `matches ${pin.lockfile}. Run \`cd ${dirname(pin.gemfile)} && bundle install\` yourself, keep the updated Gemfile.lock, then run again.`
  );
}

function gemInstallRemedy(root: string, pin: { gemfile: string; lockfile: string }): string {
  const version = readRubyVersion(root);
  const ruby = version
    ? `This repo pins ruby ${version} (.ruby-version), so put that ruby on PATH (rbenv/rvm/asdf/mise) first. `
    : '';
  return (
    `${ruby}Bundler could not install the gems ${pin.lockfile} pins, so \`bundle exec pod install\` cannot run. ` +
    `Run \`cd ${dirname(pin.gemfile)} && bundle install\` and fix what it reports, then run again.`
  );
}

interface BuildMarker {
  dir: string;
  ino: number;
  content: Buffer;
}

// CocoaPods cleans every pod directory when it installs any pod, and its preserve_paths glob skips
// dotfiles. That removes the .last_build_configuration marker react-native's replace-*-version.js
// scripts read, which treat a missing marker as a Debug binary even when the Release one is still there.
function readBuildMarkers(podsDir: string): BuildMarker[] {
  let names: string[];
  try {
    names = readdirSync(podsDir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const dir = join(podsDir, name);
    try {
      return [{ dir, ino: statSync(dir).ino, content: readFileSync(join(dir, BUILD_MARKER)) }];
    } catch {
      return [];
    }
  });
}

function restoreBuildMarkers(markers: BuildMarker[]): string[] {
  const restored: string[] = [];
  for (const { dir, ino, content } of markers) {
    const file = join(dir, BUILD_MARKER);
    try {
      if (existsSync(file) || statSync(dir).ino !== ino) continue;
      writeFileSync(file, content);
      restored.push(basename(dir));
    } catch {}
  }
  return restored;
}

export async function runPodInstall(
  root: string,
  logWriter: NdjsonWriter | null | undefined,
  {
    spawnFn = null,
    now = Date.now,
    heartbeatMs = HEARTBEAT_INTERVAL_MS,
    estimateMs = null,
    onHeartbeat = (line: string) => console.error(line),
    directory = join(root, 'ios'),
    podArgs = ['install'],
  }: {
    spawnFn?: SpawnFn | null;
    now?: () => number;
    heartbeatMs?: number;
    estimateMs?: number | null;
    onHeartbeat?: (line: string) => void;
    directory?: string;
    podArgs?: readonly string[];
  } = {},
): Promise<PodInstallResult> {
  const iosDir = directory;
  if (!existsSync(iosDir)) {
    return {
      failed: true,
      code: DEPS_ERROR,
      reason: `No ${relative(root, iosDir) || '.'}/ directory in ${root}, so there is nothing to pod install.`,
      remedy: 'Run `stim ios` on a project with native iOS sources, or let prebuild generate them.',
      lastLines: [] as string[],
    };
  }

  const ctx: RunContext = {
    logWriter,
    spawn: spawnFn || ((cmd, args, opts) => getExecutor().spawn(cmd, args, opts)),
    now,
    heartbeatMs,
    onHeartbeat,
  };

  const notes: string[] = [];
  const pin = bundlerPin(root, iosDir);
  let bundler = false;
  if (pin) {
    const gems = await ensureBundledGems(root, pin, ctx);
    if (gems.failure) return { ...gems.failure, notes };
    if (gems.note) notes.push(gems.note);
    bundler = gems.bundler;
  }

  const args = [...(bundler ? ['bundle', 'exec', 'pod'] : ['pod']), ...podArgs];
  const command = args.join(' ');
  const env = bundler && pin ? await bundlerEnv(root, pin.gemfile) : await podEnvForRubyAsync(readRubyVersion(root));
  const markers = readBuildMarkers(join(iosDir, 'Pods'));
  const context = ambientContext();
  const lockHome = (process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  const lockRoot = join(lockHome, '.stim', 'machine');
  const lockPath = workspaceProcessLockPath(lockRoot, 'cocoapods', true);
  const notice = nativeRunWaitNotice({
    now,
    write: (line) => onHeartbeat(phaseLine('pods', line)),
    describe: (holder) => `pid ${holder.owner.pid} to release the CocoaPods cache`,
  });
  // https://github.com/CocoaPods/CocoaPods/pull/12932
  let locked = false;
  const run = await withWorkspaceProcessLock(
    lockRoot,
    'cocoapods',
    () => {
      locked = true;
      return runCaptured({
        ...ctx,
        cmd: args[0] as string,
        args: args.slice(1),
        cwd: iosDir,
        env,
        event: 'pod_install',
        label: 'pods',
        estimateMs,
      });
    },
    {
      external: true,
      declareSpawnsFor: context,
      signal: AbortSignal.any([context?.signal, runCancellationSignal(context)].filter((each) => each !== undefined)),
      waitMs: Number.POSITIVE_INFINITY,
      onHeld: (holder) => notice(holder, `waiting for the CocoaPods cache held by pid ${holder.owner.pid}`),
    },
  ).catch((error: unknown) => {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
    if (!locked && ['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(code)) {
      throw new ClaimUnavailableError(error instanceof Error ? error.message : String(error), { claimPath: lockPath });
    }
    throw error;
  });
  const restored = restoreBuildMarkers(markers);
  if (restored.length) {
    notes.push(`kept the ${BUILD_MARKER} that pod install removed from ${restored.join(', ')}`);
  }

  if (run.error) {
    const missing = bundler ? missingBundle(run.error, pin) : missingPod(run.error);
    return {
      ...(missing || {
        failed: true,
        code: DEPS_ERROR,
        reason: `Could not run \`${command}\`: ${(run.error as Error)?.message || run.error}`,
        lastLines: run.transcript.slice(-LAST_LINES),
        durationMs: run.durationMs,
      }),
      command,
      notes,
    };
  }
  if (run.code !== 0) {
    const how = run.signal ? `signal ${run.signal}` : `exit code ${run.code}`;
    const transcript = run.transcript.join('\n');
    const extracted = extractPodDiagnostics(transcript);
    const conflicts = podConflictNames(transcript);
    return {
      failed: true,
      code: DEPS_ERROR,
      reason: `\`${command}\` failed (${how}).`,
      remedy: podFailureRemedy(root, pin, transcript),
      command,
      notes,
      ...(conflicts.length ? { conflictPods: conflicts } : {}),
      diagnosticSource: extracted ? extracted.source : ('tail' as const),
      diagnosticLines: extracted ? extracted.lines : ([] as string[]),
      lastLines: run.transcript.slice(-LAST_LINES),
      durationMs: run.durationMs,
    };
  }
  return { ok: true, command, notes, durationMs: run.durationMs };
}

function podFailureRemedy(
  root: string,
  pin: { gemfile: string; lockfile: string } | null,
  transcript: string,
): string | undefined {
  if (pin) {
    const frozen = frozenRemedy(pin, transcript);
    if (frozen) return frozen;
    if (BUNDLER_NO_COCOAPODS.test(transcript)) {
      return (
        `${pin.lockfile} resolves cocoapods, but bundler found no \`pod\` executable in the bundle it loaded: ` +
        `the installed gems belong to a different Gemfile than ${pin.gemfile}, or that Gemfile's bundle was never ` +
        `installed. Run \`cd ${dirname(pin.gemfile)} && bundle install && bundle exec pod --version\` and make that work, then run again.`
      );
    }
  }
  const nativeExt = RUBY_NATIVE_EXT_MISMATCH.exec(transcript);
  if (nativeExt) {
    const gem = nativeExt[1];
    return (
      `A Ruby native extension failed to load against a different Ruby version${gem ? ` (${gem})` : ''}. ` +
      `Run \`${gem ? `gem pristine ${gem}` : 'gem pristine --all'}\` or switch to the Ruby version matching your installed CocoaPods gems.`
    );
  }
  const pinned = /Could not find proper version of cocoapods/.test(transcript) ? readRubyVersion(root) : null;
  if (!pinned) return undefined;
  return (
    `This repo pins ruby ${pinned} (.ruby-version) and its Gemfile's cocoapods was installed under it; ` +
    `the shell's ruby is likely a different version, so bundler looks in the wrong gem home. ` +
    `Put ruby ${pinned} on PATH (rbenv/rvm/asdf/mise) -- \`bundle install\` will NOT fix this.`
  );
}

function isMissingBinary(err: unknown): boolean {
  const nodeErr = err as NodeJS.ErrnoException;
  const message = String(nodeErr?.message || err || '');
  return nodeErr?.code === 'ENOENT' || /ENOENT|not found/i.test(message);
}

function missingBundle(err: unknown, pin: { gemfile: string; lockfile: string } | null) {
  if (!isMissingBinary(err)) return null;
  return {
    failed: true,
    code: DEPS_ERROR,
    reason: 'Bundler is not installed: no `bundle` executable on PATH.',
    remedy:
      `${pin?.lockfile ?? 'Gemfile.lock'} pins this project's CocoaPods, so pods run through bundler. ` +
      'Install bundler (`gem install bundler`) and run again.',
    lastLines: [] as string[],
  };
}

export const POD_MISSING_REASON = 'CocoaPods is not installed: no `pod` executable on PATH.';

function missingPod(err: unknown) {
  if (!isMissingBinary(err)) return null;
  return {
    failed: true,
    code: DEPS_ERROR,
    reason: POD_MISSING_REASON,
    remedy: 'Install CocoaPods (`brew install cocoapods`, or `gem install cocoapods`) and run again.',
    lastLines: [] as string[],
  };
}
