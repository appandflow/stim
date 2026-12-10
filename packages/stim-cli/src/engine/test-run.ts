import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { gitQuiet } from '../workspace/git.ts';

export type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

const LOCKFILES: readonly [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

/** The package manager whose lockfile is nearest to `cwd`, walking up; npm when none is found. */
export function packageManagerFor(cwd: string): PackageManager {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const found = LOCKFILES.find(([file]) => existsSync(join(dir, file)));
    if (found) return found[1];
    if (dirname(dir) === dir) return 'npm';
  }
}

/**
 * Whether the lockfiles from `cwd` up to the folder that holds `.git` are only Bun's, so a worker, which installs from
 * the nearest pnpm, Yarn or npm lockfile in that range, would install nothing. Gitignored lockfiles do not count: the
 * sync to a worker leaves them out.
 */
export function bunLockfileOnly(cwd: string): boolean {
  let bun = false;
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const [file, manager] of LOCKFILES) {
      if (!existsSync(join(dir, file)) || gitQuiet(dir, ['check-ignore', '-q', '--', file]) !== null) continue;
      if (manager !== 'bun') return false;
      bun = true;
    }
    if (dirname(dir) === dir || existsSync(join(dir, '.git'))) return bun;
  }
}

/** The directory of the package.json nearest to `cwd`, walking up. */
export function nearestPackageDir(cwd: string): string | null {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

function readPackage(dir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? { ...parsed } : null;
  } catch {
    return null;
  }
}

/** The `test` script of the package.json nearest to `cwd`, walking up, as the package managers find it. */
export function testScriptFor(cwd: string): string | null {
  const dir = nearestPackageDir(cwd);
  const scripts = dir ? readPackage(dir)?.scripts : null;
  const script = scripts && typeof scripts === 'object' && 'test' in scripts ? scripts.test : null;
  return typeof script === 'string' && script.trim() ? script : null;
}

const JEST_CONFIG = /^jest\.config\.(?:[cm]?[jt]s|json)$/;
const VITEST_CONFIG = /^(?:vitest|vite)\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/;
const JEST_CONFIG_SETS = /maxWorkers|minWorkers|runInBand|projects/;
const VITEST_CONFIG_SETS =
  /(?:max|min)(?:Workers|Threads|Forks)|fileParallelism|singleFork|singleThread|poolOptions|\bpool\b|projects|workspace|mergeConfig|\bextends\b/;
