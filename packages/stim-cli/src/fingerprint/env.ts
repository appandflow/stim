import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { SETTINGS } from '@stim-cli/core/state';
import { byCodeUnit, canonicalJson, sha256, type Input, type Platform } from './key.ts';

type Env = NodeJS.ProcessEnv;

/**
 * Diagnostic and terminal names, and the CI vendor names `supports-color` checks after `CI` (React Native's CLI
 * config loads it), which is pinned. They never become rows and are removed from the evaluator env.
 */
const DENIED =
  /^(?:DEBUG.*|NODE_DEBUG|NODE_V8_COVERAGE|NO_COLOR|NODE_DISABLE_COLORS|COLORTERM|TERM.*|TRACE_DEPRECATION|NO_DEPRECATION|__IS_WSL_TEST__|TEST_GRACEFUL_FS_GLOBAL_PATCH|COLUMNS|LINES|TRAVIS|CIRCLECI|APPVEYOR|GITLAB_CI|GITHUB_ACTIONS|BUILDKITE|DRONE|CI_NAME|TEAMCITY_VERSION|GITEA_ACTIONS|TF_BUILD|AGENT_NAME)$/;
const VOLATILE =
  /^(?:PWD|OLDPWD|SHLVL|_|TMPDIR|SSH_.*|__CF.*|ITERM_.*|TMUX.*|VSCODE_.*|WINDOWID|STIM_.*|LC_(?!ALL$)[A-Z]+|ANTIGRAVITY_.*|AGY_.*|T3_ACP_.*|CLAUDECODE|CLAUDE_CODE_.*|CODEX_.*|CURSOR_.*|GEMINI_CLI_.*|XPC_FLAGS|XPC_SERVICE_NAME|COMMAND_MODE|OSLogRateLimit|USER|LOGNAME|PAGER|GIT_PAGER|GIT_EDITOR|BROWSER|NoDefaultCurrentDirectoryInExePath)$/;
const PINS = { CI: '1', FORCE_COLOR: '0', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC' };
const PINNED = new Set([...Object.keys(PINS), 'PWD', 'EXPO_NO_TELEMETRY']);
/**
 * Toolchain, user and machine locations: out of the key and never sent to a build worker. The Gradle, CocoaPods and
 * pnpm homes and stores are where a build worker isolates each client.
 */
const MACHINE_LOCAL = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'UV_THREADPOOL_SIZE',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'JAVA_HOME',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'ANDROID_NDK_HOME',
  'NODE_BINARY',
  'DEVELOPER_DIR',
  'GRADLE_USER_HOME',
  'CP_HOME_DIR',
  'CP_CACHE_DIR',
  'HOMEBREW_PREFIX',
  'HOMEBREW_CELLAR',
  'HOMEBREW_REPOSITORY',
  'GEM_HOME',
  'GEM_PATH',
  'MY_RUBY_HOME',
  'IRBRC',
  'NVM_DIR',
  'NVM_BIN',
  'NVM_INC',
  'FNM_DIR',
  'VOLTA_HOME',
  'PYENV_ROOT',
  'ASDF_DIR',
  'MISE_DATA_DIR',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOBIN',
  'GEMINI_HOME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_DIRS',
  'XDG_CONFIG_HOME',
  'XDG_DATA_DIRS',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_STATE_HOME',
  'ZDOTDIR',
  'SystemRoot',
  'npm_config_store_dir',
]);
const BUILD_DENIED = new Set(['USE_CCACHE', 'APP_PATH', 'RCT_SKIP_CACHES', 'SENTRY_DOTENV_PATH']);
const SCANNED = /(?:\.podspec|\.rb|\.gradle|\.gradle\.kts|^Podfile|^CMakeLists\.txt)$/;
const DOTENV_ONLY = /(?:\.sh|^project\.pbxproj|\.xcscheme)$/;
const DOTENV = /(?<!\w)\.env\b(?!\.sentry-build-plugin)|\bdotenv\b|\bENVFILE\b/i;
const PRUNED = new Set(['node_modules', 'Pods', '.gradle', '.git']);
const BUILD_SIBLINGS = /^(?:Podfile|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|.*\.xcodeproj)$/;
const NAME = '([A-Za-z_][A-Za-z0-9_]*)';
const RUBY_READ = String.raw`(?<![A-Za-z0-9_])ENV(?:\[\s*|\.(?:fetch|key\?|include\?|has_key\?)\(\s*)`;
const LITERAL_READS = [
  new RegExp(String.raw`${RUBY_READ}(['"])${NAME}\1`, 'g'),
  new RegExp(String.raw`(?:System\.getenv|environmentVariable)\(\s*(['"])${NAME}\1`, 'g'),
  new RegExp(String.raw`\bENV\{()${NAME}\}`, 'g'),
  new RegExp(String.raw`System\.env(?:\.|\[\s*['"])()${NAME}`, 'g'),
];
const CONSTANT_READ = new RegExp(String.raw`${RUBY_READ}()([A-Z][A-Z0-9_]*)\s*[\],)]`, 'g');
const MENTION = /\bENV\b|\bgetenv\b|\benvironmentVariable|\bSystem\.env\b/g;
const NAME_LITERAL = /['"]([A-Z][A-Z0-9_]{3,})['"]/g;
const RUBY_CONSTANT = new RegExp(String.raw`^\s*([A-Z][A-Z0-9_]*)\s*=\s*['"]${NAME}['"]`, 'gm');

export const isDenied = (name: string): boolean => DENIED.test(name);
/** Names a shell session sets that no evaluation depends on; an app's own `STIM_*` variable is not one. */
export const isSessionName = (name: string): boolean => VOLATILE.test(name) && !name.startsWith('STIM_');
const STIM_MACHINE_LOCAL = /^STIM_(?:HOME|RUN_ID|BUILD_RUN|ACCESS_TICKET)$/;
const SETTING_OVERRIDES = new Set(SETTINGS.flatMap((setting) => (setting.env ? [setting.env] : [])));
const keyable = (name: string) =>
  !isDenied(name) && !MACHINE_LOCAL.has(name) && !STIM_MACHINE_LOCAL.test(name) && !SETTING_OVERRIDES.has(name);
const defined = (env: Env) =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));

