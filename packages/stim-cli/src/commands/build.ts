import { availableParallelism, loadavg } from 'node:os';
import { basename } from 'node:path';
import type { StimContext } from '@stim-cli/core';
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
import { allowsBuildSccache, cargoConfigSetsJobs, testWorkerCount } from '../engine/test-run.ts';
import { getExecutor } from '../exec.ts';
import { admissionLimits } from '../workspace/config.ts';

const note = (context: StimContext, text: string) => slotNote(context, 'build', text);

/** The command `stim build` was asked to run and its directory, or the exit status of a refusal. */
function resolveBuild(
  context: StimContext,
  kinds: string[],
  after: string[],
): { argv: string[]; dir: string } | { refused: number } {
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
  if (getExecutor().findExecutable('cargo', { cwd: dir, env: context.env }) === null)
    return refuse('Cannot run the rust build kind on this host: cargo not on PATH.', 'Install the missing toolchain.');
  return { argv: ['cargo', 'build', ...after], dir };
}

/** `CARGO_BUILD_JOBS` for the command and what it is based on, or null when the environment or a Cargo config sets it. */
function cargoJobs({ env }: StimContext, dir: string): { jobs: number; basis: string } | null {
  if (env.CARGO_BUILD_JOBS !== undefined || cargoConfigSetsJobs(dir, env, ['CARGO_BUILD_JOBS'])) return null;
  const cores = availableParallelism();
  const slots = admissionLimits({ env }).maxBuilds;
  const load1 = Math.round((loadavg()[0] ?? 0) * 10) / 10;
  const jobs = testWorkerCount({ cores, slots, load1 });
  return { jobs, basis: `${cores} cores, ${slots} build slot${slots === 1 ? '' : 's'}, load ${load1}` };
}

async function runBuild(
  context: StimContext,
  operands: string[],
  beforeDash: number,
  ceilingMs: number | undefined,
): Promise<number> {
  const build = resolveBuild(context, operands.slice(0, beforeDash), operands.slice(beforeDash));
  if ('refused' in build) return build.refused;
  const { argv, dir } = build;
  const started = Date.now();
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
    const cargo = cargoJobs(context, dir);
    const env = { ...context.env, ...(cargo ? { CARGO_BUILD_JOBS: String(cargo.jobs) } : {}) };
    const program = basename(argv[0] ?? '');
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
  options: slotWaitOptions('build'),
  run: async ({ args, options, beforeDash }) => {
    const { value, interrupted } = await runProcessOperation(
      processContext('').cwd,
      (context) => runBuild(context, [...args], beforeDash ?? args.length, waitCeilingMs(options.wait)),
      { hangup: true },
    );
    const code = interrupted ?? value;
    if (code !== 0) exitCli(code);
  },
});

export default build;