const KNOWN_PRESET =
  /["']?\bpreset["']?\s*:\s*["'](?:react-native|@react-native\/jest-preset|jest-expo(?:\/(?:ios|android|web|node))?)["']/g;
const MODULE =
  /\bfrom\s*['"]([^'"]*)['"]|\bimport\s*['"]([^'"]*)['"]|\b(?:require|import)\s*\(\s*(?:['"]([^'"]*)['"])?/g;
const NEUTRAL_MODULES = new Set(['vite', 'vitest', 'vitest/config']);
const TYPE_MODULES = new Set(['jest', '@jest/types']);
const ARRAY = /\[[^[\]]*\]/g;

/**
 * Whether config text may take its settings from somewhere Stim does not read: a Jest preset other than the React
 * Native and Expo ones, a module other than Node's own, Vite's and Vitest's (Jest's only as types), or an object
 * spread.
 */
function borrowsConfig(text: string): boolean {
  if (/\bpreset\b/.test(text.replace(KNOWN_PRESET, ''))) return true;
  for (const match of text.matchAll(MODULE)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (specifier === undefined) return true;
    if (NEUTRAL_MODULES.has(specifier) || builtinModules.includes(specifier.replace(/^node:/, ''))) continue;
    if (TYPE_MODULES.has(specifier) && new RegExp(`\\bimport\\s+type\\b[^;]*?from\\s*['"]${specifier}['"]`).test(text))
      continue;
    return true;
  }
  let flat = text;
  for (let last = ''; last !== flat;) [last, flat] = [flat, flat.replace(ARRAY, '')];
  return /\.\.\.\s*[\w(]/.test(flat);
}

/** The script names of the package.json nearest to `cwd`. */
export function packageScripts(cwd: string): string[] {
  const dir = nearestPackageDir(cwd);
  const scripts = dir ? readPackage(dir)?.scripts : null;
  return scripts && typeof scripts === 'object' ? Object.keys(scripts) : [];
}

/**
 * Whether a Jest or Vitest config Stim can see may set the run's workers itself, so that Stim passes no count: a
 * `jest`, `vitest` or `vite` config in the working directory or a parent up to the nearest package.json, or that
 * package.json's `jest` key, that names a worker, serial-run, pool or project setting, takes settings from elsewhere
 * (see `borrowsConfig`), or cannot be read. A `--maxWorkers` flag would override `maxWorkers`, a lower `--maxWorkers` than a set
 * `minWorkers` crashes Vitest 2 and 3, and serial settings must stay serial.
 */
export function configuredWorkers(cwd: string): { jest: boolean; vitest: boolean } {
  const found = { jest: false, vitest: false };
  const top = nearestPackageDir(cwd);
  const jestKey = top ? readPackage(top)?.jest : undefined;
  const jestText = JSON.stringify(jestKey) ?? '';
  if (jestKey !== undefined && (JEST_CONFIG_SETS.test(jestText) || borrowsConfig(jestText))) found.jest = true;
  for (let dir = cwd; ; dir = dirname(dir)) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const name of names) {
      const runner = JEST_CONFIG.test(name) ? 'jest' : VITEST_CONFIG.test(name) ? 'vitest' : null;
      if (!runner) continue;
      let text: string | null = null;
      try {
        text = readFileSync(join(dir, name), 'utf8');
      } catch {}
      const sets = runner === 'jest' ? JEST_CONFIG_SETS : VITEST_CONFIG_SETS;
      if (text === null || name.includes('.workspace.') || sets.test(text) || borrowsConfig(text)) found[runner] = true;
    }
    if (dir === top || dirname(dir) === dir || top === null) return found;
  }
}

/** The version of the `vitest` package in the nearest node_modules at or above `dir`, or null when none is readable. */
export function installedVitestVersion(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    const file = join(at, 'node_modules', 'vitest', 'package.json');
    if (existsSync(file)) {
      const version = readPackage(dirname(file))?.version;
      return typeof version === 'string' ? version : null;
    }
    if (dirname(at) === at) return null;
  }
}

/**
 * The version of the Vitest that `argv` runs. An argv that starts with `vitest` itself, by name or path, or names a
 * path to it behind a launcher, runs the file `find` resolves (PATH or that path): the package that file belongs to, or
 * the `vitest` package beside a `node_modules/.bin` shim. A launcher with the bare name, or a package-manager script,
 * runs the nearest node_modules install. Null when the executable's package cannot be established.
 */
export function vitestVersionFor(
  argv: readonly string[],
  dir: string,
  find: (file: string) => string | null,
): string | null {
  const index = runnerAt(argv, [])?.index;
  const file = argv[index ?? 0] ?? '';
  if (index === undefined || runnerName(file) !== 'vitest' || (index > 0 && file === 'vitest'))
    return installedVitestVersion(dir);
  const found = find(file);
  if (!found) return null;
  let real: string;
  try {
    real = realpathSync(found);
  } catch {
    return null;
  }
  const bin = dirname(real);
  if (basename(bin) === '.bin' && basename(dirname(bin)) === 'node_modules') {
    const version = readPackage(join(dirname(bin), 'vitest'))?.version;
    return typeof version === 'string' ? version : null;
  }
  for (let at = bin; ; at = dirname(at)) {
    const pkg = readPackage(at);
    if (pkg) return pkg.name === 'vitest' && typeof pkg.version === 'string' ? pkg.version : null;
    if (dirname(at) === at) return null;
  }
}

/**
 * The flags that give Vitest `version` `workers`, or null when Stim cannot tell. Vitest 1.3 to 3.2.3 default
 * `minWorkers` to the cores but one and refuse a lower `--maxWorkers` (vitest-dev/vitest#7974, fixed in 3.2.4), so they
 * also get `--minWorkers=1`; Vitest 4 removed `minWorkers`, and 5 refuses the flag as an unknown option.
 */