/**
 * The env every evaluator child and `expo prebuild` run under: the requester's, without `STIM_*` and diagnostic
 * names, with the prebuild pins and a fixed locale, timezone and `PWD`, so terminals, CI and agents agree.
 */
export function evaluatorEnv(requester: Env, root: string, platform: Platform): Record<string, string> {
  const env = defined(requester);
  for (const name of Object.keys(env))
    if (
      isDenied(name) ||
      name.startsWith('STIM_') ||
      name.startsWith('LC_') ||
      (platform === 'ios' && /^ANDROID_(?:HOME|SDK_ROOT)$/.test(name))
    )
      delete env[name];
  return { EXPO_NO_TELEMETRY: '1', ...env, ...PINS, PWD: root };
}

/** Stim's own secrets, which no app config or build script reads. */
const STIM_SECRET = /^STIM_(?:ACCESS_TICKET|KEYSTORE_PASSWORD|SETUP_TICKET|ASC_KEY_.*)$/;
export const privateReplayEnv = (name: string): boolean => STIM_SECRET.test(name);

export const fingerprintEnvName = (name: string): boolean =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && keyable(name) && !STIM_SECRET.test(name);

/**
 * What a workspace's fingerprint env file keeps: the requester's env without diagnostic, shell-session and Stim
 * machine or secret names, so precompute and verification can reproduce every part.
 */
export function workspaceEnv(requester: Env): Record<string, string> {
  const env = defined(requester);
  for (const name of Object.keys(env))
    if (
      isDenied(name) ||
      STIM_SECRET.test(name) ||
      (VOLATILE.test(name) && !name.startsWith('STIM_') && name !== 'TMPDIR')
    )
      delete env[name];
  return env;
}

/**
 * The env `expo-constants` evaluates the embedded config in: the native build's own, minus the deny list.
 * `FORCE_COLOR=0`, which Stim's Xcode builds set, keeps color detection from reading `CI` on both platforms.
 */
export function embedEnv(requester: Env): Record<string, string> {
  const env = defined(requester);
  for (const name of Object.keys(env)) if (isDenied(name)) delete env[name];
  return { ...env, FORCE_COLOR: '0' };
}

export interface EnvFilter {
  readonly allow?: readonly string[];
  readonly ignore?: readonly string[];
}

const ENV_PATTERN = /^[A-Za-z_*][A-Za-z0-9_*]*$/;

export const isEnvPattern = (value: string): boolean =>
  value.length > 0 && value.length <= 256 && ENV_PATTERN.test(value);

/** Compiles env variable names or `*` globs into a linear matcher. */
function compileEnvPatterns(patterns: readonly string[]): (name: string) => boolean {
  if (patterns.length === 0) return () => false;
  const body = patterns.map((pattern) => pattern.replace(/\*+/g, '*').replace(/\*/g, '.*')).join('|');
  const regex = new RegExp(`^(?:${body})$`);
  return (name) => regex.test(name);
}

/**
 * Applies `cache.fingerprintEnv` and `cache.ignoreEnv` to keyable project env vars while keeping non-keyable machine
 * locations, pinned variables, Stim machine vars, and private Stim credentials intact.
 */
