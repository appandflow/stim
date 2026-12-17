import { randomUUID } from 'node:crypto';
import { constants, availableParallelism, loadavg } from 'node:os';
import { basename } from 'node:path';
import chalk from 'chalk';
import type { StimContext } from '@stim-cli/core';
import { parseMachine, placementWord, testSlotLimit, testWorkersSetting } from '@stim-cli/core/state';
import { defineOp, type Op } from '../cli/define-op.ts';
import { exitCli, processContext, runProcessOperation } from '../cli-operation.ts';
import { formatElapsed, phaseLine } from '../command-output.ts';
import { debugLog } from '../debug-log.ts';
import { operationState } from '../engine/operation-state.ts';
import { withSccache } from '../engine/sccache.ts';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { signalProcessTree } from '../metro.ts';
import { serviceRecords } from '../services.ts';
import { findProjectRoot, findServerWorkspace } from '../workspace/project.ts';
import { resolveProjectSettingsAsync, settingValueAt } from '../workspace/settings.ts';
import {
  AVAILABLE_KINDS,
  detectKinds,
  namedKinds,
  scriptRunsKinds,
  skipScriptKinds,
  TEST_KINDS,
  type TestKind,
} from '../engine/test-kinds.ts';
import {
  allowsTestSccache,
  configuredWorkers,
  packageScripts,
  bunLockfileOnly,
  packageManagerFor,
  planTestRun,
  testScriptFor,
  testScriptRun,
  testWorkerCount,
  vitestVersionFor,
  type PackageManager,
} from '../engine/test-run.ts';
import { acquireBuildSlot, releaseBuildSlot, type BuildSlotHandle } from '../engine/build-slots.ts';
import {
  acquireTestSlot,
  listTestSlots,
  releaseTestSlot,
  testSaturation,
  type TestSlotHandle,
} from '../engine/test-slots.ts';
import {
  ensureTestWorkspaceRegistered,
  formatTestCommand,
  inferTestRunner,
  removeWorkspaceTestRun,
  resolveTestWorkspaceRoot,
  upsertWorkspaceTestRun,
  upsertWorkspaceTestRunAsync,
} from '../engine/test-history.ts';
import { getExecutor, spawnWindowsJob } from '../exec.ts';
import { runRemoteTest, testPlacement } from '../offload/test-client.ts';
import { readClaimSet } from '../ownership-claim.ts';
import { groupExitBudgetMs, waitForGroupExit } from '../process-group-exit.ts';
import { captureProcessIdentity, captureProcessToken, inspectProcessIdentity } from '../process-identity.ts';

const note = (context: StimContext, text: string) => context.output('stderr', `${phaseLine('test', text)}\n`);

function refusal(context: StimContext, code: string, message: string, remedy: string): number {
  context.output('stderr', `${chalk.red(phaseLine('error', `${code}: ${message}`))}\n${phaseLine('remedy', remedy)}\n`);
  return 1;
}

const KILL_GRACE_CAP_MS = 10_000;

/** Where the run goes: `--remote`, else `test.remote`, else auto, with the source a refusal names. */
async function remotePlacement(
  context: StimContext,
  flag: string | undefined,
): Promise<{ selected: string; source: string } | { refused: number }> {
  let value = flag;
  let source = '--remote';
  if (value === undefined) {
    const { settings } = await resolveProjectSettingsAsync(findProjectRoot(context.cwd) ?? context.cwd, {
      env: context.env,
      signal: context.signal,
    });
    const configured = settingValueAt(settings, 'test.remote');
    value = typeof configured === 'string' ? configured : 'auto';
    source = 'test.remote';
  }
  const trimmed = value.trim();
  if (!trimmed || !parseMachine(trimmed) || ['eas', 'proxy', 'devicerouter'].includes(trimmed.toLowerCase()))
    return {
      refused: refusal(
        context,
        'STIM_BAD_ARG',
        `${source} ${value} is not a placement: it takes local, auto, remote, remote-only or a paired machine's name; tests have no eas, proxy, or devicerouter backend.`,
        source === '--remote' ? 'stim test --remote local' : 'stim settings unset test.remote',
      ),
    };
  return { selected: placementWord(trimmed) ?? trimmed, source };
}

export interface GroupLeader {
  pid: number;
  /** The leader's identity captured at spawn, or null when the capture failed. */
  processToken: string | null;
}