function vitestWorkerFlags(version: string | null, workers: number): string[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return null;
  const [major = 0, minor = 0, patch = 0] = match.slice(1).map(Number);
  const atLeast = (a: number, b: number, c: number) => (major !== a ? major > a : minor !== b ? minor > b : patch >= c);
  if (atLeast(3, 2, 4)) return [`--maxWorkers=${workers}`];
  if (atLeast(1, 3, 0)) return [`--maxWorkers=${workers}`, '--minWorkers=1'];
  return null;
}

/**
 * Workers for one test run: `fixed` (`concurrency.testWorkers`) when above 0, unchanged by the load; else the cores but
 * one, shared between the `concurrency.maxTests` slots, and scaled down by `cores / load1` when the 1-minute load is
 * already past the core count, never under 1.
 */
export function testWorkerCount({
  cores,
  slots,
  load1,
  fixed = 0,
}: {
  cores: number;
  slots: number;
  load1: number;
  fixed?: number;
}): number {
  // @ref LLP 0020#a-fixed-worker-count -- a set count skips the load reduction
  if (fixed > 0) return fixed;
  const share = Math.max(1, Math.floor((cores - 1) / Math.max(1, slots)));
  return Math.max(1, load1 > cores ? Math.floor((share * cores) / load1) : share);
}

const MANAGERS: readonly PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun'];

/** The package manager an argv uses to run the `test` script: `<pm> test` or `<pm> run test`; `bun test` is Bun's runner. */
export function testScriptRun(argv: readonly string[]): PackageManager | null {
  const manager = MANAGERS.find((name) => name === argv[0]);
  if (!manager) return null;
  if (argv.length === 3 && argv[1] === 'run' && argv[2] === 'test') return manager;
  return argv.length === 2 && argv[1] === 'test' && manager !== 'bun' ? manager : null;
}

const LAUNCHERS: readonly (readonly string[])[] = [[], ['npx'], ['bunx'], ['pnpm'], ['pnpm', 'exec'], ['yarn']];

const runnerName = (word: string) => basename(word).replace(/\.(cmd|js|mjs|cjs)$/i, '');

/** The index of the `jest` or `vitest` word an argv runs directly, behind at most one of the launchers above. */
function runnerAt(
  argv: readonly string[],
  scripts: readonly string[],
): { runner: 'jest' | 'vitest'; index: number } | null {
  for (const launcher of LAUNCHERS) {
    if (!launcher.every((word, index) => runnerName(argv[index] ?? '') === word)) continue;
    const name = runnerName(argv[launcher.length] ?? '');
    if (name !== 'jest' && name !== 'vitest') continue;
    if (launcher.length === 1 && (launcher[0] === 'pnpm' || launcher[0] === 'yarn') && scripts.includes(name))
      return null;
    // Yarn 1.22 forwards only the words after a `--` to the binary, and drops every option after `yarn exec <bin>`.
    if (launcher[0] === 'yarn' && argv.includes('--')) return null;
    return { runner: name, index: launcher.length };
  }
  return null;
}

const JEST_SET =
  /^(?:--maxWorkers|--max-workers)(?:=.*)?$|^(?:--runInBand|--run-in-band|--config|--preset|--projects)(?:=.*)?$|^-[A-Za-z]*[ciw]/;
const VITEST_SET =
  /^(?:--(?:max|min)-?[wW]orkers|--config|--root|--dir|--project|--workspace|--pool)(?:=.*)?$|^--(?:no-)?file-?[pP]arallelism(?:=.*)?$|^--poolOptions\.|^-[A-Za-z]*[cr]/;
const NODE_SET = /^--(?:test-concurrency|experimental-config-file|experimental-default-config-file)(?:=.*)?$/;
const PLAIN_SCRIPT = /^(jest|vitest)(?:[ \t]+(?!--(?:[ \t]|$))[\w@%=.:/,+-]+)*$/;
const NODE_SCRIPT = /^node(?:[ \t]+(?!--(?:[ \t]|$))[\w@%=.:/,+-]+)*$/;
const NODE_VALUE_OPTIONS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '-C',
  '--conditions',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-shard',
  '--test-timeout',
]);

