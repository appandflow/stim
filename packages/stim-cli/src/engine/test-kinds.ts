import { nearestCargoDir } from './cargo-config.ts';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  cargoWorkspaceRoot,
  nearestPackageDir,
  packageManagerFor,
  scriptRunner,
  testScriptFor,
  type PackageManager,
  type Runner,
} from './test-run.ts';

/** Every test kind, in the order plain `stim test` runs them. */
export const TEST_KINDS = [
  'js',
  'rust',
  'android',
  'macos',
  'web',
  'ios',
  'android-device',
  'e2e-ios',
  'e2e-android',
] as const;
export type TestKind = (typeof TEST_KINDS)[number];

/** The kinds this version of Stim can run. */
export const AVAILABLE_KINDS: readonly TestKind[] = ['js', 'rust', 'macos'];

const isKind = (word: string): word is TestKind => TEST_KINDS.some((kind) => kind === word);

/**
 * The kinds `words` name, in the order given and without repeats, with `e2e` standing for every `e2e-*` kind; or the
 * first word that names no kind.
 */
export function namedKinds(words: readonly string[]): { kinds: TestKind[] } | { unknown: string } {
  const kinds: TestKind[] = [];
  for (const word of words) {
    const named: TestKind[] | null = word === 'e2e' ? ['e2e-ios', 'e2e-android'] : isKind(word) ? [word] : null;
    if (!named) return { unknown: word };
    for (const kind of named) if (!kinds.includes(kind)) kinds.push(kind);
  }
  return { kinds };
}

const SCRIPT_RUNNERS: readonly [string, readonly TestKind[]][] = [
  ['cargo', ['rust']],
  ['gradlew', ['android', 'android-device']],
  ['playwright', ['web']],
  ['cypress', ['web']],
  ['xcodebuild', ['ios']],
  ['detox', ['e2e-ios', 'e2e-android']],
  ['maestro', ['e2e-ios', 'e2e-android']],
];

function splitLinearShellCommands(script: string): string[][] | null {
  const commands: string[][] = [];
  let words: string[] = [];
  let current = '';
  let hasWord = false;
  let parenDepth = 0;
  let quote: "'" | '"' | null = null;
  const pushWord = () => {
    if (!hasWord) return;
    words.push(current);
    current = '';
    hasWord = false;
  };
  const pushCommand = () => {
    pushWord();
    if (words.length > 0) {
      commands.push(words);
      words = [];
    }
  };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i] ?? '';
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && i + 1 < script.length) {
        if (parenDepth === 0) current += script[i + 1] ?? '';
        i += 1;
      } else if (quote === '"' && (ch === '$' || ch === '`')) {
        return null;
      } else if (ch === quote) {
        quote = null;
      } else if (parenDepth === 0) {
        current += ch;
      }
      if (parenDepth === 0) hasWord = true;
      continue;
    }
    if (ch === '\\' && i + 1 < script.length) {
      if (parenDepth === 0) {
        current += script[i + 1] ?? '';
        hasWord = true;
      }
      i += 1;
      continue;
    }
    if (ch === '$' || ch === '`') return null;
    if (ch === "'" || ch === '"') {
      quote = ch;
      if (parenDepth === 0) hasWord = true;
      continue;
    }
    if (ch === '(') {
      if (parenDepth === 0 && (hasWord || words.length > 0)) return null;
      parenDepth += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;
    if (ch === '#' && !hasWord) {
      while (i < script.length && script[i] !== '\n') i += 1;
      pushCommand();
      continue;
    }
    if ((ch === '{' || ch === '}') && !hasWord) return null;
    if (ch === '|') return null;
    if (ch === '&') {
      if (script[i + 1] === '&') {
        i += 1;
        pushCommand();
        continue;
      }
      if (script[i - 1] === '>' || script[i - 1] === '<' || script[i + 1] === '>') {
        current += ch;
        hasWord = true;
        continue;
      }
      return null;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') return null;
    if (ch === '<' && script[i + 1] === '<') return null;
    if (/\s/.test(ch)) {
      pushWord();
      continue;
    }
    current += ch;
    hasWord = true;
  }
  if (quote !== null || parenDepth !== 0) return null;
  pushCommand();
  return commands;
}