function pidInUse(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

/**
 * Sends `signal` to the process group `leader` led, only while that group id provably still belongs to it, since POSIX
 * does not reuse a pid while a process group with that id exists: the leader is still the recorded process, or no
 * process has its pid. Without a recorded identity, `running` (the leader is the caller's child and not reaped yet)
 * also keeps the pid reserved. Returns whether the signal went out.
 */
export function signalLedGroup(
  leader: GroupLeader,
  signal: NodeJS.Signals,
  running = false,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const identity = leader.processToken === null ? 'unknown' : inspectProcessIdentity(leader);
  if (identity === 'different') return false;
  if (identity === 'unknown' && !running && pidInUse(leader.pid)) return false;
  if (platform === 'win32') {
    if (!running && identity !== 'same') return false;
    try {
      signalProcessTree(leader.pid, signal, { group: true, platform });
    } catch {}
    return true;
  }
  try {
    process.kill(-leader.pid, signal);
  } catch {}
  return true;
}

/**
 * Stops what is left in the process group `leader` led once the leader exited: SIGTERM, then SIGKILL after `graceMs`,
 * each through {@link signalLedGroup}. Resolves to whether the group emptied.
 */
export async function stopGroupLeftovers(leader: GroupLeader, graceMs: number): Promise<boolean> {
  for (const [signal, waitMs] of [
    ['SIGTERM', graceMs],
    ['SIGKILL', groupExitBudgetMs()],
  ] as const) {
    if (!signalLedGroup(leader, signal)) return false;
    if (await waitForGroupExit(leader.pid, waitMs)) return true;
  }
  return false;
}

/**
 * Runs `argv` in `cwd` and resolves once it exited. With `group`, the command leads its own process group: a
 * cancellation reaches the whole group, the group gets SIGKILL when it outlives a grace period, whether or not its
 * leader exited, processes the command left in the group after it exited get SIGTERM after a grace period and SIGKILL
 * after another, and the run resolves only once the group is empty. Every group signal goes through `signalLedGroup`.
 * `survivors` is true when processes of the group still run after that; the declaration then keeps recording the child,
 * so the slot claim stays held by the group. Without `group` (a run nested in another stim test), the command stays in
 * the caller's group, which the outer run waits for and stops, and a cancellation, its grace and SIGKILL reach only the
 * direct child, not the outer group's other members.
 */
async function runCommand(
  context: StimContext,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  group: boolean,
  slotName = 'test slot',
): Promise<{ code: number | null; signal: NodeJS.Signals | null; survivors: boolean }> {
  const state = operationState(context);
  state.handled = true;
  state.draining = true;
  const [file = '', ...args] = argv;
  let settleGroup!: (gone: boolean) => void;
  const emptied = new Promise<void>((resolve, reject) => {
    settleGroup = (gone) => (gone ? resolve() : reject(new Error('the test command left processes running')));
  });
  void emptied.catch(() => {});
  const winJobBox: { current: ReturnType<typeof spawnWindowsJob> } = { current: null };
  const child = spawnDeclared(
    context,
    () => {
      if (group && process.platform === 'win32') {
        winJobBox.current = spawnWindowsJob(file, args, {
          stdio: ['ignore', 'inherit', 'inherit'],
          cwd,
          env,
        });
        if (winJobBox.current) return winJobBox.current.child;
      }
      return getExecutor().spawn(file, args, {
        stdio: ['ignore', 'inherit', 'inherit'],
        cwd,
        env,
        detached: group && process.platform !== 'win32',
      });
    },
    { until: emptied },
  );
  const winJob = winJobBox.current;
  const pid = group ? child.pid : undefined;
  const captured = pid === undefined ? null : captureProcessIdentity(pid);
  const leader = pid === undefined ? null : { pid, processToken: captured?.ok ? captured.token : null };
  const running = () => child.exitCode === null && child.signalCode === null;
  const send = (signal: NodeJS.Signals) => {
    if (winJob) {
      if (!running()) return;
      winJob.cancel();
      if (signal === 'SIGKILL') {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
      return;
    }
    if (leader) signalLedGroup(leader, signal, running());
    else if (running()) child.kill(signal);
  };
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const killGroup = () => send('SIGKILL');
  const forward = () => {
    const reason = context.signal.reason;
    send(reason === 'SIGINT' ? 'SIGINT' : reason === 'SIGHUP' ? 'SIGHUP' : 'SIGTERM');
    const graceMs = winJob
      ? Math.max(groupExitBudgetMs(KILL_GRACE_CAP_MS), winJob.drainBudgetMs)
      : groupExitBudgetMs(KILL_GRACE_CAP_MS);
    killTimer ??= setTimeout(killGroup, graceMs);
  };
  context.signal.addEventListener('abort', forward);
  state.exitCleanups.add(killGroup);
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('error', (error) => {
        note(context, `${basename(file)} could not start: ${error.message}`);
        resolve({ code: 127, signal: null });
      });
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const cancelled = context.signal.aborted;
    let gone =
      pid === undefined ||
      (winJob
        ? winJob.drained()
        : await waitForGroupExit(pid, groupExitBudgetMs(cancelled ? KILL_GRACE_CAP_MS : undefined)));
    if (!winJob && !gone && leader && !context.signal.aborted) {
      gone = await stopGroupLeftovers(leader, groupExitBudgetMs(KILL_GRACE_CAP_MS));
      if (gone) note(context, `stopped the processes the test command left running in its process group ${pid}`);
    } else if (!winJob && !gone && pid !== undefined) {
      killGroup();
      gone = await waitForGroupExit(pid, groupExitBudgetMs());
    }
    if (!gone)
      note(
        context,
        `processes the test command started still run in its process group ${pid}; the ${slotName} stays held until they exit`,
      );
    settleGroup(gone);
    return { ...exit, survivors: !gone };
  } finally {
    winJob?.cleanup();
    clearTimeout(killTimer);
    context.signal.removeEventListener('abort', forward);
    state.exitCleanups.delete(killGroup);
  }
}

/** Whether `marker`, a `STIM_TEST_RUN` value, names a test slot claim that is still held. */
function heldTestRun(marker: string): boolean {
  const at = marker.lastIndexOf('#');
  if (at < 0) return false;
  const path = marker.slice(0, at);
  const claimId = marker.slice(at + 1);
  return (
    listTestSlots().some((held) => held.path === path && held.alive) &&
    readClaimSet(path).live.some((holder) => holder.claimId === claimId)
  );
}

interface TestRun {
  kind: TestKind | null;
  argv: string[];
  dir: string;
  script: string | null;
  manager: PackageManager;
  extra: string[];
  /** A build to run under a build slot before `argv` takes the test slot. */
  build?: string[];
}

function effectiveEnv(context: StimContext): NodeJS.ProcessEnv {
  const root = findServerWorkspace(context.cwd)?.root ?? null;
  // @ref LLP 0027#commands-get-the-services-env -- service values win over the caller's environment
  const services = root ? Object.assign({}, ...Object.values(serviceRecords(root)).map((record) => record.env)) : {};
  return { ...context.env, ...services };
}

function detectProjectKinds(context: StimContext, macosCommand: string[] | null) {
  const env = effectiveEnv(context);
  return detectKinds(context.cwd, {
    findExecutable: (file, dir) => getExecutor().findExecutable(file, { cwd: dir, env }),
    macosCommand,
    projectRoot: findProjectRoot(context.cwd) ?? context.cwd,
  });
}

/** `test.macos.command`, null when unset, or a refusal when it names no program. */
async function macosCommandSetting(context: StimContext): Promise<string[] | null | { refused: number }> {
  const { settings } = await resolveProjectSettingsAsync(findProjectRoot(context.cwd) ?? context.cwd, {
    env: context.env,
    signal: context.signal,
  });
  const value = settingValueAt(settings, 'test.macos.command');
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return null;
  if (Array.isArray(value) && value.every((arg) => typeof arg === 'string') && value[0]?.trim()) return value;
  return {
    refused: refusal(
      context,
      'STIM_BAD_ARG',
      'test.macos.command must be an array of strings whose first entry is the program to run.',
      'stim settings unset test.macos.command',
    ),
  };
}

/** The program a kind needs on this host, when it is not on PATH. */
function missingProgram(context: StimContext, kind: TestKind | null, argv: readonly string[], dir: string) {
  const program = kind === 'rust' ? 'cargo' : kind === 'macos' ? (argv[0] ?? '') : null;
  if (program === null) return null;
  return getExecutor().findExecutable(program, { cwd: dir, env: effectiveEnv(context) }) === null
    ? `${basename(program)} not on PATH`
    : null;
}

function localUnavailability(context: StimContext, run: TestRun): string | null {
  return missingProgram(context, run.kind, run.argv, run.dir);
}

type PlannedRun = TestRun | { kind: TestKind; missing: true };

const SWIFT_BUILD_FLAG = /^(?:-X|-c$|--configuration(?:=|$)|--enable-code-coverage$|--sanitize(?:=|$))/;

/**
 * The run that `stim test` asked for: the operands before `--` name kinds, and with no kind named, the words after `--`
 * are the whole command. Without either, the project's detected kinds run.
 */
function resolveRuns(
  context: StimContext,
  kindWords: string[],
  after: string[],
  macosCommand: string[] | null,
): { runs: PlannedRun[]; explicitKinds: boolean } | { refused: number } {
  const { cwd } = context;
  const refuse = (message: string, remedy: string) => ({ refused: refusal(context, 'STIM_BAD_ARG', message, remedy) });
  const named = namedKinds(kindWords);
  if ('unknown' in named)
    return refuse(
      `${named.unknown} is not a test kind; the kinds are ${TEST_KINDS.join(', ')}, and e2e for every e2e kind. A command goes after --.`,
      `stim test -- ${[...kindWords, ...after].join(' ')}`,
    );
  const missing = named.kinds.filter((kind) => !AVAILABLE_KINDS.includes(kind));
  if (missing.length)
    return refuse(
      `Stim cannot run the ${missing.join(', ')} test kind${missing.length === 1 ? '' : 's'} yet; it runs only ${AVAILABLE_KINDS.join(', ')}.`,
      'Run those tests with their own command after --: stim test -- <command>',
    );
  if (!named.kinds.length && after.length) {
    const scriptRun = testScriptRun(after);
    const script = scriptRun ? testScriptFor(cwd) : null;
    if (scriptRun && !script)
      return refuse(
        `No package.json with a test script was found from ${cwd}.`,
        'Pass the test command after --, for example: stim test -- npx jest',
      );
    return {
      runs: [{ kind: null, argv: after, dir: cwd, script, manager: scriptRun ?? packageManagerFor(cwd), extra: [] }],
      explicitKinds: false,
    };
  }
  const detected = detectProjectKinds(context, macosCommand);
  const { run, skipped } = named.kinds.length ? { run: detected, skipped: [] } : skipScriptKinds(detected);
  const selected = named.kinds.length ? named.kinds : run.map((each) => each.kind);
  if (!selected.length)
    return refuse(
      `No test kinds found from ${cwd}: looked for a package.json with a test script, a Cargo.toml, or a Package.swift with a test target.`,
      'Pass the test command after --, for example: stim test -- npx jest',
    );
  const runs: PlannedRun[] = [];
  for (const kind of selected) {
    const entry = run.find((each) => each.kind === kind);
    if (!entry) {
      if (selected.length === 1)
        return refuse(`No ${kind} test kind found from ${cwd}.`, 'Run stim test --list to see the detected kinds.');
      runs.push({ kind, missing: true });
      continue;
    }
    const buildFlag = entry.build ? after.find((arg) => SWIFT_BUILD_FLAG.test(arg)) : undefined;
    if (buildFlag)
      return refuse(
        `${buildFlag} after -- reaches only swift test --skip-build, which ignores build flags; stim test ${kind} builds the tests first with ${entry.build?.join(' ')}.`,
        `Put build flags in test.macos.command, which replaces both steps: stim settings set --scope workspace test.macos.command '${JSON.stringify(['swift', 'test', ...after])}'`,
      );
    runs.push({
      kind,
      argv: entry.argv,
      dir: entry.cwd,
      script: entry.script,
      manager: entry.manager,
      extra: after,
      ...(entry.build ? { build: entry.build } : {}),
    });
  }
  for (const each of skipped) note(context, `${each.kind}: skipped, ${each.reason}`);
  return { runs, explicitKinds: named.kinds.length > 0 };
}

/** `stim test --list`: the kinds the project has, with the command each runs, on stdout. */
function listKinds(context: StimContext, json: boolean, macosCommand: string[] | null): number {
  const { run, skipped } = skipScriptKinds(detectProjectKinds(context, macosCommand));
  const kinds = run.map((each) => {
    const missing = missingProgram(context, each.kind, each.argv, each.cwd);
    return {
      kind: each.kind,
      origin: each.origin ?? ('detected' as const),
      command: each.argv,
      build: each.build ?? null,
      cwd: each.cwd,
      script: each.script,
      runner: each.runner,
      needs: each.build ? ['build-slot', 'test-slot'] : ['test-slot'],
      runnable: missing === null,
      missing,
      scriptRuns: [...scriptRunsKinds(each.script ?? '').keys()],
    };
  });
  if (json) {
    context.output('stdout', `${JSON.stringify({ kinds, skipped }, null, 2)}\n`);
    return 0;
  }
  if (!kinds.length && !skipped.length) context.output('stdout', `No test kinds found from ${context.cwd}.\n`);
  for (const each of kinds) {
    const runner = each.runner ? `${each.runner}, sized` : 'not sized';
    const command = each.build ? `${each.build.join(' ')}, then ${each.command.join(' ')}` : each.command.join(' ');
    const slots = each.build ? 'takes a build slot, then a test slot' : 'takes a test slot';
    const origin = each.origin === 'setting' ? `; from test.${each.kind}.command` : '';
    context.output(
      'stdout',
      `${each.kind}  ${command}  (${runner}; in ${each.cwd}; ${slots}${origin}${each.missing ? `; ${each.missing}` : ''})\n`,
    );
    if (each.scriptRuns.length)
      context.output('stdout', `    the test script also runs ${each.scriptRuns.join(', ')}\n`);
  }
  for (const each of skipped) context.output('stdout', `${each.kind}  skipped: ${each.reason}\n`);
  return 0;
}

async function runTest(
  context: StimContext,
  operands: string[],
  beforeDash: number,
  ceilingMs: number | undefined,
  list: { json: boolean } | null,
  remoteFlag: string | undefined,
): Promise<number> {
  const kindWords = operands.slice(0, beforeDash);
  const after = operands.slice(beforeDash);
  if (list && operands.length)
    return refusal(context, 'STIM_BAD_ARG', 'stim test --list takes no kind or command.', 'stim test --list');
  const macosCommand = await macosCommandSetting(context);
  if (macosCommand && 'refused' in macosCommand) return macosCommand.refused;
  if (list) return listKinds(context, list.json, macosCommand);
  if (kindWords.length > 1 && after.length)
    return refusal(
      context,
      'STIM_BAD_ARG',
      'Arguments after -- go to one kind; several kinds were named.',
      `stim test ${kindWords[0] ?? 'js'} -- ${after.join(' ')}`,
    );
  const resolved = resolveRuns(context, kindWords, after, macosCommand);
  if ('refused' in resolved) return resolved.refused;
  const where = await remotePlacement(context, remoteFlag);
  if ('refused' in where) return where.refused;
  const { runs, explicitKinds } = resolved;
  const multiple = runs.length > 1;
  const summary: string[] = [];
  let firstFailure = 0;
  if (multiple)
    note(
      context,
      `plan: ${runs.map((run) => ('missing' in run ? `${run.kind} (not found)` : `${run.kind} (${run.argv.join(' ')})`)).join(', ')}`,
    );
  for (const run of runs) {
    if (context.signal.aborted) break;
    if ('missing' in run) {
      const code = refusal(
        context,
        'STIM_BAD_ARG',
        `No ${run.kind} test kind found from ${context.cwd}.`,
        'Run stim test --list to see the detected kinds.',
      );
      firstFailure ||= code;
      if (multiple) summary.push(`${run.kind}: failed (not found)`);
      continue;
    }
    const started = Date.now();
    if (multiple) note(context, `${run.kind}: starting`);
    const outcome = await runResolvedTest(context, run, !explicitKinds && multiple, ceilingMs, where);
    if (outcome.status === 'skipped') {
      if (multiple) summary.push(`${run.kind}: skipped (${outcome.reason})`);
      continue;
    }
    if (outcome.exit !== 0) firstFailure ||= outcome.exit;
    if (multiple)
      summary.push(
        `${run.kind}: ${outcome.exit === 0 ? 'passed' : `failed (exit ${outcome.exit})`} in ${formatElapsed(Date.now() - started)}`,
      );
  }
  if (summary.length) note(context, `summary: ${summary.join(', ')}`);
  return firstFailure || (context.signal.aborted ? 1 : 0);
}

type RunOutcome = { status: 'ran'; exit: number } | { status: 'skipped'; reason: string };

const exitStatus = ({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }) =>
  signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1);