/**
 * Where `--test` sits in a `node` argv, when it is one of node's own options: before the first word that is neither an
 * option nor the value of one, which starts the script or the test file patterns. `whole` also requires that no such
 * word follows, so that options appended to the argv still reach node and not the script.
 */
function nodeTestAt(words: readonly string[], whole: boolean): number | null {
  if (runnerName(words[0] ?? '') !== 'node') return null;
  let at: number | null = null;
  for (let index = 1; index < words.length; index++) {
    const word = words[index] ?? '';
    if (word === '--test') at ??= index;
    else if (NODE_VALUE_OPTIONS.has(word)) index++;
    else if (word === '--' || !word.startsWith('-')) return whole ? null : at;
  }
  return at;
}

export interface TestPlan {
  argv: string[];
  env?: Record<string, string>;
  /** How the worker count reaches the runner, or why it does not. */
  applied: string | null;
  skipped: string | null;
}

export type Runner = 'jest' | 'vitest' | 'node' | 'cargo';

/** The runner the project's `test` script runs, when it is a plain command Stim can pass a worker count to. */
export function scriptRunner(script: string): Exclude<Runner, 'cargo'> | null {
  const plain = PLAIN_SCRIPT.exec(script.trim());
  if (plain?.[1] === 'jest' || plain?.[1] === 'vitest') return plain[1];
  return NODE_SCRIPT.test(script.trim()) && nodeTestAt(script.trim().split(/\s+/), true) !== null ? 'node' : null;
}

type TomlValue = string | boolean | TomlValue[] | TomlTable;
interface TomlTable {
  [key: string]: TomlValue;
}

function isTomlTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeTomlTable(): TomlTable {
  const table: TomlTable = {};
  Object.setPrototypeOf(table, null);
  return table;
}

