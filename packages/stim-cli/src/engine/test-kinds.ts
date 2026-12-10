import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
export const AVAILABLE_KINDS: readonly TestKind[] = ['js', 'rust'];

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

function splitShellSegments(script: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let current = '';
  let hasWord = false;
  let quote: "'" | '"' | null = null;
  const pushWord = () => {
    if (!hasWord) return;
    words.push(current);
    current = '';
    hasWord = false;
  };
  const pushSegment = () => {
    pushWord();
    if (words.length > 0) {
      segments.push(words);
      words = [];
    }
  };
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i] ?? '';
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && i + 1 < script.length) {
        current += script[i + 1] ?? '';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasWord = true;
      continue;
    }
    if (ch === '\\' && i + 1 < script.length) {
      current += script[i + 1] ?? '';
      hasWord = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (ch === '#' && !hasWord) {
      while (i < script.length && script[i] !== '\n') i += 1;
      pushSegment();
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '(' || ch === ')') {
      if ((ch === '|' || ch === '&') && script[i + 1] === ch) i += 1;
      pushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      pushWord();
      continue;
    }
    current += ch;
    hasWord = true;
  }
  pushSegment();
  return segments;
}

const SHELL_PREFIX_COMMANDS = new Set(['env', 'command', 'exec', 'time', 'then', 'else', 'do', '!']);

function scriptRunsCargoTests(script: string): boolean {
  for (const words of splitShellSegments(script)) {
    let idx = 0;
    while (idx < words.length) {
      const word = words[idx] ?? '';
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || SHELL_PREFIX_COMMANDS.has(word)) {
        idx += 1;
        continue;
      }
      break;
    }
    const cmd = words[idx];
    if (!cmd || (cmd !== 'cargo' && !cmd.endsWith('/cargo') && !cmd.endsWith('\\cargo'))) continue;
    idx += 1;
    if (words[idx]?.startsWith('+')) idx += 1;
    const sub = words[idx];
    let restStart = -1;
    if (sub === 'test' || sub === 't') {
      restStart = idx + 1;
    } else if (sub === 'nextest' && (words[idx + 1] === 'run' || words[idx + 1] === 'r')) {
      restStart = idx + 2;
    }
    if (restStart === -1) continue;
    const rest = words.slice(restStart);
    const dash = rest.indexOf('--');
    const before = dash === -1 ? rest : rest.slice(0, dash);
    const after = dash === -1 ? [] : rest.slice(dash + 1);
    if (
      before.some(
        (arg) => arg === '--no-run' || arg === '--list' || arg === '--doc' || arg === '--help' || arg === '-h',
      )
    )
      continue;
    if (after.some((arg) => arg === '--list' || arg === '--help' || arg === '-h')) continue;
    return true;
  }
  return false;
}

/** The other kinds whose runner the `test` script names as a word, each with that runner, in run order. */
export function scriptRunsKinds(script: string): Map<TestKind, string> {
  const found = new Map<TestKind, string>();
  for (const [runner, kinds] of SCRIPT_RUNNERS) {
    const matched =
      runner === 'cargo'
        ? scriptRunsCargoTests(script)
        : new RegExp(`(?:^|[\\s;&|()'"/=])${runner}(?=$|[\\s;&|()'"])`).test(script);
    if (!matched) continue;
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
  for (let at = cwd; ; at = dirname(at)) {
    if (existsSync(join(at, 'Cargo.toml'))) {
      kinds.push({
        kind: 'rust',
        argv: rustCommandFor(at, options.findExecutable),
        cwd: at,
        manager: packageManagerFor(at),
        script: null,
        runner: 'cargo',
      });
      break;
    }
    if (dirname(at) === at || existsSync(join(at, '.git'))) break;
  }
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
  const script = kinds.find((each) => each.kind === 'js')?.script;
  const covered = scriptRunsKinds(script ?? '');
  return {
    run: kinds.filter((each) => !covered.has(each.kind)),
    skipped: kinds.flatMap((each) => {
      const runner = covered.get(each.kind);
      return runner === undefined ? [] : [{ kind: each.kind, reason: `the test script runs ${runner}` }];
    }),
  };
}