const cancelledBy = (context: StimContext, signal: NodeJS.Signals | null) =>
  context.signal.aborted || signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP';

async function runResolvedTest(
  context: StimContext,
  run: TestRun,
  allowLocalSkip: boolean,
  ceilingMs: number | undefined,
  where: { selected: string; source: string },
): Promise<RunOutcome> {
  const { kind, argv, dir, script, manager, extra } = run;
  const { cwd, env } = context;
  const started = Date.now();
  const { selected, source } = where;
  const program = basename(argv[0] ?? '');
  debugLog.log('test_start', { program, script: script !== null, manager });
  let slot: TestSlotHandle | undefined;
  let exit: number;
  let signal: NodeJS.Signals | null;
  let retain = false;
  let marker = '1';
  const parent = env.STIM_TEST_RUN;
  const nested = parent !== undefined && heldTestRun(parent);
  const root = findServerWorkspace(cwd)?.root ?? null;
  const unavailable = localUnavailability(context, run);
  // @ref LLP 0020#test-runs-on-a-worker -- loaded means no free test slot or load at server.maxLoadPerCore
  const placement = testPlacement({
    selected,
    source,
    nested,
    services: root !== null && Object.keys(serviceRecords(root)).length > 0,
    bun: () => manager === 'bun' || bunLockfileOnly(dir),
    saturation:
      placementWord(selected) === 'auto'
        ? (testSaturation() ?? (unavailable && kind ? `${kind} (${unavailable})` : null))
        : null,
    // @ref LLP 0020#what-the-first-version-leaves-out -- the macos kind never runs on a worker
    localOnly: kind === 'macos' ? 'Stim does not offload the macos kind' : null,
  });
  if (placement.where === 'refused')
    return {
      status: 'ran',
      exit: refusal(context, 'STIM_OFFLOAD_REFUSED', placement.message, 'Run it here with --remote local.'),
    };
  if (placement.where === 'local' && placement.note) note(context, placement.note);
  const workspaceRoot = resolveTestWorkspaceRoot(cwd, dir);
  const runId = randomUUID();
  let runStartedMs = started;
  let startedAt = new Date(started).toISOString();
  const runner = inferTestRunner(argv, script);
  const command = formatTestCommand(argv, { script, manager, kind });
  const owner = { pid: process.pid, processToken: captureProcessToken(process.pid) };
  let recorded = false;
  let finalized = false;
  let currentPlacement: 'local' | 'remote' = 'local';
  let currentMachine: string | null = null;

  const markRunning = async (mode: 'local' | 'remote', machine: string | null): Promise<void> => {
    if (!workspaceRoot) return;
    currentPlacement = mode;
    currentMachine = machine;
    runStartedMs = Date.now();
    startedAt = new Date(runStartedMs).toISOString();
    try {
      await ensureTestWorkspaceRegistered(workspaceRoot, context.signal);
      await upsertWorkspaceTestRunAsync(
        workspaceRoot,
        {
          id: runId,
          kind,
          runner,
          command,
          status: 'running',
          placement: mode,
          machine,
          startedAt,
          finishedAt: null,
          durationMs: null,
          exitCode: null,
          owner,
        },
        context.signal,
      );
      recorded = true;
    } catch {}
  };

  const markFinished = (
    status: 'passed' | 'failed' | 'cancelled',
    exitCode: number | null,
    errorTail: string | null = null,
  ): void => {
    if (!workspaceRoot || !recorded || finalized) return;
    finalized = true;
    try {
      upsertWorkspaceTestRun(workspaceRoot, {
        id: runId,
        kind,
        runner,
        command,
        status,
        placement: currentPlacement,
        machine: currentMachine,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - runStartedMs),
        exitCode,
        ...(errorTail !== null ? { errorTail } : {}),
      });
    } catch {}
  };

  const clearPending = (): void => {
    if (!workspaceRoot || !recorded || finalized) return;
    recorded = false;
    try {
      removeWorkspaceTestRun(workspaceRoot, runId);
    } catch {}
  };

  if (placement.where === 'remote') {
    const remote = await runRemoteTest(
      context,
      selected,
      { argv, dir, script, manager, extra, ...(kind ? { kind } : {}) },
      (text) => note(context, text),
      placement.note,
      (machine) => markRunning('remote', machine),
    );
    if (context.signal.aborted) {
      markFinished('cancelled', 1);
      return { status: 'ran', exit: 1 };
    }
    if ('exit' in remote) {
      currentPlacement = 'remote';
      currentMachine = remote.machine;
      markFinished(remote.exit === 0 ? 'passed' : 'failed', remote.exit, remote.errorTail);
      debugLog.log('test_exit', { exit: remote.exit, signal: null, ms: Date.now() - started, remote: true });
      note(context, `${program} exited ${remote.exit} after ${formatElapsed(Date.now() - started)}`);
      return { status: 'ran', exit: remote.exit };
    }
    clearPending();
    if (!placement.fallback) {
      return {
        status: 'ran',
        exit: refusal(
          context,
          'STIM_OFFLOAD_REFUSED',
          `no remote machine took the test run: ${remote.failure}`,
          'Run it here with --remote local, or ask the worker for test approval with stim setup --test there.',
        ),
      };
    }
    if (!(remote.unapproved && placementWord(selected) === 'auto'))
      note(context, `no remote machine took the test run (${remote.failure}); running here`);
  }
  if (unavailable && kind) {
    if (!allowLocalSkip) {
      return {
        status: 'ran',
        exit: refusal(
          context,
          'STIM_BAD_ARG',
          `Cannot run the ${kind} test kind on this host: ${unavailable}.`,
          kind === 'macos'
            ? 'Install the missing toolchain.'
            : 'Install the missing toolchain or run on a paired worker with --remote.',
        ),
      };
    }
    note(context, `${kind}: skipped, ${unavailable}`);
    return { status: 'skipped', reason: unavailable };
  }
  let buildSlot: BuildSlotHandle | undefined;
  let retainBuild = false;
  try {
    const fixed = testWorkersSetting({ env });
    const cores = availableParallelism();
    const slots = testSlotLimit({ env }).max;
    if (run.build) {
      buildSlot = await acquireBuildSlot({
        root: dir,
        signal: context.signal,
        out: (line) => context.output('stderr', `  ${line}\n`),
        ceilingMs,
      });
      const load1 = Math.round((loadavg()[0] ?? 0) * 10) / 10;
      const buildArgv = [...run.build, '--jobs', String(testWorkerCount({ cores, slots, load1, fixed }))];
      await markRunning('local', null);
      if (context.signal.aborted) {
        markFinished('cancelled', 1);
        return { status: 'ran', exit: 1 };
      }
      note(context, `building the tests under the build slot: ${buildArgv.join(' ')}`);
      const built = await runCommand(context, buildArgv, dir, effectiveEnv(context), !nested, 'build slot');
      retainBuild = built.survivors;
      releaseBuildSlot(buildSlot, retainBuild);
      buildSlot = undefined;
      const buildExit = exitStatus(built);
      if (buildExit !== 0) {
        markFinished(cancelledBy(context, built.signal) ? 'cancelled' : 'failed', buildExit);
        note(
          context,
          `${basename(run.build[0] ?? '')} build exited ${built.signal ?? buildExit} after ${formatElapsed(Date.now() - started)}`,
        );
        return { status: 'ran', exit: buildExit };
      }
    }
    if (parent && nested) {
      note(context, 'inside another stim test run, which holds the test slot; running without one');
      marker = parent;
    } else {
      slot = await acquireTestSlot({
        root: cwd,
        signal: context.signal,
        out: (line) => context.output('stderr', `  ${line}\n`),
        ceilingMs,
      });
      debugLog.log('test_slot', { index: slot.index ?? null, waitedMs: slot.slotWaitMs ?? 0 });
      marker = slot.path && slot.claim ? `${slot.path}#${slot.claim.claimId}` : '1';
    }
    const load1 = Math.round((loadavg()[0] ?? 0) * 10) / 10;
    const workers = testWorkerCount({ cores, slots, load1, fixed });
    const runnerEnv = { ...effectiveEnv(context), STIM_TEST_RUN: marker };
    const plan = planTestRun({
      argv,
      workers,
      script,
      manager,
      extra,
      configured: configuredWorkers(dir),
      scripts: packageScripts(dir),
      vitestVersion: vitestVersionFor(argv, dir, (file) => getExecutor().findExecutable(file, { env, cwd: dir })),
      nodeOptions: env.NODE_OPTIONS,
      cwd: dir,
      env: runnerEnv,
    });
    debugLog.log('test_workers', {
      workers,
      source: fixed ? 'concurrency.testWorkers' : 'derived',
      cores,
      slots,
      load1,
      applied: plan.applied,
      skipped: plan.skipped,
    });
    const basis = `${cores} cores, ${slots} test slot${slots === 1 ? '' : 's'}, load ${load1}`;
    note(
      context,
      plan.applied
        ? `${workers} workers (${fixed ? 'set by concurrency.testWorkers' : basis}) through ${plan.applied}`
        : `no worker count passed: ${plan.skipped} (${fixed ? `concurrency.testWorkers ${fixed}` : basis})`,
    );
    if (context.signal.aborted) {
      markFinished('cancelled', 1);
      return { status: 'ran', exit: 1 };
    }
    if (!recorded) await markRunning('local', null);
    if (context.signal.aborted) {
      markFinished('cancelled', 1);
      return { status: 'ran', exit: 1 };
    }
    const buildEnv = { ...runnerEnv, ...plan.env };
    const runCargoOrTest = (childEnv: NodeJS.ProcessEnv) =>
      runCommand(context, plan.argv, dir, childEnv, slot !== undefined);
    const result = allowsTestSccache(plan.argv)
      ? await withSccache(dir, buildEnv, runCargoOrTest, { context })
      : await runCargoOrTest(buildEnv);
    retain = result.survivors;
    signal = result.signal;
    exit = exitStatus(result);
    markFinished(cancelledBy(context, signal) ? 'cancelled' : exit === 0 ? 'passed' : 'failed', exit);
  } catch (error) {
    if (recorded && !finalized) {
      if (context.signal.aborted) markFinished('cancelled', 1);
      else clearPending();
    }
    if (context.signal.aborted && error === context.signal.reason) return { status: 'ran', exit: 1 };
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (!error.code.startsWith('STIM_')) throw error;
    const remedy =
      'remedy' in error && typeof error.remedy === 'string' ? error.remedy : 'stim guide lifecycle concurrency';
    return { status: 'ran', exit: refusal(context, error.code, error.message, remedy) };
  } finally {
    if (recorded && !finalized) markFinished('cancelled', null);
    releaseBuildSlot(buildSlot, retainBuild);
    releaseTestSlot(slot, retain);
  }
  debugLog.log('test_exit', { exit, signal, ms: Date.now() - started });
  note(context, `${program} exited ${signal ?? exit} after ${formatElapsed(Date.now() - started)}`);
  return { status: 'ran', exit };
}

