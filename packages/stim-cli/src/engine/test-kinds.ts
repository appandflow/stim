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

type ShellSegment =
  | { kind: 'cmd'; words: string[]; afterOr: boolean }
  | { kind: 'enter-subshell' }
  | { kind: 'exit-subshell' };

function splitShellSegments(script: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let words: string[] = [];
  let current = '';
  let hasWord = false;
  let afterOr = false;
  const groupOrStack: boolean[] = [];
  let quote: "'" | '"' | null = null;
  const inOrGroup = () => groupOrStack.some(Boolean);
  const pushWord = () => {
    if (!hasWord) return;
    words.push(current);
    current = '';
    hasWord = false;
  };
  const pushSegment = (isOr = false) => {
    pushWord();
    if (words.length > 0) {
      segments.push({ kind: 'cmd', words, afterOr: afterOr || inOrGroup() });
      words = [];
      afterOr = isOr;
    } else if (isOr) {
      afterOr = true;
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
      pushSegment(false);
      continue;
    }
    if (ch === '(' || (ch === '{' && !hasWord)) {
      pushSegment(false);
      groupOrStack.push(afterOr || inOrGroup());
      if (ch === '(') segments.push({ kind: 'enter-subshell' });
      afterOr = false;
      continue;
    }
    if (ch === ')' || (ch === '}' && !hasWord)) {
      pushSegment(false);
      if (ch === ')') segments.push({ kind: 'exit-subshell' });
      groupOrStack.pop();
      afterOr = false;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      let isOr = false;
      if ((ch === '|' || ch === '&') && script[i + 1] === ch) {
        isOr = ch === '|';
        i += 1;
      }
      pushSegment(isOr);
      continue;
    }
    if (/\s/.test(ch)) {
      pushWord();
      continue;
    }
    current += ch;
    hasWord = true;
  }
  pushSegment(false);
  return segments;
}

const SHELL_PREFIX_COMMANDS = new Set([
  'env',
  'command',
  'exec',
  'time',
  'if',
  'elif',
  'then',
  'else',
  'while',
  'until',
  'do',
  '!',
]);

const CARGO_BENIGN_BOOL_FLAGS = new Set([
  '--workspace',
  '--all',
  '--all-targets',
  '--all-features',
  '--no-default-features',
  '--release',
  '--debug',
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
  '--profile',
  '-P',
  '--features',
  '-F',
  '--target',
  '--target-dir',
  '--jobs',
  '-j',
  '--color',
  '--message-format',
  '--config',
  '-Z',
  '--test-threads',
  '--build-jobs',
  '--retries',
  '--status-level',
  '--final-status-level',
  '--failure-output',
  '--success-output',
  '--config-file',
  '--tool-config-file',
  '--user-config-file',
  '--max-fail',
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
    if (CARGO_BENIGN_VALUE_FLAGS.has(flag)) {
      if (i + 1 >= before.length) return false;
      i += 1;
      continue;
    }
    if (CARGO_BENIGN_BOOL_FLAGS.has(flag)) continue;
    if (/^-(?:j\d+|F.+|P.+|[qv]+)$/.test(arg)) continue;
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

function isCargoAvailabilityCheck(words: readonly string[]): boolean {
  if (words.length === 3 && words[0] === 'command' && words[1] === '-v' && words[2] === 'cargo') return true;
  if (words.length === 2 && words[0] === 'which' && words[1] === 'cargo') return true;
  if (words.length === 2 && words[0] === 'type' && words[1] === 'cargo') return true;
  if (words.length === 3 && words[0] === 'type' && words[1] === '-P' && words[2] === 'cargo') return true;
  return false;
}

function scriptRunsCargoTests(script: string): boolean {
  let changedDir = false;
  const dirStack: boolean[] = [];
  // Each active `if` block tracks whether its `then` branch is an unconditional cargo-availability guard.
  const ifStack: { branch: 'cond' | 'elif' | 'then' | 'else'; cargoGuard: boolean }[] = [];
  const inConditionalBranch = () =>
    ifStack.some(
      (frame) => frame.branch === 'elif' || frame.branch === 'else' || (frame.branch === 'then' && !frame.cargoGuard),
    );

  for (const segment of splitShellSegments(script)) {
    if (segment.kind === 'enter-subshell') {
      dirStack.push(changedDir);
      continue;
    }
    if (segment.kind === 'exit-subshell') {
      changedDir = dirStack.pop() ?? false;
      continue;
    }
    const words = stripRedirections(segment.words);
    const activeIf = ifStack.at(-1);
    if (
      activeIf?.branch === 'cond' &&
      words[0] !== 'then' &&
      words[0] !== 'elif' &&
      words[0] !== 'else' &&
      words[0] !== 'fi'
    ) {
      activeIf.cargoGuard = false;
    }
    let idx = 0;
    while (idx < words.length) {
      const word = words[idx] ?? '';
      if (word === 'if') {
        const condWords = words.slice(idx + 1);
        ifStack.push({ branch: 'cond', cargoGuard: isCargoAvailabilityCheck(condWords) });
        idx += 1;
        continue;
      }
      if (word === 'elif') {
        const top = ifStack.at(-1);
        if (top) {
          top.branch = 'elif';
          top.cargoGuard = false;
        }
        idx += 1;
        continue;
      }
      if (word === 'then') {
        const top = ifStack.at(-1);
        if (top) top.branch = 'then';
        idx += 1;
        continue;
      }
      if (word === 'else') {
        const top = ifStack.at(-1);
        if (top) top.branch = 'else';
        idx += 1;
        continue;
      }
      if (word === 'fi') {
        ifStack.pop();
        idx += 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || SHELL_PREFIX_COMMANDS.has(word)) {
        idx += 1;
        continue;
      }
      break;
    }
    const cmd = words[idx];
    if (cmd === 'cd' || cmd === 'pushd') {
      const target = words[idx + 1];
      if (target && target !== '.' && target !== '-') changedDir = true;
      continue;
    }
    if (cmd === 'popd') {
      changedDir = false;
      continue;
    }
    if (changedDir || segment.afterOr || inConditionalBranch()) continue;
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
    if (!isFullCargoTestRun(before, after)) continue;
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
  const js = kinds.find((each) => each.kind === 'js');
  const covered = scriptRunsKinds(js?.script ?? '');
  const covers = (each: DetectedKind) => covered.has(each.kind) && (each.kind !== 'rust' || js?.cwd === each.cwd);
  return {
    run: kinds.filter((each) => !covers(each)),
    skipped: kinds.flatMap((each) =>
      covers(each) ? [{ kind: each.kind, reason: `the test script runs ${covered.get(each.kind) ?? ''}` }] : [],
    ),
  };
}