const SHELL_PREFIX_COMMANDS = new Set(['env', 'command', 'time']);
const SHELL_CONTROL_WORDS = new Set([
  'if',
  'elif',
  'then',
  'else',
  'fi',
  'while',
  'until',
  'for',
  'do',
  'done',
  'case',
  'esac',
  'exit',
  'return',
  '[',
  '[[',
  'test',
  '!',
]);

const CARGO_BENIGN_BOOL_FLAGS = new Set([
  '--workspace',
  '--all',
  '--locked',
  '--frozen',
  '--offline',
  '-q',
  '--quiet',
  '-v',
  '--verbose',
  '-vv',
  '--no-fail-fast',
  '--fail-fast',
  '--timings',
  '--no-capture',
  '--nocapture',
]);

const CARGO_BENIGN_VALUE_FLAGS = new Set([
  '--target-dir',
  '--jobs',
  '-j',
  '--color',
  '--message-format',
  '--test-threads',
  '--build-jobs',
  '--status-level',
  '--final-status-level',
  '--failure-output',
  '--success-output',
  '--timings',
]);

const LIBTEST_BENIGN_BOOL_FLAGS = new Set([
  '--nocapture',
  '--show-output',
  '--include-ignored',
  '-q',
  '--quiet',
  '--report-time',
  '--ensure-time',
  '--shuffle',
]);

const LIBTEST_BENIGN_VALUE_FLAGS = new Set(['--test-threads', '--color', '--format', '--shuffle-seed', '--logfile']);

function isFullCargoTestRun(before: readonly string[], after: readonly string[]): boolean {
  for (let i = 0; i < before.length; i += 1) {
    const arg = before[i] ?? '';
    if (!arg.startsWith('-')) return false;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (eq !== -1) {
      if (!CARGO_BENIGN_VALUE_FLAGS.has(flag)) return false;
      continue;
    }
    if (CARGO_BENIGN_BOOL_FLAGS.has(flag)) continue;
    if (CARGO_BENIGN_VALUE_FLAGS.has(flag)) {
      if (i + 1 >= before.length) return false;
      i += 1;
      continue;
    }
    if (/^-(?:j\d+|[qv]+)$/.test(arg)) continue;
    return false;
  }
  for (let i = 0; i < after.length; i += 1) {
    const arg = after[i] ?? '';
    if (!arg.startsWith('-')) return false;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (eq !== -1) {
      if (!LIBTEST_BENIGN_VALUE_FLAGS.has(flag)) return false;
      continue;
    }
    if (LIBTEST_BENIGN_VALUE_FLAGS.has(flag)) {
      if (i + 1 >= after.length) return false;
      i += 1;
      continue;
    }
    if (LIBTEST_BENIGN_BOOL_FLAGS.has(flag)) continue;
    return false;
  }
  return true;
}

const SHELL_REDIR_OP = /^(?:\d*|&)(?:>>|<<-?|>&|<&|<>|[><])$/;
const SHELL_REDIR_INLINE = /^(?:\d*|&)(?:>>|<<-?|>&|<&|<>|[><]).+/;

function stripRedirections(words: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (SHELL_REDIR_OP.test(word)) {
      i += 1;
      continue;
    }
    if (SHELL_REDIR_INLINE.test(word)) continue;
    out.push(word);
  }
  return out;
}

const CARGO_BENIGN_ENV_VARS = new Set(['CARGO_BUILD_JOBS', 'CARGO_TERM_COLOR', 'NEXTEST_TEST_THREADS']);

function envAssignmentNarrowsCargo(word: string): boolean {
  const eq = word.indexOf('=');
  const name = eq === -1 ? word : word.slice(0, eq);
  return (
    ((name.startsWith('NEXTEST_') || name.startsWith('CARGO_')) && !CARGO_BENIGN_ENV_VARS.has(name)) ||
    name === 'RUSTFLAGS' ||
    name === 'RUSTDOCFLAGS' ||
    name === 'RUSTUP_TOOLCHAIN'
  );
}

