import { constants } from 'node:os';
import { sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { StimContext } from '@stim-cli/core';
import type { TestStartParams } from '@stim-cli/core/protocol';
import {
  automaticMachineEnabled,
  isJsonObject,
  parseMachine,
  placementWord,
  readBuildMachines,
  type MachineCredential,
} from '@stim-cli/core/state';
import { configuredMachines } from '../device-host/machines.ts';
import { operationState } from '../engine/operation-state.ts';
import { ABSOLUTE_WAIT_CEILING_MS } from '../engine/wait-queue.ts';
import { createTestOutputTail, formatTestErrorTail } from '../engine/test-history.ts';
import { reportSignal } from '../report-runtime.ts';
import { recordBuildArea } from './build-areas.ts';
import { resolveEndpoint, testCredentials } from './build-machines.ts';
import {
  BuildConnection,
  CONNECT_TIMEOUT_MS,
  OFFER_TIMEOUT_MS,
  remotePhaseText,
  repoIdentity,
  syncSource,
  type RepoIdentity,
} from './client.ts';

/** The placement word or machine name `value` gives a command run, or null for a backend that runs only app builds. */
export function commandPlacement(value: string): string | null {
  const trimmed = value.trim();
  return !trimmed || !parseMachine(trimmed) || ['eas', 'proxy', 'devicerouter'].includes(trimmed.toLowerCase())
    ? null
    : (placementWord(trimmed) ?? trimmed);
}

/**
 * Where `stim test` runs. `selected` is a placement word or a machine name, which `source` gave. `nested`, `services`
 * and `bun` are why a run must stay here: it runs inside another stim test run, its workspace runs services whose env
 * only this machine has, or its Bun dependencies would not be installed on the worker. `bun` is called only for a run
 * that would otherwise leave this machine.
 * `saturation` is why this machine counts as loaded, or null; only `auto` reads it.
 */
export function testPlacement({
  selected,
  source,
  nested,
  services,
  bun,
  saturation,
  localOnly = null,
}: {
  selected: string;
  source: string;
  nested: boolean;
  services: boolean;
  bun: () => boolean;
  saturation: string | null;
  /** Why this run can only run here, such as a kind workers do not run. */
  localOnly?: string | null;
}):
  | { where: 'local'; note: string | null }
  | { where: 'remote'; fallback: boolean; note: string | null }
  | { where: 'refused'; message: string } {
  const word = placementWord(selected);
  if (word === 'local' || (word === 'auto' && !saturation)) return { where: 'local', note: null };
  const forced = word === null || word === 'remote-only';
  const here =
    localOnly ??
    (nested
      ? 'it runs inside another stim test run'
      : services
        ? "this workspace's services give it env only this machine has"
        : bun()
          ? "a worker installs npm, pnpm and Yarn dependencies, not Bun's"
          : null);
  if (here)
    return forced
      ? { where: 'refused', message: `${source} ${selected} cannot run this test elsewhere: ${here}` }
      : { where: 'local', note: `running here: ${here}` };
  return {
    where: 'remote',
    fallback: !forced,
    note: word === 'auto' ? `this machine is loaded (${saturation}); looking for a remote machine` : null,
  };
}

/**
 * The machines a remote test run asks, in `remote.machines` order: each one a build or device-host credential pins the
 * key of, preferring an approved credential.
 */
// @ref LLP 0020#what-the-first-version-leaves-out -- remote.buildPoolDisabled applies to a stim build, not to test runs
function testMachines(selected: string, building: boolean): Array<MachineCredential & { serverKey: string }> {
  const pinned = testCredentials(readBuildMachines());
  const entries =
    placementWord(selected) === null
      ? [selected]
      : (configuredMachines() ?? []).filter((entry) => !building || automaticMachineEnabled('build', entry));
  return entries.flatMap((entry) => pinned.find((each) => each.machine === entry) ?? []);
}

type Opened =
  /** `declined` when every slot there is busy, so the run waits for one. */
  | { connection: BuildConnection; machine: string; area: unknown; declined?: string }
  | { failure: string; forbidden?: true; busy?: true };

/** How a run waits for a busy machine: `slot` when it cannot run here instead, for at most `ceilingMs`. */
interface TestWait {
  slot: boolean;
  ceilingMs: number | undefined;
}

async function openTestJob(
  credential: MachineCredential & { serverKey: string },
  identity: RepoIdentity,
  kind: string | undefined,
  runner: 'cargo' | 'nextest' | undefined,
  slotKind: 'build' | undefined,
  { slot, ceilingMs }: TestWait,
  signal: AbortSignal | undefined,
): Promise<Opened> {
  const machine = credential.machine;
  const target = await resolveEndpoint(credential, undefined, signal);
  if (typeof target === 'string') return { failure: `${machine}: ${target}` };
  const connection = await BuildConnection.open(target, credential.serverKey, CONNECT_TIMEOUT_MS, 'test', signal);
  if (!(connection instanceof BuildConnection))
    return {
      failure: `${machine}: ${connection.failure}`,
      ...(connection.code === 'forbidden' ? { forbidden: true } : {}),
    };
  try {
    const started = await connection.startJob('offload-test', identity.repo, false);
    const offer = started
      ? null
      : await connection.request(
          'test.offer',
          {
            repo: identity.repo,
            ...(kind ? { kind } : {}),
            ...(runner ? { runner } : {}),
            ...(slotKind ? { slot: slotKind } : {}),
          },
          OFFER_TIMEOUT_MS,
        );
    const result = offer && 'result' in offer && isJsonObject(offer.result) ? offer.result : {};
    const { area } = result;
    const declined = started
      ? started.failure
      : offer && 'error' in offer
        ? `${offer.error.code}: ${offer.error.message}`
        : result.slot !== slotKind
          ? 'its Stim cannot take a stim build; update Stim there'
          : typeof result.declined === 'string'
            ? result.declined
            : null;
    const busy =
      result.waits === true && result.slot === slotKind
        ? declined
        : area === 'busy' && !declined
          ? 'another run of this checkout is running'
          : null;
    if (busy && ceilingMs !== 0 && (slot || !declined))
      return { connection, machine, area, ...(declined ? { declined } : {}) };
    if (!declined && !busy) return { connection, machine, area };
    connection.close();
    return { failure: `${machine}: ${busy ?? declined}`, ...(busy ? { busy: true } : {}) };
  } catch (error) {
    connection.close();
    throw error;
  }
}

/** The run `stim test` or `stim build` resolved, with `dir` the directory on this machine it runs in. */
export type RemoteTestRun = Omit<TestStartParams, 'repo'>;

type RemoteOutcome =
  | { exit: number; machine: string; errorTail: string | null }
  | { failure: string; unapproved?: true; busy?: true; machine?: string };

/**
 * Runs `run` on the first machine `selected` names that takes it, after syncing the repository there, and relays its
 * output; `lead` is noted first once a machine took it. Resolves the exit code once the command started there, or why
 * no machine started it, with `unapproved` when no machine is paired or approves test runs for this one and `busy` when
 * one would take it later, so the caller may run it here instead. A cancellation of `context` stops the remote run and
 * waits for its exit.
 */
// @ref LLP 0020#test-runs-on-a-worker -- never rerun here once the command started remotely
export async function runRemoteTest(
  context: StimContext,
  selected: string,
  workspace: string | null,
  run: RemoteTestRun,
  waits: TestWait,
  note: (text: string) => void,
  lead: string | null,
  onStarted?: (machine: string) => void | Promise<void>,
): Promise<RemoteOutcome> {
  const machines = testMachines(selected, run.slot === 'build');
  if (!machines.length)
    return {
      failure:
        placementWord(selected) === null
          ? `${selected} is not a paired machine`
          : `no machine in remote.machines is paired with this one${run.slot ? ' and enabled for builds' : ''}`,
      unapproved: true,
    };
  let identity: RepoIdentity;
  try {
    identity = repoIdentity(run.dir);
  } catch {
    return { failure: `${run.dir} is not in a git repository, which a remote test run syncs` };
  }
  const signal = reportSignal(context);
  const failures: Extract<Opened, { failure: string }>[] = [];
  let opened: Extract<Opened, { connection: BuildConnection }> | null = null;
  let queued: Extract<Opened, { connection: BuildConnection }> | null = null;
  const runner =
    run.kind === 'rust' && run.extra.length > 0 && run.argv[1] === 'nextest' ? ('nextest' as const) : undefined;
  // @ref LLP 0020#what-the-first-version-leaves-out -- machines are asked one at a time
  for (const credential of machines) {
    if (context.signal.aborted) {
      opened?.connection.close();
      queued?.connection.close();
      return { failure: 'cancelled' };
    }
    const attempt = await openTestJob(credential, identity, run.kind, runner, run.slot, waits, signal).catch(
      (error: unknown) => ({
        failure: `${credential.machine}: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );
    if ('connection' in attempt && attempt.declined) {
      if (queued) attempt.connection.close();
      queued ??= attempt;
      continue;
    }
    if ('connection' in attempt) {
      if (!opened || attempt.area === 'busy' || (attempt.area === 'warm' && opened.area !== 'warm')) {
        opened?.connection.close();
        opened = attempt;
      } else attempt.connection.close();
      if (opened.area === 'busy' || !opened.area) break;
      continue;
    }
    failures.push(attempt);
  }
  if (opened) queued?.connection.close();
  else opened = queued;
  if (!opened)
    return {
      failure: failures.map((each) => each.failure).join('; '),
      ...(failures.every((each) => 'forbidden' in each) ? { unapproved: true as const } : {}),
      ...(failures.some((each) => 'busy' in each) ? { busy: true as const } : {}),
    };
  const { connection, machine } = opened;
  try {
    if (workspace)
      recordBuildArea(workspace, { kind: 'test', machine, repo: identity.repo, checkout: identity.repoRoot });
    // @ref LLP 0020#what-the-first-version-leaves-out -- a refusal after the offer does not move on to the next machine
    return await runOn(context, connection, machine, opened.area ? waits : null, identity, run, note, lead, onStarted);
  } finally {
    connection.close();
  }
}

async function runOn(
  context: StimContext,
  connection: BuildConnection,
  machine: string,
  queue: TestWait | null,
  identity: RepoIdentity,
  run: RemoteTestRun,
  note: (text: string) => void,
  lead: string | null,
  onStarted?: (machine: string) => void | Promise<void>,
): Promise<RemoteOutcome> {
  if (lead) note(lead);
  note(`running on ${machine}`);
  note(
    run.slot
      ? `gitignored files, such as .env, stay on this machine, and what the build writes stays on ${machine}`
      : 'gitignored files, such as build output and .env, stay on this machine; run with --remote local when the tests need them',
  );
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const outputTail = createTestOutputTail();
  let startSent = false;
  let startedPromise: Promise<void> | null = null;
  const notifyStarted = () => {
    startedPromise ??= Promise.resolve(onStarted?.(machine)).catch(() => {});
    return startedPromise;
  };
  let settle!: (exit: TestExit) => void;
  const exited = new Promise<TestExit>((resolve) => (settle = resolve));
  connection.onProgress((event) => {
    if (typeof event.phase === 'string' && typeof event.msg === 'string') {
      if (startSent && event.phase === 'test') void notifyStarted();
      note(remotePhaseText(event.phase, event.msg, machine));
    } else if (event.outcome?.ok === false)
      settle({
        code: null,
        signal: null,
        started: true,
        confirmed: false,
        error: `the connection ended: ${String(event.outcome.message)}`,
      });
  });
  connection.onEvent((event) => {
    if (event.event === 'test.output' && (event.stream === 'stdout' || event.stream === 'stderr')) {
      if (startSent) void notifyStarted();
      const bytes = Buffer.from(String(event.data), 'base64');
      if (run.slot) return void process[event.stream].write(bytes);
      const text = decoders[event.stream].write(bytes);
      outputTail.push(text, event.stream);
      context.output(event.stream, text);
    } else if (event.event === 'test.exit') {
      const error = isJsonObject(event.error)
        ? `${String(event.error.code)}: ${String(event.error.message)}`
        : undefined;
      const code = typeof event.code === 'number' ? event.code : null;
      const signal = typeof event.signal === 'string' ? event.signal : null;
      const started = event.started !== false;
      settle({
        code,
        signal,
        started,
        confirmed: started && (code !== null || signal !== null),
        ...(error ? { error } : {}),
      });
    }
  });
  let synced: Awaited<ReturnType<typeof syncSource>>;
  try {
    synced = await syncSource(
      connection,
      identity,
      () => note(`syncing the checkout to ${machine}`),
      undefined,
      context.signal,
      [],
      queue
        ? { machine, note, slot: queue.slot, limit: { ceilingMs: queue.ceilingMs ?? ABSOLUTE_WAIT_CEILING_MS } }
        : undefined,
    );
  } catch (error) {
    return { failure: `${machine}: ${error instanceof Error ? error.message : String(error)}`, machine };
  }
  if ('failure' in synced)
    return { failure: `${machine}: ${synced.failure}`, machine, ...(synced.busy ? { busy: true } : {}) };
  const params: TestStartParams = {
    repo: identity.repo,
    dir: identity.project.split(sep).join('/'),
    argv: run.argv,
    script: run.script,
    manager: run.manager,
    extra: run.extra,
    ...(run.kind ? { kind: run.kind } : {}),
    ...(run.slot ? { slot: run.slot } : {}),
  };
  const state = operationState(context);
  let job: unknown;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    state.handled = true;
    state.draining = true;
    if (job !== undefined) void connection.request('test.cancel', { job });
  };
  context.signal.addEventListener('abort', cancel, { once: true });
  try {
    if (context.signal.aborted) return { failure: 'cancelled', machine };
    startSent = true;
    const reply = await connection.request('test.start', params);
    if ('error' in reply) {
      if (reply.error.code !== 'closed' && reply.error.code !== 'timeout') {
        if (startedPromise) await startedPromise;
        return {
          failure: `${machine}: ${reply.error.code}: ${reply.error.message}`,
          machine,
          ...(reply.error.reason === 'capacity' ? { busy: true as const } : {}),
        };
      }
      if (startedPromise) await startedPromise;
      note(`${machine}: ${reply.error.message}; the run may have started there, so it does not run here`);
      return { exit: 1, machine, errorTail: formatTestErrorTail(reply.error.message) };
    }
    job = isJsonObject(reply.result) ? reply.result.job : undefined;
    connection.watch();
    if (cancelled) cancel();
    const exit = await exited;
    for (const stream of ['stdout', 'stderr'] as const) {
      const rest = decoders[stream].end();
      if (rest) {
        outputTail.push(rest, stream);
        context.output(stream, rest);
      }
    }
    if (!exit.started) {
      if (startedPromise) await startedPromise;
      return { failure: `${machine}: ${exit.error ?? 'the run did not start'}`, machine };
    }
    if (exit.confirmed) await notifyStarted();
    else if (startedPromise) await startedPromise;
    if (exit.error) {
      note(`${machine}: ${exit.error}`);
      return { exit: 1, machine, errorTail: outputTail.tail() ?? formatTestErrorTail(exit.error) };
    }
    const code = exit.signal
      ? 128 + (Object.entries(constants.signals).find(([name]) => name === exit.signal)?.[1] ?? 0)
      : (exit.code ?? 1);
    return {
      exit: code,
      machine,
      errorTail: code === 0 ? null : outputTail.tail(),
    };
  } finally {
    context.signal.removeEventListener('abort', cancel);
  }
}

interface TestExit {
  code: number | null;
  signal: string | null;
  started: boolean;
  confirmed: boolean;
  error?: string;
}