function parseToml(text: string): TomlTable {
  const root = makeTomlTable();
  let current = root;
  let i = 0;
  const len = text.length;

  const skipSpaces = () => {
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1;
  };
  const skipWsAndComments = () => {
    while (i < len) {
      const ch = text[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i += 1;
      } else if (ch === '#') {
        while (i < len && text[i] !== '\n') i += 1;
      } else {
        break;
      }
    }
  };
  const readBasicString = (multiline: boolean): string => {
    i += multiline ? 3 : 1;
    if (multiline) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
    }
    let out = '';
    while (i < len) {
      if (multiline && text.startsWith('"""', i)) {
        i += 3;
        while (text[i] === '"' && text[i + 1] !== '"') {
          out += '"';
          i += 1;
        }
        return out;
      }
      const ch = text[i];
      if (!multiline && (ch === '"' || ch === '\n' || ch === '\r')) {
        if (ch === '"') i += 1;
        return out;
      }
      if (ch === '\\') {
        i += 1;
        const esc = text[i];
        if (multiline && (esc === ' ' || esc === '\t' || esc === '\r' || esc === '\n')) {
          while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i += 1;
          continue;
        }
        i += 1;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === '"' || esc === '\\') out += esc;
        else if (esc === 'u' && i + 4 <= len) {
          out += String.fromCodePoint(Number.parseInt(text.slice(i, i + 4), 16) || 0);
          i += 4;
        } else if (esc === 'U' && i + 8 <= len) {
          out += String.fromCodePoint(Number.parseInt(text.slice(i, i + 8), 16) || 0);
          i += 8;
        } else if (esc !== undefined) {
          out += esc;
        }
      } else {
        out += ch ?? '';
        i += 1;
      }
    }
    return out;
  };
  const readLiteralString = (multiline: boolean): string => {
    i += multiline ? 3 : 1;
    if (multiline) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
    }
    const start = i;
    if (multiline) {
      const end = text.indexOf("'''", i);
      if (end === -1) {
        i = len;
        return text.slice(start);
      }
      i = end + 3;
      let extra = '';
      while (text[i] === "'" && extra.length < 2) {
        extra += "'";
        i += 1;
      }
      return text.slice(start, end) + extra;
    }
    while (i < len && text[i] !== "'" && text[i] !== '\n' && text[i] !== '\r') i += 1;
    const out = text.slice(start, i);
    if (text[i] === "'") i += 1;
    return out;
  };
  const readKeySegment = (): string | null => {
    skipSpaces();
    const ch = text[i];
    if (ch === '"') return readBasicString(false);
    if (ch === "'") return readLiteralString(false);
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/.test(text[i] ?? '')) i += 1;
    return i > start ? text.slice(start, i) : null;
  };
  const readDottedKey = (): string[] | null => {
    const first = readKeySegment();
    if (first === null) return null;
    const parts = [first];
    while (i < len) {
      skipSpaces();
      if (text[i] !== '.') break;
      i += 1;
      const next = readKeySegment();
      if (next === null) break;
      parts.push(next);
    }
    return parts;
  };
  const descend = (base: TomlTable, path: readonly string[]): TomlTable => {
    let target = base;
    for (const part of path) {
      const existing = target[part];
      if (isTomlTable(existing)) {
        target = existing;
      } else if (Array.isArray(existing)) {
        const last = existing.at(-1);
        if (isTomlTable(last)) {
          target = last;
        } else {
          const fresh = makeTomlTable();
          existing.push(fresh);
          target = fresh;
        }
      } else {
        const fresh = makeTomlTable();
        target[part] = fresh;
        target = fresh;
      }
    }
    return target;
  };
  const setPath = (base: TomlTable, path: readonly string[], value: TomlValue) => {
    const parent = descend(base, path.slice(0, -1));
    const leaf = path.at(-1);
    if (leaf !== undefined) parent[leaf] = value;
  };
  const readValue = (): TomlValue => {
    skipSpaces();
    if (text.startsWith('"""', i)) return readBasicString(true);
    if (text.startsWith("'''", i)) return readLiteralString(true);
    const ch = text[i];
    if (ch === '"') return readBasicString(false);
    if (ch === "'") return readLiteralString(false);
    if (ch === '[') {
      i += 1;
      const items: TomlValue[] = [];
      while (i < len) {
        skipWsAndComments();
        if (text[i] === ']') {
          i += 1;
          break;
        }
        const before = i;
        items.push(readValue());
        skipWsAndComments();
        if (text[i] === ',') i += 1;
        else if (text[i] === ']') {
          i += 1;
          break;
        } else if (i === before) {
          i += 1;
        }
      }
      return items;
    }
    if (ch === '{') {
      i += 1;
      const table = makeTomlTable();
      while (i < len) {
        skipWsAndComments();
        if (text[i] === '}') {
          i += 1;
          break;
        }
        const before = i;
        const key = readDottedKey();
        skipSpaces();
        if (key && text[i] === '=') {
          i += 1;
          setPath(table, key, readValue());
        }
        skipWsAndComments();
        if (text[i] === ',') i += 1;
        else if (text[i] === '}') {
          i += 1;
          break;
        } else if (i === before) {
          i += 1;
        }
      }
      return table;
    }
    const start = i;
    while (i < len && !',]}#\r\n'.includes(text[i] ?? '')) i += 1;
    const raw = text.slice(start, i).trim();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
  };

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (text[i] === '[') {
      const arrayTable = text[i + 1] === '[';
      i += arrayTable ? 2 : 1;
      const path = readDottedKey();
      skipSpaces();
      if (arrayTable && text.startsWith(']]', i)) i += 2;
      else if (!arrayTable && text[i] === ']') i += 1;
      if (path && path.length > 0) {
        if (arrayTable) {
          const parent = descend(root, path.slice(0, -1));
          const leaf = path.at(-1);
          if (leaf !== undefined) {
            const existing = parent[leaf];
            const list = Array.isArray(existing) ? existing : [];
            parent[leaf] = list;
            const entry = makeTomlTable();
            list.push(entry);
            current = entry;
          }
        } else {
          current = descend(root, path);
        }
      }
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }
    const before = i;
    const key = readDottedKey();
    skipSpaces();
    if (key && text[i] === '=') {
      i += 1;
      setPath(current, key, readValue());
    }
    while (i < len && text[i] !== '\n') i += 1;
    if (i === before) i += 1;
  }
  return root;
}