export function filterProjectEnv(requester: Env, filter?: EnvFilter): Record<string, string> {
  const env = defined(requester);
  if (!filter || (filter.allow === undefined && (!filter.ignore || filter.ignore.length === 0))) return env;
  const allowed = filter.allow === undefined ? null : compileEnvPatterns(filter.allow);
  const ignored = filter.ignore && filter.ignore.length > 0 ? compileEnvPatterns(filter.ignore) : null;
  for (const name of Object.keys(env)) {
    if (
      !keyable(name) ||
      isSessionName(name) ||
      PINNED.has(name) ||
      STIM_MACHINE_LOCAL.test(name) ||
      privateReplayEnv(name)
    )
      continue;
    if (ignored?.(name) || (allowed !== null && !allowed(name))) delete env[name];
  }
  return env;
}

/** Returns a filtered build env when `cache.fingerprintEnv` or `cache.ignoreEnv` is configured, else `undefined`. */
export function scopedBuildEnv(requester: Env, filter?: EnvFilter): Record<string, string> | undefined {
  if (!filter || (filter.allow === undefined && (!filter.ignore || filter.ignore.length === 0))) return undefined;
  return filterProjectEnv(requester, filter);
}

/**
 * Rows for env names a part read, valued from the env the part ran under, an absolute path in its `pathForm`. Pinned
 * names are rows only when the part ran without the pins.
 */
export function envRows(
  prefix: string,
  names: Iterable<string>,
  env: Env,
  pinned: boolean,
  pathForm: (path: string, name?: string) => string,
): Input[] {
  return [...new Set(names)]
    .filter((name) => keyable(name) && !(pinned && PINNED.has(name)))
    .map((name) => {
      const value = env[name];
      const keyed = value !== undefined && isAbsolute(value) ? { path: pathForm(value, name) } : (value ?? null);
      return { name: `${prefix}${name}`, kind: 'env', hash: sha256(canonicalJson(keyed)) };
    });
}

/** `env:*`: what project code that enumerates `process.env` can see. */
export function enumerationRow(env: Env, pathForm: (path: string, name?: string) => string, pinned = true): Input {
  const entries = Object.entries(defined(env))
    .filter(([name]) => keyable(name) && !isSessionName(name) && !(pinned && PINNED.has(name)))
    .map(([name, value]) => [name, isAbsolute(value) ? { path: pathForm(value, name) } : value] as const)
    .toSorted(([a], [b]) => byCodeUnit(a, b));
  return { name: 'env:*', kind: 'env', hash: sha256(canonicalJson(entries)) };
}

function collectJobEnvNames(inputs: readonly Input[], requester: Env, probes: readonly string[]): string[] {
  const names = new Set(probes.filter(keyable));
  let enumerated = false;
  let embedded = false;
  for (const input of inputs) {
    if (input.kind !== 'env') continue;
    const match = /^(?:env:|env@embed:)(.+)$/.exec(input.name);
    const name = match?.[1];
    if (!name) continue;
    if (name === '*') {
      enumerated = true;
      if (input.name === 'env@embed:*') embedded = true;
    } else names.add(name);
  }
  if (enumerated)
    for (const name of Object.keys(requester))
      if (keyable(name) && !isSessionName(name) && (embedded || !PINNED.has(name))) names.add(name);
  return [...names].toSorted(byCodeUnit);
}

/** Sorted env variable names whose absolute-path values map to `outside:`. */
export function outsideEnvNames(
  inputs: readonly Input[],
  requester: Env,
  pathForm: (path: string, name?: string) => string,
  probes: readonly string[] = [],
  filter?: EnvFilter,
): string[] {
  const filtered = filterProjectEnv(requester, filter);
  return collectJobEnvNames(inputs, filtered, probes).filter((name) => {
    const value = filtered[name];
    return value !== undefined && isAbsolute(value) && pathForm(value, name).startsWith('outside:');
  });
}

export function fingerprintJobEnv(
  inputs: readonly Input[],
  requester: Env,
  pathForm: (path: string, name?: string) => string,
  probes: readonly string[] = [],
): { set: Record<string, string | { path: string }>; absent: string[] } | null {
  const entries: [string, string | { path: string }][] = [];
  const absent: string[] = [];
  for (const name of collectJobEnvNames(inputs, requester, probes)) {
    if (!fingerprintEnvName(name)) return null;
    const value = requester[name];
    if (value === undefined) absent.push(name);
    else {
      const mapped = isAbsolute(value) ? pathForm(value, name) : value;
      if (isAbsolute(value) && mapped.startsWith('outside:')) return null;
      entries.push([name, isAbsolute(value) ? { path: mapped } : value]);
    }
  }
  return { set: Object.fromEntries(entries), absent };
}

export function materializeFingerprintEnv(
  client: { set: Record<string, string | { path: string }>; absent: string[] },
  resolvePath: (path: string) => string | null,
): { set: Record<string, string>; absent: string[] } | null {
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(client.set)) {
    const resolved = typeof value === 'string' ? value : resolvePath(value.path);
    if (resolved === null) return null;
    entries.push([name, resolved]);
  }
  return { set: Object.fromEntries(entries), absent: client.absent };
}

