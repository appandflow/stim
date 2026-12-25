import { basename } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { automaticMachineEnabled, placementWord } from '@stim-cli/core/state';
import { defineOp, type Op } from '../cli/define-op.ts';
import { exitCli, processContext, runProcessOperation } from '../cli-operation.ts';
import { formatElapsed } from '../command-output.ts';
import { debugLog } from '../debug-log.ts';
import { acquireBuildSlot, listBuildSlots, releaseBuildSlot, type BuildSlotHandle } from '../engine/build-slots.ts';
import { nearestCargoDir } from '../engine/cargo-config.ts';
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
import { heldSlotRun } from '../engine/slot-queue.ts';
import { resolveTestWorkspaceRoot } from '../engine/test-history.ts';
import { allowsBuildSccache, cargoBuildJobs } from '../engine/test-run.ts';
import { getExecutor } from '../exec.ts';
import { commandPlacement, runRemoteTest } from '../offload/test-client.ts';
import { admissionLimits } from '../workspace/config.ts';

const note = (context: StimContext, text: string) => slotNote(context, 'build', text);

/** The command `stim build` was asked to run and its directory, or the exit status of a refusal. */
function resolveBuild(
  context: StimContext,
  kinds: string[],
  after: string[],
): { argv: string[]; dir: string; kind?: 'rust' } | { refused: number } {
  const refuse = (message: string, remedy: string) => ({ refused: refusal(context, 'STIM_BAD_ARG', message, remedy) });
  const [kind, ...others] = kinds;
  if (kind === undefined)
    return after.length
      ? { argv: after, dir: context.cwd }
      : refuse('stim build needs a kind or a command.', 'stim build rust, or stim build -- <command>');
  if (kind !== 'rust' || others.length)
    return refuse(
      `stim build runs one kind, rust; it was given ${kinds.join(' ')}. A command goes after --.`,
      `stim build -- ${[...kinds, ...after].join(' ')}`,
    );
  const dir = nearestCargoDir(context.cwd);
  if (dir === null)
    return refuse(`No Cargo.toml was found from ${context.cwd}.`, 'Run it from the Cargo package or workspace.');
  return { argv: ['cargo', 'build', ...after], dir, kind: 'rust' };
}

// @ref LLP 0014#a-build-on-another-machine -- what it builds stays on the worker
/** The exit status of a build that ran on the machine `selected` chose or was refused, or null when it runs here. */
async function runRemoteBuild(
  context: StimContext,
  selected: string,
  { argv, dir, kind }: { argv: string[]; dir: string; kind?: 'rust' },
  ceilingMs: number | undefined,
): Promise<number | null> {
  const fallback = placementWord(selected) === 'remote' && automaticMachineEnabled('build', 'local');
  const started = Date.now();
  const remote = await runRemoteTest(
    context,
    selected,
    resolveTestWorkspaceRoot(context.cwd, dir),
    { argv, dir, script: null, manager: 'npm', extra: [], slot: 'build', ...(kind ? { kind } : {}) },
    { slot: !fallback, ceilingMs },
    (text) => note(context, text),
    null,
  );
  if (context.signal.aborted) return 1;
  if ('exit' in remote) {
    debugLog.log('build_exit', { exit: remote.exit, signal: null, ms: Date.now() - started, remote: true });
    note(context, `${basename(argv[0] ?? '')} exited ${remote.exit} after ${formatElapsed(Date.now() - started)}`);
    return remote.exit;
  }
  if (fallback) {
    note(context, `no remote machine took the build (${remote.failure}); running here`);
    return null;
  }
  const remedy = remote.busy
    ? 'Retry once a build there finishes, wait longer with --wait, or run it here without --remote.'
    : remote.unapproved
      ? 'Run it here without --remote, or ask the worker for test approval, which stim build uses too, with stim setup --test there.'
      : 'Run it here without --remote.';
  return refusal(
    context,
    remote.busy ? 'STIM_AT_CAPACITY' : 'STIM_OFFLOAD_REFUSED',
    `no remote machine took the build: ${remote.failure}`,
    remedy,
  );
}

