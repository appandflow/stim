import type { Readable, Writable } from 'node:stream';
import { JobFrameReader, jobFrame } from '@stim-cli/core/noise-session';
import { OFFLOAD_JOB_METHODS, type OffloadJobKind, type ProtocolError } from '@stim-cli/core/protocol';
import { checkStorage, isJsonObject, StorageUnavailableError } from '@stim-cli/core/state';
import { appendAudit, type BuildLimits } from '@stim-cli/server/build';
import { buildSlotPlace } from '../../engine/build-slots.ts';
import type { SlotPlace } from '../../engine/slot-queue.ts';
import { testSlotPlace } from '../../engine/test-slots.ts';
import { areaQueue } from './area-queue.ts';
import { BuildHost, validRepo } from './host.ts';
import type { CancelReason } from './job-record.ts';
import { TestRuns } from './test-host.ts';

/** What stimd tells an offload job in `STIM_JOB_SPEC`: the client it serves and the worker's build limits. */
export interface OffloadJobSpec {
  approval?: string;
  repo?: string;
  client: string;
  clientName: string;
  limits?: Partial<BuildLimits>;
}

/** The exit code that tells stimd the client sent a message the job refuses, so it closes with 4400. */
export const JOB_BAD_REQUEST = 64;

type Answer = { result: unknown } | { error: ProtocolError };

const unknownMethod = (method: string): Answer => ({
  error: { code: 'unknown-method', message: `Unknown method ${method}.` },
});

/**
 * Serves one client's offload methods over stdin and stdout, one Noise message per frame, until stdin ends or SIGTERM:
 * `offload-build` the `build.*` methods of {@link OFFLOAD_JOB_METHODS}, `offload-probe` only `build.offer`, and
 * `offload-test` `build.sync` and the `test.*` methods. `worker` is the
 * script and arguments that start the offload worker's modes. Resolves the exit code.
 */
