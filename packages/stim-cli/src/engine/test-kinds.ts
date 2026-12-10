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

const CARGO_TEST_INVOCATION = /(?:^|[\s;&|()'"/=])cargo(?:\s+\+\S+)?\s+(?:test|t|nextest\s+(?:run|r))(?=$|[\s;&|()'"])/;

function scriptRunsCargoTests(script: string): boolean {
  for (const segment of script.split(/&&|\|\||[;|\n]/)) {
    const match = CARGO_TEST_INVOCATION.exec(segment);
    if (!match) continue;
    const rest = segment.slice(match.index + match[0].length);
    const beforeDash = rest.split(/\s+--(?:\s|$)/, 1)[0] ?? '';
    if (/(?:^|\s)(?:--no-run|--list)(?=$|\s)/.test(beforeDash)) continue;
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