async function runBuild(
  context: StimContext,
  operands: string[],
  beforeDash: number,
  ceilingMs: number | undefined,
  remote: string,
): Promise<number> {
  const selected = commandPlacement(remote);
  if (selected === null || selected === 'auto')
    return refusal(
      context,
      'STIM_BAD_ARG',
      `--remote ${remote} is not a placement stim build takes: local, remote, remote-only or a paired machine's name.`,
      'stim build --remote local',
    );
  const kinds = operands.slice(0, beforeDash);
  const build = resolveBuild(context, kinds, operands.slice(beforeDash));
  if ('refused' in build) return build.refused;
  const { argv, dir } = build;
  const program = basename(argv[0] ?? '');
  const started = Date.now();
  if (selected !== 'local') {
    const exit = await runRemoteBuild(context, selected, build, ceilingMs);
    if (exit !== null) return exit;
  }
  if (build.kind && getExecutor().findExecutable('cargo', { cwd: dir, env: context.env }) === null)
    return refusal(
      context,
      'STIM_BAD_ARG',
      'Cannot run the rust build kind on this host: cargo not on PATH.',
      'Install the missing toolchain.',
    );
  const nested = heldSlotRun(context.env.STIM_BUILD_RUN, listBuildSlots);
  let slot: BuildSlotHandle | undefined;
  let retain = false;
  try {
    if (nested) note(context, 'inside another Stim build, which holds the build slot; running without one');
    else
      slot = await acquireBuildSlot({
        root: context.cwd,
        standalone: true,
        context,
        signal: context.signal,
        out: (line) => context.output('stderr', `  ${line}\n`),
        ceilingMs,
      });
    if (context.signal.aborted) return 1;
    const cargo = cargoBuildJobs(context.env, dir, admissionLimits({ env: context.env }).maxBuilds);
    const env = { ...context.env, ...(cargo ? { CARGO_BUILD_JOBS: String(cargo.jobs) } : {}) };
    note(context, `running ${program}${cargo ? ` with CARGO_BUILD_JOBS=${cargo.jobs} (${cargo.basis})` : ''}`);
    const run = (childEnv: NodeJS.ProcessEnv) => runSlotCommand(context, argv, dir, childEnv, !nested, 'build');
    const result = allowsBuildSccache(argv) ? await withSccache(dir, env, run, { context }) : await run(env);
    retain = result.survivors;
    const exit = exitStatus(result);
    debugLog.log('build_exit', { exit, signal: result.signal, ms: Date.now() - started });
    note(context, `${program} exited ${result.signal ?? exit} after ${formatElapsed(Date.now() - started)}`);
    return exit;
  } catch (error) {
    return slotRunRefusal(context, error);
  } finally {
    releaseBuildSlot(slot, retain);
  }
}

const build: Op = defineOp({
  name: 'build',
  arguments: '[kind...]',
  argumentDescriptions: {
    'kind...':
      'the build to run: rust (cargo build from the nearest Cargo.toml, with the words after --). A command to run instead goes after --.',
  },
  description:
    'Run a build that launches no app, by kind or as a command after --, under a machine-wide build slot (concurrency.maxBuilds) that native app builds share. Sets CARGO_BUILD_JOBS and sccache for Cargo unless they are set. The output and the exit status are those of the command.',
  options: {
    ...slotWaitOptions('build', ', here or on the machine --remote names,'),
    remote: {
      flags: '--remote <placement>',
      description:
        "run it here (local, the default), on a paired machine that approved test runs when one takes it (remote), only there (remote-only), or on one such machine by name. It takes one of that machine's build slots after syncing the repository there, and relays the output and exit status; the files it builds stay there.",
    },
  },
  run: async ({ args, options, beforeDash }) => {
    const { value, interrupted } = await runProcessOperation(
      processContext('').cwd,
      (context) =>
        runBuild(context, [...args], beforeDash ?? args.length, waitCeilingMs(options.wait), options.remote ?? 'local'),
      { hangup: true },
    );
    const code = interrupted ?? value;
    if (code !== 0) exitCli(code);
  },
});

export default build;