function scriptRunsCargoTests(script: string): 'cargo' | 'cargo-nextest' | null {
  const commands = splitLinearShellCommands(script);
  if (!commands) return null;
  let changedDir = false;
  let exportedNarrowEnv = false;
  let matched: 'cargo-nextest' | null = null;
  for (const rawWords of commands) {
    const words = stripRedirections(rawWords);
    let idx = 0;
    let isExec = false;
    let narrowsEnv = false;
    while (idx < words.length) {
      const word = words[idx] ?? '';
      if (word === 'exec') {
        isExec = true;
        idx += 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        if (envAssignmentNarrowsCargo(word)) narrowsEnv = true;
        idx += 1;
        continue;
      }
      if (SHELL_PREFIX_COMMANDS.has(word)) {
        idx += 1;
        continue;
      }
      break;
    }
    const cmd = words[idx];
    if (cmd === undefined) {
      if (narrowsEnv) exportedNarrowEnv = true;
      continue;
    }
    if (SHELL_CONTROL_WORDS.has(cmd) || cmd === 'eval' || cmd === '.' || cmd === 'source') return null;
    if (cmd === 'export') {
      if (words.slice(idx + 1).some((arg) => !arg.startsWith('-') && envAssignmentNarrowsCargo(arg))) {
        exportedNarrowEnv = true;
      }
      continue;
    }
    if (cmd === 'cd' || cmd === 'pushd') {
      const target = words[idx + 1];
      if (target !== '.') changedDir = true;
      continue;
    }
    if (cmd === 'popd') {
      changedDir = false;
      continue;
    }
    const isCargo = cmd !== undefined && (cmd === 'cargo' || cmd.endsWith('/cargo') || cmd.endsWith('\\cargo'));
    if (!isCargo) {
      if (isExec) return null;
      continue;
    }
    if (changedDir || narrowsEnv || exportedNarrowEnv) {
      if (isExec) return null;
      continue;
    }
    idx += 1;
    const sub = words[idx];
    let restStart = -1;
    let runner: 'cargo' | 'cargo-nextest' = 'cargo';
    if (sub === 'test' || sub === 't') {
      restStart = idx + 1;
    } else if (sub === 'nextest' && (words[idx + 1] === 'run' || words[idx + 1] === 'r')) {
      restStart = idx + 2;
      runner = 'cargo-nextest';
    }
    if (restStart === -1) {
      if (isExec) return null;
      continue;
    }
    const rest = words.slice(restStart);
    const dash = rest.indexOf('--');
    const before = dash === -1 ? rest : rest.slice(0, dash);
    const after = dash === -1 ? [] : rest.slice(dash + 1);
    if (!isFullCargoTestRun(before, after)) {
      if (isExec) return null;
      continue;
    }
    if (runner === 'cargo') return 'cargo';
    matched = 'cargo-nextest';
    if (isExec) return matched;
  }
  return matched;
}

/** The other kinds whose runner the `test` script names as a word, each with that runner, in run order. */
export function scriptRunsKinds(script: string): Map<TestKind, string> {
  const found = new Map<TestKind, string>();
  for (const [runner, kinds] of SCRIPT_RUNNERS) {
    if (runner === 'cargo') {
      const cargoRunner = scriptRunsCargoTests(script);
      if (cargoRunner) found.set('rust', cargoRunner);
      continue;
    }
    if (!new RegExp(`(?:^|[\\s;&|()'"/=])${runner}(?=$|[\\s;&|()'"])`).test(script)) continue;
    for (const kind of kinds) if (!found.has(kind)) found.set(kind, runner);
  }
  return new Map(TEST_KINDS.flatMap((kind) => (found.has(kind) ? [[kind, found.get(kind) ?? '']] : [])));
}

export interface DetectedKind {
  kind: TestKind;
  /** The command, before Stim adds a worker count. */
  argv: string[];
  cwd: string;
  manager: PackageManager;
  script: string | null;
  /** The runner Stim can size, or null when it runs the command unchanged. */
  runner: Runner | null;
  /** The build that runs first under a build slot, before `argv` runs under the test slot. */
  build?: string[];
  /** Set when `argv` comes from the kind's `test.<kind>.command` setting. */
  origin?: 'setting';
}

function hasNextestConfig(manifestDir: string, topDir?: string): boolean {
  const root = cargoWorkspaceRoot(manifestDir, topDir);
  return root !== null && existsSync(join(root, '.config', 'nextest.toml'));
}

/**
 * Resolves the Rust test command on the execution host: `cargo nextest run` when `.config/nextest.toml` exists
 * alongside `manifestDir` or an ancestor `Cargo.toml` (bounded by `topDir` when given) and `cargo-nextest` is on
 * `PATH`, else `cargo test`.
 */