export async function serveOffloadJob(
  kind: OffloadJobKind,
  spec: OffloadJobSpec,
  input: Readable,
  output: Writable,
  stop: AbortSignal,
  worker: readonly string[],
): Promise<number> {
  const host = new BuildHost({
    worker: worker[0]!,
    workerArgs: worker.slice(1),
    env: process.env,
    limits: spec.limits,
    finished: ({ client, repo, ok, error, durationMs }) =>
      appendAudit({
        at: new Date().toISOString(),
        device: { id: spec.approval ?? client, name: spec.clientName },
        action: 'build',
        workspace: repo,
        ok,
        ...(error ? { error } : {}),
        durationMs,
      }),
  });
  let open = true;
  const write = (data: Buffer, binary: boolean) => {
    if (open) output.write(jobFrame(data, binary));
  };
  const send = (message: unknown) => write(Buffer.from(JSON.stringify(message)), false);
  const socket = {
    OPEN: 1,
    get readyState() {
      return open ? 1 : 3;
    },
    get bufferedAmount() {
      return output.writableLength;
    },
    send: (data: Buffer, options: { binary: boolean }) => write(data, options.binary),
  };
  const session = host.session(spec.client, socket, send);
  const tests =
    kind === 'offload-test'
      ? new TestRuns({
          host,
          session,
          client: spec.client,
          worker,
          send,
          finished: ({ repo, ok, error, durationMs }) =>
            appendAudit({
              at: new Date().toISOString(),
              device: { id: spec.approval ?? spec.client, name: spec.clientName },
              action: 'test',
              workspace: repo,
              ok,
              ...(error ? { error } : {}),
              durationMs,
            }),
        })
      : null;
  let admission: ReturnType<typeof areaQueue> | undefined;
  let building = !tests;
  let place: SlotPlace | undefined;
  const leaveQueues = () => {
    place?.close();
    admission?.close();
  };
  const answer = async (method: string, params: unknown): Promise<Answer> => {
    const problem = method === 'build.start' || method === 'test.start' ? await checkStorage({ fresh: true }) : null;
    if (problem) throw new StorageUnavailableError(problem);
    if (
      kind !== 'offload-probe' &&
      spec.approval !== spec.client &&
      validRepo(spec.repo) &&
      isJsonObject(params) &&
      params.repo === spec.repo &&
      (method === 'area.wait' || method === (tests ? 'test.offer' : 'build.offer'))
    ) {
      try {
        if (!admission) {
          const storage = await checkStorage();
          if (storage) throw new StorageUnavailableError(storage);
          building = !tests || params.slot === 'build';
          admission = areaQueue(host.clientDir(spec.client), spec.repo, building ? 'build' : 'test');
          place = (building ? buildSlotPlace : testSlotPlace)(spec.clientName);
        }
        if (method === 'area.wait') {
          const turn = admission.poll(
            params.slot === true,
            () => place?.poll() ?? (tests ? tests.room(building).busy : host.busy()),
          );
          if ('waiting' in turn) return { result: turn };
          leaveQueues();
          const message = `This machine has no room now: ${turn.refused}.`;
          return { error: { code: 'build-busy', message, reason: 'capacity' } };
        }
        return tests
          ? tests.offer(params, admission.offer())
          : await host.offer(spec.client, params, session.signal, admission.offer);
      } catch (error) {
        return { error: { code: 'build-refused', message: String(error) } };
      }
    }
    if (method === 'area.wait') return unknownMethod(method);
    if (tests) {
      if (method === 'build.sync') return session.sync(params);
      if (method === 'test.offer') return tests.offer(params);
      if (method === 'test.start') return tests.start(params);
      if (method === 'test.cancel') return tests.cancel(params);
      return unknownMethod(method);
    }
    if (method === 'build.offer') return host.offer(spec.client, params, session.signal);
    if (
      kind === 'offload-probe' ||
      method.startsWith('test.') ||
      !(OFFLOAD_JOB_METHODS as readonly string[]).includes(method)
    )
      return unknownMethod(method);
    if (method === 'build.sync') return session.sync(params);
    if (method === 'build.fingerprint') return session.fingerprint(params);
    if (method === 'build.start') return session.start(params);
    if (method === 'build.cancel') return session.cancel(params);
    if (method === 'build.attach') return session.attach(params);
    if (method === 'build.cached-artifact') return session.cachedArtifact(params);
    return session.artifact(params);
  };
  let code = 0;
  let reason: CancelReason = 'connection-closed';
  const ended = new Promise<void>((resolve) => {
    const reader = new JobFrameReader();
    let queue = Promise.resolve();
    const end = (exit: number, why: CancelReason = exit === JOB_BAD_REQUEST ? 'bad-request' : 'connection-closed') => {
      if (!open) return;
      code = exit;
      reason = stop.aborted ? 'job-stopped' : why;
      open = false;
      input.off('data', onData);
      resolve();
    };
    const handle = async (data: Buffer, binary: boolean) => {
      if (!open) return;
      if (binary) {
        const refused = session.blob(data);
        if (refused) {
          console.error(`stim offload job: ${refused}`);
          end(JOB_BAD_REQUEST);
        }
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        message = null;
      }
      if (!isJsonObject(message) || typeof message.method !== 'string') return end(JOB_BAD_REQUEST);
      const { id, method, params } = message;
      const reply = await answer(method, params).catch((error: unknown): Answer => {
        if (!(error instanceof StorageUnavailableError)) throw error;
        return { error: { code: 'build-refused', message: `This machine cannot start it. ${error.message}` } };
      });
      if (method === 'build.start' || method === 'test.start') leaveQueues();
      send('error' in reply ? { id, error: reply.error } : { id, result: reply.result });
    };
    const onData = (chunk: Buffer) => {
      let frames;
      try {
        frames = reader.push(chunk);
      } catch {
        return end(JOB_BAD_REQUEST);
      }
      for (const frame of frames)
        queue = queue.then(() => handle(frame.data, frame.binary)).catch(() => end(1, 'job-error'));
    };
    input.on('data', onData);
    input.once('end', () => void queue.then(() => end(0)));
    input.once('error', () => end(0));
    stop.addEventListener('abort', () => end(0, 'job-stopped'), { once: true });
  });
  await ended;
  leaveQueues();
  await tests?.close(reason);
  session.close(reason);
  await host.close(reason);
  return code;
}