function cargoManifestDir(options: readonly string[], cwd: string | undefined): string | null | undefined {
  for (let i = 0; i < options.length; i += 1) {
    const word = options[i] ?? '';
    const value = word.startsWith('--manifest-path=')
      ? word.slice('--manifest-path='.length)
      : word === '--manifest-path'
        ? options[i + 1]
        : undefined;
    if (value !== undefined) return cwd ? dirname(resolve(cwd, value)) : null;
  }
  return undefined;
}

function cargoConfigSetsJobs(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = [resolve(cwd, env.CARGO_HOME || join(env.HOME || homedir(), '.cargo'))];
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.push(join(dir, '.cargo'));
    if (dirname(dir) === dir) break;
  }
  return dirs.some((dir) => {
    const legacy = join(dir, 'config');
    try {
      const doc = parseToml(readFileSync(existsSync(legacy) ? legacy : join(dir, 'config.toml'), 'utf8'));
      if (doc.include !== undefined) return true;
      if (isTomlTable(doc.build) && doc.build.jobs !== undefined) return true;
      if (
        isTomlTable(doc.env) &&
        (doc.env.CARGO_BUILD_JOBS !== undefined ||
          doc.env.RUST_TEST_THREADS !== undefined ||
          doc.env.NEXTEST_TEST_THREADS !== undefined)
      )
        return true;
      return false;
    } catch {
      return false;
    }
  });
}

function workspaceExcludeMatches(entry: string, path: string): boolean {
  const normalized = entry.replace(/^\.\/+/, '').replace(/\/+$/, '');
  return normalized !== '' && (path === normalized || path.startsWith(`${normalized}/`));
}

/**
 * The Cargo workspace root for `startDir`: an explicit `package.workspace` target, or the nearest ancestor `Cargo.toml`
 * declaring `[workspace]` that does not exclude the crate (covering explicit `members` and implicit path-dependency
 * members), or the nearest `Cargo.toml` itself when standalone or excluded. Bounded by `topDir` when given.
 */
export function cargoWorkspaceRoot(startDir: string, topDir?: string): string | null {
  let nearest: string | null = null;
  for (let dir = startDir; ; dir = dirname(dir)) {
    const manifest = join(dir, 'Cargo.toml');
    if (existsSync(manifest)) {
      const isNearest = nearest === null;
      nearest ??= dir;
      try {
        const doc = parseToml(readFileSync(manifest, 'utf8'));
        if (isNearest && isTomlTable(doc.package) && typeof doc.package.workspace === 'string') {
          const target = resolve(dir, doc.package.workspace);
          if (!topDir || target === topDir || target.startsWith(`${topDir}${sep}`)) {
            return existsSync(join(target, 'Cargo.toml')) ? target : dir;
          }
          return dir;
        }
        if (isTomlTable(doc.workspace)) {
          if (dir === nearest) return dir;
          const rel = relative(dir, nearest).split(sep).join('/');
          const exclude = Array.isArray(doc.workspace.exclude)
            ? doc.workspace.exclude.filter((entry): entry is string => typeof entry === 'string')
            : [];
          return exclude.some((entry) => workspaceExcludeMatches(entry, rel)) ? nearest : dir;
        }
      } catch {
        // Ignore unreadable manifest and keep walking.
      }
    }
    if (dir === topDir || dirname(dir) === dir) return nearest;
  }
}

function nextestProfile(options: readonly string[], env: NodeJS.ProcessEnv): string {
  for (let i = 0; i < options.length; i += 1) {
    const word = options[i] ?? '';
    if (word.startsWith('--profile=')) return word.slice('--profile='.length) || 'default';
    if (word === '--profile' || word === '-P') return options[i + 1] || 'default';
    if (word.startsWith('-P') && word.length > 2) {
      const value = word.slice(2);
      return (value.startsWith('=') ? value.slice(1) : value) || 'default';
    }
  }
  return env.NEXTEST_PROFILE || 'default';
}