const test: Op = defineOp({
  name: 'test',
  arguments: '[kind...]',
  argumentDescriptions: {
    'kind...': `the test kinds to run (${TEST_KINDS.join(', ')}, or e2e); without one, every kind the project has. A command to run instead goes after --.`,
  },
  description:
    "Run a project's tests by kind, or a test command after --, under a machine-wide test slot (concurrency.maxTests). Sizes Jest, Vitest, node --test, Cargo, nextest and swift test. The js kind runs the project's test script; rust runs cargo test; macos runs swift build --build-tests under a build slot, then swift test --skip-build, or test.macos.command. Runner output is unchanged; the first failure sets the exit status.",
  options: {
    wait: {
      flags: '--wait <seconds>',
      description:
        'How long to wait for a test slot before refusing with STIM_AT_CAPACITY (0 refuses at once); without it, a queued run waits up to 90 minutes.',
      parse: (value: string) => {
        const seconds = Number(value);
        if (!value.trim() || !Number.isFinite(seconds) || seconds < 0)
          throw new Error('expected a number of seconds, 0 or more');
        return seconds;
      },
    },
    noWait: {
      flags: '--no-wait',
      description: 'Refuse with STIM_AT_CAPACITY instead of queueing when every test slot is taken.',
    },
    list: {
      flags: '--list',
      description: 'List the test kinds this project has and the command each runs, and run nothing.',
    },
    json: {
      flags: '--json',
      description: 'With --list, print the list as JSON on stdout.',
    },
    remote: {
      flags: '--remote <placement>',
      description:
        'run it here (local), on the machine a placement word chooses (auto, the default: a paired machine that approved test runs when this one is loaded; remote; remote-only), or on one paired machine that approved test runs, by name; overrides test.remote. A remote run syncs the repository, installs its dependencies there, and relays the output and exit status.',
    },
  },
  run: async ({ args, options, beforeDash }) => {
    const ceilingMs = options.wait === undefined ? undefined : options.wait === false ? 0 : options.wait * 1000;
    const list = options.list ? { json: options.json === true } : null;
    const { value, interrupted } = await runProcessOperation(
      processContext('').cwd,
      async (context) =>
        options.json && !list
          ? refusal(context, 'STIM_BAD_ARG', '--json applies only to --list.', 'stim test --list --json')
          : runTest(context, [...args], beforeDash ?? args.length, ceilingMs, list, options.remote),
      { hangup: true },
    );
    const code = interrupted ?? value;
    if (code !== 0) exitCli(code);
  },
});

export default test;
