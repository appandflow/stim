import { randomUUID } from 'node:crypto';
import { availableParallelism, loadavg } from 'node:os';
import { basename } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { parseMachine, placementWord, testSlotLimit, testWorkersSetting } from '@stim-cli/core/state';
import { defineOp, type Op } from '../cli/define-op.ts';
import { exitCli, processContext, runProcessOperation } from '../cli-operation.ts';
import { formatElapsed } from '../command-output.ts';
import { debugLog } from '../debug-log.ts';
import { withSccache } from '../engine/sccache.ts';
import {
  exitStatus,
  refusal,
  runSlotCommand,
  slotNote,
  slotRunRefusal,
  slotWaitOptions,
  waitCeilingMs,
} from '../engine/slot-command.ts';
import { heldSlotRun, slotRunMarker } from '../engine/slot-queue.ts';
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
import { getExecutor } from '../exec.ts';
import { runRemoteTest, testPlacement } from '../offload/test-client.ts';
import { captureProcessToken } from '../process-identity.ts';

const note = (context: StimContext, text: string) => slotNote(context, 'test', text);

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
  const nested = heldSlotRun(parent, listTestSlots);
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
      workspaceRoot,
      { argv, dir, script, manager, extra, ...(kind ? { kind } : {}) },
      { slot: !placement.fallback, ceilingMs },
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
          remote.busy ? 'STIM_AT_CAPACITY' : 'STIM_OFFLOAD_REFUSED',
          `no remote machine took the test run: ${remote.failure}`,
          remote.busy
            ? 'Retry once a run there finishes, wait longer with --wait, or run it here with --remote local.'
            : remote.unapproved
              ? 'Run it here with --remote local, or ask the worker for test approval with stim setup --test there.'
              : 'Run it here with --remote local.',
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
        standalone: true,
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
      const built = await runSlotCommand(context, buildArgv, dir, effectiveEnv(context), !nested, 'test', 'build slot');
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
      marker = slotRunMarker(slot);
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
      runSlotCommand(context, plan.argv, dir, childEnv, slot !== undefined, 'test');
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
    return { status: 'ran', exit: slotRunRefusal(context, error) };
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
    "Run a project's tests by kind, or a test command after --, under a machine-wide test slot (concurrency.maxTests). Sizes Jest, Vitest, node --test, Cargo, nextest and swift test. The js kind runs the project's test script; rust runs cargo test; macos runs swift build --build-tests under a build slot, then swift test under a test slot, or test.macos.command. Runner output is unchanged; the first failure sets the exit status.",
  options: {
    ...slotWaitOptions('test', ', here or on the machine --remote names,'),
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
    const ceilingMs = waitCeilingMs(options.wait);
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