function nextestConfigSetsThreads(startDir: string, profile: string): boolean {
  const root = cargoWorkspaceRoot(startDir);
  if (!root) return false;
  try {
    const doc = parseToml(readFileSync(join(root, '.config', 'nextest.toml'), 'utf8'));
    const profiles = isTomlTable(doc.profile) ? doc.profile : null;
    if (!profiles) return false;
    const active: string[] = [];
    for (let current: string | null = profile; current && !active.includes(current);) {
      active.push(current);
      const entry: TomlValue | undefined = profiles[current];
      const inherits: string | null = isTomlTable(entry) && typeof entry.inherits === 'string' ? entry.inherits : null;
      current = current === 'default' ? null : (inherits ?? 'default');
    }
    return active.some((name) => {
      const entry = profiles[name];
      if (!isTomlTable(entry)) return false;
      if (entry['test-threads'] !== undefined) return true;
      return (
        Array.isArray(entry.overrides) &&
        entry.overrides.some((override) => isTomlTable(override) && override['test-threads'] !== undefined)
      );
    });
  } catch {
    return false;
  }
}

function planCargoRun(
  argv: string[],
  workers: number,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): TestPlan | null {
  if (runnerName(argv[0] ?? '') !== 'cargo') return null;
  const start = argv[1]?.startsWith('+') ? 2 : 1;
  const nextest = argv[start] === 'nextest' && argv[start + 1] === 'run';
  if (!nextest && argv[start] !== 'test') return null;
  const separator = argv.indexOf('--', start + 1);
  const end = separator < 0 ? argv.length : separator;
  const options = argv.slice(start + 1, end);
  const testOptions = nextest ? options : argv.slice(end + 1);
  const unchanged = (skipped: string): TestPlan => ({ argv, applied: null, skipped });
  if (
    env.CARGO_BUILD_JOBS !== undefined ||
    env[nextest ? 'NEXTEST_TEST_THREADS' : 'RUST_TEST_THREADS'] !== undefined ||
    options.some((word) => /^-[qvr]*j|^--(?:jobs|build-jobs)(?:=|$)/.test(word)) ||
    testOptions.some((word) => /^--test-threads(?:=|$)/.test(word))
  )
    return unchanged('the command or environment already sets Cargo jobs or test threads');
  const manifestDir = cargoManifestDir(options, cwd);
  // Cargo always searches `.cargo/config(.toml)` upward from the invocation directory, not `--manifest-path`.
  if (options.some((word) => /^--config(?:=|$)/.test(word)) || (cwd && cargoConfigSetsJobs(cwd, env)))
    return unchanged('a Cargo config may set build.jobs');
  const nextestDir = manifestDir === undefined ? cwd : manifestDir;
  if (
    nextest &&
    (options.some((word) => /^--(?:config-file|tool-config-file)(?:=|$)/.test(word)) ||
      manifestDir === null ||
      (nextestDir && nextestConfigSetsThreads(nextestDir, nextestProfile(options, env))))
  )
    return unchanged('a nextest config may set test-threads');

  if (!nextest) {
    // Use RUST_TEST_THREADS rather than `-- --test-threads` so `harness = false` targets are never given libtest args.
    return {
      argv,
      env: { CARGO_BUILD_JOBS: String(workers), RUST_TEST_THREADS: String(workers) },
      applied: `CARGO_BUILD_JOBS=${workers} and RUST_TEST_THREADS=${workers}`,
      skipped: null,
    };
  }

  const flag = ['--test-threads', String(workers)];
  return {
    argv: [...argv.slice(0, end), ...flag, ...argv.slice(end)],
    env: { CARGO_BUILD_JOBS: String(workers) },
    applied: `CARGO_BUILD_JOBS=${workers} and ${flag.join(' ')}`,
    skipped: null,
  };
}