/**
 * The base env of every step of an offloaded build: the worker's own, with every name the client keyed replaced by
 * the client's value or removed when the client had none, and worker-local keyable non-session variables (such as
 * `ORG_GRADLE_PROJECT_*` or ignored project vars) always removed unless supplied by `client.set`.
 */
export function jobEnv(
  base: Env,
  client: { set: Record<string, string>; absent: readonly string[] },
  embedded = false,
): Env {
  const env = defined(base);
  for (const name of Object.keys(env))
    if (
      isDenied(name) ||
      STIM_SECRET.test(name) ||
      Object.hasOwn(client.set, name) ||
      client.absent.includes(name) ||
      (keyable(name) && !isSessionName(name) && (embedded || !PINNED.has(name)))
    )
      delete env[name];
  return { ...env, ...client.set };
}

export async function buildScripts(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const generated = entries.some((entry) => BUILD_SIBLINGS.test(entry.name));
  const found = await Promise.all(
    entries.map((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory())
        return PRUNED.has(entry.name) || (generated && entry.name === 'build') ? [] : buildScripts(path);
      return entry.isFile() && (SCANNED.test(entry.name) || DOTENV_ONLY.test(entry.name)) ? [path] : [];
    }),
  );
  return found.flat();
}

/**
 * Env names a build script reads by a literal name, in the forms of Ruby, Gradle, Kotlin and CMake, or through a Ruby
 * constant the same file assigns. A file that mentions the env more often than it reads a parsed name, such as
 * `ENV[name]` or `System.env.X`, contributes every quoted upper-case literal it contains as well.
 */
export function scriptEnvNames(text: string, file = ''): string[] {
  const dotenv =
    DOTENV.test(text) &&
    text.split('\n').some((line) => !/^\s*(?:#|\/\/|\/\*|\*|<!--)/.test(line) && DOTENV.test(line));
  if (DOTENV_ONLY.test(file)) return dotenv ? ['ENVFILE'] : [];
  const constants = new Map([...text.matchAll(RUBY_CONSTANT)].map((match) => [match[1], match[2]]));
  const literal = LITERAL_READS.flatMap((form) => [...text.matchAll(form)].map((match) => match[2] ?? ''));
  const viaConstants = [...text.matchAll(CONSTANT_READ)].map((match) => constants.get(match[2] ?? ''));
  const parsed = literal.length + viaConstants.filter((name) => name !== undefined).length;
  const dynamic = (text.match(MENTION)?.length ?? 0) > parsed;
  return [
    ...(dotenv ? ['ENVFILE'] : []),
    ...literal,
    ...viaConstants.filter((name) => name !== undefined),
    ...(dynamic ? [...text.matchAll(NAME_LITERAL)].map((match) => match[1] ?? '') : []),
  ].filter((name) => name !== 'ENVFILE' || dotenv);
}

/** The Podfile and Gradle scripts of the template `expo prebuild` generates the native directories from. */
export function templateEnvNames(tgz: string): string[] {
  const tar = gunzipSync(readFileSync(tgz));
  const names: string[] = [];
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.toString('utf8', offset, offset + 100).replace(/\0.*$/s, '');
    if (!name) break;
    const size =
      Number.parseInt(
        tar
          .toString('utf8', offset + 124, offset + 136)
          .replace(/\0.*$/s, '')
          .trim(),
        8,
      ) || 0;
    const base = name.slice(name.lastIndexOf('/') + 1);
    if (SCANNED.test(base) || DOTENV_ONLY.test(base))
      names.push(...scriptEnvNames(tar.toString('utf8', offset + 512, offset + 512 + size), base));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

/**
 * Row 24: every env name the native build scripts read (`scriptEnvNames` of each script), valued from the env the
 * native build runs under, plus every `ORG_GRADLE_PROJECT_*` on Android, which Gradle reads as project properties. An
 * absolute path value is keyed in its `pathForm`, and returned so its file or tree can be hashed too.
 */
export function buildEnvRows(
  scanned: Iterable<string>,
  env: Env,
  platform: Platform,
  pathForm: (path: string, name?: string) => string,
): { rows: Input[]; paths: string[] } {
  const names = new Set([...scanned].filter((name) => keyable(name) && !BUILD_DENIED.has(name)));
  if (platform === 'android')
    for (const name of Object.keys(env)) if (name.startsWith('ORG_GRADLE_PROJECT_')) names.add(name);
  const paths = [...names]
    .map((name) => env[name])
    .filter((value): value is string => value !== undefined && isAbsolute(value));
  return { rows: envRows('env:', names, env, false, pathForm), paths };
}