export function rustCommandFor(
  manifestDir: string,
  findExecutable?: (file: string, cwd: string) => string | null,
  topDir?: string,
): string[] {
  return hasNextestConfig(manifestDir, topDir) && findExecutable?.('cargo-nextest', manifestDir) != null
    ? ['cargo', 'nextest', 'run']
    : ['cargo', 'test'];
}

export interface DetectKindsOptions {
  /** PATH lookup used to check whether `cargo-nextest` is available when `.config/nextest.toml` exists. */
  findExecutable?: (file: string, cwd: string) => string | null;
  /** `test.macos.command`, which replaces the detected command and gives the project the kind. */
  macosCommand?: string[] | null;
  /** Where an override runs when no Swift package is found. */
  projectRoot?: string;
}

function nearestSwiftPackageDir(cwd: string): string | null {
  for (let at = cwd; ; at = dirname(at)) {
    if (existsSync(join(at, 'Package.swift'))) return at;
    if (dirname(at) === at || existsSync(join(at, '.git'))) return null;
  }
}

function declaresTestTarget(dir: string): boolean {
  try {
    return readFileSync(join(dir, 'Package.swift'), 'utf8').includes('.testTarget(');
  } catch {
    return false;
  }
}

function macosKind(cwd: string, options: DetectKindsOptions): DetectedKind | null {
  const dir = nearestSwiftPackageDir(cwd);
  const base = { kind: 'macos' as const, manager: packageManagerFor(cwd), script: null };
  const command = options.macosCommand;
  if (command)
    return {
      ...base,
      argv: command,
      cwd: dir ?? options.projectRoot ?? cwd,
      runner: basename(command[0] ?? '') === 'swift' && command[1] === 'test' ? 'swift' : null,
      origin: 'setting',
    };
  if (dir === null || !declaresTestTarget(dir)) return null;
  return {
    ...base,
    argv: ['swift', 'test', '--skip-build'],
    cwd: dir,
    runner: 'swift',
    build: ['swift', 'build', '--build-tests'],
  };
}

/**
 * The kinds the project at `cwd` has, in run order, and the working directory for each runner.
 */
export function detectKinds(cwd: string, options: DetectKindsOptions = {}): DetectedKind[] {
  const kinds: DetectedKind[] = [];
  const script = testScriptFor(cwd);
  const dir = nearestPackageDir(cwd);
  if (script !== null && dir !== null) {
    const manager = packageManagerFor(cwd);
    kinds.push({ kind: 'js', argv: [manager, 'run', 'test'], cwd: dir, manager, script, runner: scriptRunner(script) });
  }
  const cargoDir = nearestCargoDir(cwd);
  if (cargoDir !== null) {
    kinds.push({
      kind: 'rust',
      argv: rustCommandFor(cargoDir, options.findExecutable),
      cwd: cargoDir,
      manager: packageManagerFor(cargoDir),
      script: null,
      runner: 'cargo',
    });
  }
  const macos = macosKind(cwd, options);
  if (macos) kinds.push(macos);
  return kinds;
}

/**
 * Splits the detected kinds into those plain `stim test` runs and those it skips because the `js` kind's `test` script
 * already runs their runner, so that they do not run twice.
 */
export function skipScriptKinds(kinds: readonly DetectedKind[]): {
  run: DetectedKind[];
  skipped: { kind: TestKind; reason: string }[];
} {
  const js = kinds.find((each) => each.kind === 'js');
  const covered = scriptRunsKinds(js?.script ?? '');
  const covers = (each: DetectedKind) => {
    const runner = covered.get(each.kind);
    if (runner === undefined) return false;
    if (each.kind !== 'rust') return true;
    const jsCargoDir = js ? (js.cwd === each.cwd ? js.cwd : nearestCargoDir(js.cwd)) : null;
    return jsCargoDir === each.cwd && (runner === 'cargo' || each.argv[1] === 'nextest');
  };
  return {
    run: kinds.filter((each) => !covers(each)),
    skipped: kinds.flatMap((each) =>
      covers(each) ? [{ kind: each.kind, reason: `the test script runs ${covered.get(each.kind) ?? ''}` }] : [],
    ),
  };
}
