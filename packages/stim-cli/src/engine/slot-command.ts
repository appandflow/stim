import { constants } from 'node:os';
import { basename } from 'node:path';
import chalk from 'chalk';
import type { StimContext } from '@stim-cli/core';
import { phaseLine } from '../command-output.ts';
import { getExecutor, spawnWindowsJob } from '../exec.ts';
import { signalProcessTree } from '../metro.ts';
import { groupExitBudgetMs, waitForGroupExit } from '../process-group-exit.ts';
import { captureProcessIdentity, inspectProcessIdentity } from '../process-identity.ts';
import { serviceRecords } from '../services.ts';
import { findServerWorkspace } from '../workspace/project.ts';
import { operationState } from './operation-state.ts';
import type { SlotClass } from './slot-queue.ts';
import { spawnDeclared } from './spawn-claims.ts';

type SlotNoun = SlotClass['resource'];

export const slotNote = (context: StimContext, noun: SlotNoun, text: string): void =>
  context.output('stderr', `${phaseLine(noun, text)}\n`);

export function refusal(context: StimContext, code: string, message: string, remedy: string): number {
  context.output('stderr', `${chalk.red(phaseLine('error', `${code}: ${message}`))}\n${phaseLine('remedy', remedy)}\n`);
  return 1;
}

type SlotWaitOptions = {
  wait: { flags: '--wait <seconds>'; description: string; parse: (value: string) => number };
  noWait: { flags: '--no-wait'; description: string };
};

/** `--wait` and `--no-wait` of a command that waits for a slot of `noun`; `where` says which machine's. */
export const slotWaitOptions = (noun: SlotNoun, where = ''): SlotWaitOptions => ({
  wait: {
    flags: '--wait <seconds>',
    description: `How long to wait for a ${noun} slot${where} before refusing with STIM_AT_CAPACITY (0 refuses at once); without it, a queued run waits up to 90 minutes.`,
    parse: (value) => {
      const seconds = Number(value);
      if (!value.trim() || !Number.isFinite(seconds) || seconds < 0)
        throw new Error('expected a number of seconds, 0 or more');
      return seconds;
    },
  },
  noWait: {
    flags: '--no-wait',
    description: `Refuse with STIM_AT_CAPACITY instead of queueing when every ${noun} slot is taken.`,
  },
});

/** The `ceilingMs` of a slot wait for the value {@link slotWaitOptions} parsed. */
export const waitCeilingMs = (wait: number | false | undefined): number | undefined =>
  wait === undefined ? undefined : wait === false ? 0 : wait * 1000;

/** Prints the refusal a `STIM_` `error` of a slot run stands for and returns its exit status; throws any other error. */
export function slotRunRefusal(context: StimContext, error: unknown): number {
  if (context.signal.aborted && error === context.signal.reason) return 1;
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
  if (!error.code.startsWith('STIM_')) throw error;
  const remedy =
    'remedy' in error && typeof error.remedy === 'string' ? error.remedy : 'stim guide lifecycle concurrency';
  return refusal(context, error.code, error.message, remedy);
}

/** The caller's environment with the values of the services Stim started in the workspace over it. */
export function slotCommandEnv(context: StimContext): NodeJS.ProcessEnv {
  const root = findServerWorkspace(context.cwd)?.root ?? null;
  // @ref LLP 0027#commands-get-the-services-env -- service values win over the caller's environment
  const services = root ? Object.assign({}, ...Object.values(serviceRecords(root)).map((record) => record.env)) : {};
  return { ...context.env, ...services };
}

export const exitStatus = ({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }): number =>
  signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1);

const KILL_GRACE_CAP_MS = 10_000;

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
 * so the slot claim stays held by the group. Without `group` (a run nested in another stim build or stim test), the command stays in
 * the caller's group, which the outer run waits for and stops, and a cancellation, its grace and SIGKILL reach only the
 * direct child, not the outer group's other members.
 */
export async function runSlotCommand(
  context: StimContext,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  group: boolean,
  noun: SlotNoun,
  slotName = `${noun} slot`,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; survivors: boolean }> {
  const state = operationState(context);
  state.handled = true;
  state.draining = true;
  const [file = '', ...args] = argv;
  let settleGroup!: (gone: boolean) => void;
  const emptied = new Promise<void>((resolve, reject) => {
    settleGroup = (gone) => (gone ? resolve() : reject(new Error(`the ${noun} command left processes running`)));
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
        slotNote(context, noun, `${basename(file)} could not start: ${error.message}`);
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
      if (gone)
        slotNote(context, noun, `stopped the processes the ${noun} command left running in its process group ${pid}`);
    } else if (!winJob && !gone && pid !== undefined) {
      killGroup();
      gone = await waitForGroupExit(pid, groupExitBudgetMs());
    }
    if (!gone)
      slotNote(
        context,
        noun,
        `processes the ${noun} command started still run in its process group ${pid}; the ${slotName} stays held until they exit`,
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
