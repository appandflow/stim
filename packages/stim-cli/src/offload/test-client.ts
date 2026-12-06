import { constants } from 'node:os';
import { sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { StimContext } from '@stim-cli/core';
import type { TestStartParams } from '@stim-cli/core/protocol';
import { isJsonObject, placementWord, readBuildMachines, type BuildMachineCredential } from '@stim-cli/core/state';
import { configuredMachines } from '../device-host/machines.ts';
import { operationState } from '../engine/operation-state.ts';
import { reportSignal } from '../report-runtime.ts';
import { resolveEndpoint } from './build-machines.ts';
import {
  BuildConnection,
  CONNECT_TIMEOUT_MS,
  OFFER_TIMEOUT_MS,
  remotePhaseText,
  repoIdentity,
  syncSource,
  type RepoIdentity,
} from './client.ts';
import { testSyncPlan } from './signing-files.ts';

/**
 * Where `stim test` runs. `selected` is a placement word or a machine name. `nested` and `services` are why a run must
 * stay here: it runs inside another stim test run, or its workspace runs services whose env only this machine has.
 * `saturation` is why this machine counts as loaded, or null; only `auto` reads it.
 */
export function testPlacement({
  selected,
  nested,
  services,
  saturation,
}: {
  selected: string;
  nested: boolean;
  services: boolean;
  saturation: string | null;
}):
  | { where: 'local'; note: string | null }
  | { where: 'remote'; fallback: boolean; note: string | null }
  | { where: 'refused'; message: string } {
  const word = placementWord(selected);
  if (word === 'local' || (word === 'auto' && !saturation)) return { where: 'local', note: null };
  const forced = word === null || word === 'remote-only';
  const here = nested
    ? 'it runs inside another stim test run'
    : services
      ? "this workspace's services give it env only this machine has"
      : null;
  if (here)
    return forced
      ? { where: 'refused', message: `--remote-test ${selected} cannot run this test elsewhere: ${here}` }
      : { where: 'local', note: `running here: ${here}` };
  return {
    where: 'remote',
    fallback: !forced,
    note: word === 'auto' ? `this machine is loaded (${saturation}); looking for a remote machine` : null,
  };
}

/** The machines a remote test run asks, in `remote.machines` order: each credential that pins the machine's key. */
function testMachines(selected: string): Array<BuildMachineCredential & { serverKey: string }> {
  const pinned = readBuildMachines().flatMap((each) =>
    each.serverKey ? [{ ...each, serverKey: each.serverKey }] : [],
  );
  const entries = placementWord(selected) === null ? [selected] : (configuredMachines() ?? []);
  return entries.flatMap((entry) => pinned.filter((each) => each.machine === entry));
}

type Opened = { connection: BuildConnection; machine: string } | { failure: string };

async function openTestJob(
  credential: BuildMachineCredential & { serverKey: string },
  identity: RepoIdentity,
  signal: AbortSignal | undefined,
): Promise<Opened> {
  const machine = credential.machine;
  const target = await resolveEndpoint(credential, undefined, signal);
  if (typeof target === 'string') return { failure: `${machine}: ${target}` };
  const connection = await BuildConnection.open(target, credential.serverKey, CONNECT_TIMEOUT_MS, 'test', signal);
  if (!(connection instanceof BuildConnection)) return { failure: `${machine}: ${connection.failure}` };
  const started = await connection.startJob('offload-test', identity.repo, false);
  if (started) {
    connection.close();
    return { failure: `${machine}: ${started.failure}` };
  }
  const offer = await connection.request('test.offer', { repo: identity.repo }, OFFER_TIMEOUT_MS);
  const declined =
    'error' in offer
      ? `${offer.error.code}: ${offer.error.message}`
      : isJsonObject(offer.result) && typeof offer.result.declined === 'string'
        ? offer.result.declined
        : null;
  if (declined) {
    connection.close();
    return { failure: `${machine}: ${declined}` };
  }
  return { connection, machine };
}

/** The run `stim test` resolved, with `dir` the directory on this machine it runs in. */
export type RemoteTestRun = Omit<TestStartParams, 'repo'>;

/**
 * Runs `run` on the first machine `selected` names that takes it, after syncing the repository there, and relays its
 * output; `lead` is noted first when there is a machine to ask. Resolves the exit code once the command ran there, or
 * why no machine started it, with `unpaired` when none was paired, so the caller may run it here instead. A
 * cancellation of `context` stops the remote run and waits for its exit.
 */
// @ref LLP 0020#test-runs-on-a-worker -- never rerun here once the command started remotely
export async function runRemoteTest(
  context: StimContext,
  selected: string,
  run: RemoteTestRun,
  note: (text: string) => void,
  lead: string | null,
): Promise<{ exit: number } | { failure: string; unpaired?: true }> {
  const signal = reportSignal(context);
  const machines = testMachines(selected);
  if (!machines.length)
    return {
      failure:
        placementWord(selected) === null
          ? `${selected} is not a paired machine`
          : 'no machine in remote.machines is paired with this one',
      unpaired: true,
    };
  if (lead) note(lead);
  let identity: RepoIdentity;
  try {
    identity = repoIdentity(run.dir);
  } catch {
    return { failure: `${run.dir} is not in a git repository, which a remote test run syncs` };
  }
  const failures: string[] = [];
  let opened: Extract<Opened, { connection: BuildConnection }> | null = null;
  for (const credential of machines) {
    if (context.signal.aborted) return { failure: 'cancelled' };
    const attempt = await openTestJob(credential, identity, signal);
    if ('failure' in attempt) failures.push(attempt.failure);
    else {
      opened = attempt;
      break;
    }
  }
  if (!opened) return { failure: failures.join('; ') };
  const { connection, machine } = opened;
  note(`running on ${machine}`);
  note(
    `gitignored files, such as build output and .env, stay on this machine; run with --remote-test local when the tests need them`,
  );
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  let settle!: (exit: { code: number | null; signal: string | null; error?: string }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null; error?: string }>(
    (resolve) => (settle = resolve),
  );
  connection.onProgress((event) => {
    if (typeof event.phase === 'string' && typeof event.msg === 'string')
      note(remotePhaseText(event.phase, event.msg, machine));
    else if (event.outcome?.ok === false)
      settle({ code: null, signal: null, error: `the connection ended: ${String(event.outcome.message)}` });
  });
  const synced = await syncSource(connection, identity, () => {}, undefined, signal, [], testSyncPlan);
  if ('failure' in synced) {
    connection.close();
    return { failure: `${machine}: ${synced.failure}` };
  }
  connection.onEvent((event) => {
    if (event.event === 'test.output' && (event.stream === 'stdout' || event.stream === 'stderr'))
      context.output(event.stream, decoders[event.stream].write(Buffer.from(String(event.data), 'base64')));
    else if (event.event === 'test.exit') {
      const error = isJsonObject(event.error)
        ? `${String(event.error.code)}: ${String(event.error.message)}`
        : undefined;
      settle({
        code: typeof event.code === 'number' ? event.code : null,
        signal: typeof event.signal === 'string' ? event.signal : null,
        ...(error ? { error } : {}),
      });
    }
  });
  const params: TestStartParams = {
    repo: identity.repo,
    dir: identity.project.split(sep).join('/'),
    argv: run.argv,
    script: run.script,
    manager: run.manager,
    extra: run.extra,
  };
  const reply = await connection.request('test.start', params);
  if ('error' in reply || !isJsonObject(reply.result) || typeof reply.result.job !== 'string') {
    connection.close();
    return { failure: `${machine}: ${'error' in reply ? `${reply.error.code}: ${reply.error.message}` : 'no job'}` };
  }
  const job = reply.result.job;
  connection.watch();
  const state = operationState(context);
  const cancel = () => {
    state.handled = true;
    state.draining = true;
    void connection.request('test.cancel', { job });
  };
  context.signal.addEventListener('abort', cancel, { once: true });
  if (context.signal.aborted) cancel();
  try {
    const exit = await exited;
    for (const stream of ['stdout', 'stderr'] as const) {
      const rest = decoders[stream].end();
      if (rest) context.output(stream, rest);
    }
    if (exit.error) {
      note(`${machine}: ${exit.error}`);
      return { exit: 1 };
    }
    return {
      exit: exit.signal
        ? 128 + (Object.entries(constants.signals).find(([name]) => name === exit.signal)?.[1] ?? 0)
        : (exit.code ?? 1),
    };
  } finally {
    context.signal.removeEventListener('abort', cancel);
    connection.close();
  }
}
