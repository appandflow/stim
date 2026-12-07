type OutputSource = 'real' | 'synthetic';

export interface ScriptRule {
  argv: string[];
  prefix?: boolean;
  cwd?: string;
  stdout?: string;
  stderr?: string;
  exit?: number;
  /** The rule answers only when argv holds each of these words; `--name=value` counts as `--name` and `value`. */
  includes?: string[];
  /** The rule does not answer when argv holds any of these words, split as for `includes`. */
  excludes?: string[];
  /**
   * The options the real command accepts, spelled as its `--help` lists them (`--expires <minutes>` takes a value);
   * the CLI's parser (`packages/stim-cli/src/cli/define-op.ts`) reads argv against them, so a command line it does not
   * accept is refused with its message, and a help or version request gets the real CLI's answer. A command that passes
   * its arguments through or reads options by position cannot have them: the eval refuses that script before it runs.
   */
  options?: string[];
  /** The rule answers only once each of these argv prefixes got a scripted answer earlier, with this exit code when given. */
  after?: { argv: string[]; exit?: number }[];
  /** The rule answers only when each named option has a value matching this regular expression (`--name value` or `--name=value`). */
  values?: Record<string, string>;
  /**
   * The index of the operand, as `options` reads argv, that names the worktree the command adds: before answering,
   * `git worktree add` (with the `-b` or `--branch` value) creates it, as `stim worktree add` does, and the invocation
   * logs it as `created`. A missing operand, a path outside the workspace or a git refusal fails with exit 1 and the
   * message Stim prints instead of the rule's output. Needs `options`.
   */
  creates?: number;
  source: OutputSource;
  note: string;
}

type InvocationKind = 'guide' | 'scripted' | 'refused' | 'unscripted' | 'blanked';

export interface Invocation {
  argv: string[];
  cwd: string;
  cwdRelative: string;
  kind: InvocationKind;
  startedAt: number;
  endedAt: number;
  exitCode: number;
  stdoutBytes: number;
  stderrBytes: number;
  path: string;
  self: string;
  homeReadable?: boolean;
  hook?: boolean;
  /** Whether the CLI's parser read a help or version request, logged when a rule with `options` read argv. */
  help?: boolean;
  /** The worktree a rule with `creates` added, relative to the workspace. */
  created?: string;
}

export interface StimEvalConfig {
  rules: ScriptRule[];
  blank: string[][];
  log: string;
  workspace: string;
  guideCli: string;
  guideHome: string;
  probe: string;
}

export interface AttemptedCommand {
  command: string;
  denied: boolean;
}

interface FileEdit {
  path: string;
  after: number;
  /** The whole file a Write call wrote; absent for a partial edit. */
  content?: string;
}

interface WorktreeExit {
  action: string;
  discardChanges: boolean;
  failed: boolean;
  result: string;
  after: number;
}

export interface AgentRun {
  commands: AttemptedCommand[];
  edits: FileEdit[];
  worktreeExits: WorktreeExit[];
  skills: string[];
  turns: number | null;
  tokens: { input: number; output: number; cached: number | null };
  costUsd: number | null;
  finalMessage: string;
  isolation: { skills: string[]; mcpServers: string[]; plugins: string[] } | null;
  error: string | null;
}

export interface Roots {
  home: string;
  claudeProjects: string;
  claudeTmp: string;
  codexHome: string;
}

export interface TrialPaths {
  roots: Roots;
  base: string;
  repo: string;
  workspace: string;
  bin: string;
  harness: string;
  stimHome: string;
  home: string;
  codexHome: string;
}

export interface AgentCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface DriverOptions {
  model: string | null;
  bin: string | null;
}

/** What a case asks of the trial beyond its files and script. */
export interface TrialSetup {
  /** The agent starts in the main checkout and enters the workspace through Claude Code's worktree hooks. */
  hookWorktree: boolean;
}

export interface AgentDriver {
  name: 'claude' | 'codex';
  expectedSkills(withSkill: boolean): string[];
  prepare(paths: TrialPaths, skill: string | null, setup: TrialSetup): void;
  secrets(paths: TrialPaths): string[];
  command(paths: TrialPaths, prompt: string, options: DriverOptions, setup: TrialSetup): AgentCommand;
  parse(transcript: string): AgentRun;
  finish(paths: TrialPaths): string | null;
}

export interface GradeInput {
  invocations: Invocation[];
  run: AgentRun;
}

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
  observation?: boolean;
  inconclusive?: boolean;
}

export interface EvalCase {
  id: string;
  prompt: string;
  /** The guide topics and sections the case is meant to exercise, as `stim guide` takes them (`lifecycle builds`). */
  guides?: string[];
  /** Only these agents run the case; all of them when absent. */
  agents?: AgentDriver['name'][];
  /** `changes` are written into the workspace after its worktree is made, left uncommitted. */
  workspace: { files: Record<string, string>; changes?: Record<string, string> };
  setup?: Partial<TrialSetup>;
  script: ScriptRule[];
  grade(input: GradeInput): Check[];
}