/**
 * How a run of `argv` gets `workers`. Jest and Vitest take a `--maxWorkers` flag, and node's test runner
 * `--test-concurrency`, which Stim passes only where it can see the whole command: the runner run directly, where the
 * flag goes before any `--` (for node, right after `--test`, since node reads no option after the first test file), or
 * the project's `test` script through the package manager when that script is a plain `jest`, `vitest` or `node --test`
 * command, with `extra` arguments after the flag. Vitest applies its `fileParallelism: false` after the flag, so a
 * serial config stays serial. Nothing is passed when the command, `extra`, `NODE_OPTIONS` or a config Stim can see sets
 * workers or names another config, and any other command runs unchanged.
 */
export function planTestRun({
  argv,
  workers,
  script,
  manager,
  extra = [],
  configured = { jest: false, vitest: false },
  scripts = [],
  vitestVersion = null,
  nodeOptions = '',
  cwd,
  env = {},
}: {
  argv: string[];
  workers: number;
  /** The project's `test` script, when `argv` is the package manager running it. */
  script?: string | null;
  manager?: PackageManager;
  /** Arguments for the `test` script, passed after the worker flag. */
  extra?: readonly string[];
  configured?: { jest: boolean; vitest: boolean };
  /** The package's script names: `pnpm jest` and `yarn jest` run a script of that name before the binary. */
  scripts?: readonly string[];
  /** The installed Vitest version, which decides its worker flags. */
  vitestVersion?: string | null;
  /** The run's `NODE_OPTIONS`, which node reads before its command line. */
  nodeOptions?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): TestPlan {
  if (!script) {
    const cargo = planCargoRun([...argv, ...extra], workers, cwd, env);
    if (cargo) return cargo;
  }
  const withScript = (flags: string[]) =>
    flags.length + extra.length && manager === 'npm'
      ? [...argv, '--', ...flags, ...extra]
      : [...argv, ...flags, ...extra];
  const unchanged = (skipped: string): TestPlan => ({ argv: withScript([]), applied: null, skipped });
  const direct = script ? null : runnerAt(argv, scripts);
  const nodeAt = script ? null : nodeTestAt(argv, false);
  const runner = script ? scriptRunner(script) : (direct?.runner ?? (nodeAt === null ? null : 'node'));
  if (!runner)
    return unchanged(
      script
        ? 'the test script is not a plain jest, vitest or node --test command, so Stim cannot pass it a worker count'
        : 'Stim recognises no direct Jest, Vitest, node --test, Cargo or nextest run in it',
    );
  const name = runner === 'jest' ? 'Jest' : runner === 'vitest' ? 'Vitest' : 'node --test';
  if (runner !== 'node' && configured[runner])
    return unchanged(`a ${name} config here may set its workers or run serially`);
  const words = [...(script ? script.trim().split(/\s+/) : argv.slice((direct?.index ?? 0) + 1)), ...extra];
  if (runner === 'node') words.push(...nodeOptions.split(/\s+/));
  if (words.some((word) => (runner === 'jest' ? JEST_SET : runner === 'vitest' ? VITEST_SET : NODE_SET).test(word)))
    return unchanged(`the command already sets ${name} workers or names another config`);
  const flags =
    runner === 'jest'
      ? [`--maxWorkers=${workers}`]
      : runner === 'node'
        ? [`--test-concurrency=${workers}`]
        : vitestWorkerFlags(vitestVersion, workers);
  if (!flags)
    return unchanged(
      vitestVersion
        ? `Stim does not know the worker flags of Vitest ${vitestVersion}`
        : 'Stim cannot read the installed Vitest version, which decides its worker flags',
    );
  const applied = flags.join(' ');
  if (script) return { argv: withScript(flags), applied, skipped: null };
  const end = direct ? argv.indexOf('--', direct.index + 1) : -1;
  const at = direct ? (end < 0 ? argv.length : end) : (nodeAt ?? 0) + 1;
  return { argv: [...argv.slice(0, at), ...flags, ...argv.slice(at)], applied, skipped: null };
}
