import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  markClaimChildPending,
  processGroupAlive,
  releaseClaim,
  setClaimChild,
  tryAcquireClaim,
  type ClaimHandle,
} from '@stim-cli/core/ownership-claim';
import type {
  BuildProgressEvent,
  ErrorCode,
  ProtocolError,
  TestExitEvent,
  TestOfferResult,
  TestOutputEvent,
} from '@stim-cli/core/protocol';
import {
  isJsonObject,
  machineCapacity,
  sharedSccache,
  testSlotLimit,
  testWorkersSetting,
  tryAcquireBuildSlotClaim,
  tryAcquireTestSlotClaim,
} from '@stim-cli/core/state';
import { recordAreaUse } from '@stim-cli/server/build';
import { testSaturation } from '../../engine/test-slots.ts';
import { getExecutor, spawnWindowsJob } from '../../exec.ts';
import { captureProcessIdentity } from '../../process-identity.ts';
import { foreignDescendants } from './descendants.ts';
import { useAreaHome, validBuildPath, validRepo, type BuildHost, type BuildSession } from './host.ts';
import { jobLog, keepTail, type CancelReason } from './job-record.ts';

type Refusal = { error: ProtocolError };

const refusal = (code: ErrorCode, message: string, reason?: ProtocolError['reason']): Refusal => ({
  error: { code, message, ...(reason ? { reason } : {}) },
});

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const MANAGERS = new Set(['pnpm', 'yarn', 'bun', 'npm']);
const GROUP_POLL_MS = 200;

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === 'string');

interface Run {
  id: string;
  cancel: (reason: CancelReason) => void;
  done: Promise<void>;
}

export interface TestRunsOptions {
  host: BuildHost;
  session: BuildSession;
  client: string;
  /** The script and arguments that start the offload worker's modes. */
  worker: readonly string[];
  send: (event: TestOutputEvent | TestExitEvent | BuildProgressEvent) => void;
  /** Called once a run ends, for the action log. */
  finished?: (record: { repo: string; ok: boolean; error?: ProtocolError; durationMs: number }) => void;
}

// @ref LLP 0020#test-runs-on-a-worker -- one whole command under one of this machine's test slots
/**
 * Runs one client's test commands in its synced areas, one at a time per connection, each under one of this machine's
 * `concurrency.maxTests` slots, or of its build slots for a `stim build`, and its area's exclusive claim. The command leads the worker's process group; the claims
 * are released only once that group is empty.
 */
export class TestRuns {
  private run: Run | null = null;
  private closed = false;
  private readonly options: TestRunsOptions;

  constructor(options: TestRunsOptions) {
    this.options = options;
  }

  /** What keeps a run out now: `stopped` until a person acts, `busy` until a slot or the load frees. */
  room(building: boolean): { stopped: string | null; busy: string | null } {
    const { host } = this.options;
    if (!building) return { stopped: host.lowDisk(), busy: testSaturation() };
    const busy = host.busy();
    return { stopped: busy ? null : (host.capacity().declined ?? null), busy };
  }

  offer(params: unknown, area?: TestOfferResult['area']): { result: TestOfferResult } | Refusal {
    if (
      !isJsonObject(params) ||
      !validRepo(params.repo) ||
      (params.kind !== undefined && (typeof params.kind !== 'string' || !params.kind || params.kind.length > 32)) ||
      (params.runner !== undefined && params.runner !== 'cargo' && params.runner !== 'nextest') ||
      (params.slot !== undefined && params.slot !== 'build')
    )
      return refusal('bad-request', 'test.offer needs params.repo.');
    const env = this.options.host.environment();
    const missing =
      params.kind === 'rust'
        ? getExecutor().findExecutable('cargo', { env }) === null
          ? 'cargo not on PATH'
          : params.runner === 'nextest' && getExecutor().findExecutable('cargo-nextest', { env }) === null
            ? 'cargo-nextest not on PATH'
            : null
        : null;
    const room = this.room(params.slot === 'build');
    const stopped = missing ?? room.stopped;
    const busy = area === 'busy' || stopped ? null : room.busy;
    return {
      result: {
        ...(area ? { area } : {}),
        ...(area && busy ? { waits: true } : {}),
        ...(params.slot === 'build' ? { slot: 'build' } : {}),
        declined: stopped ?? busy,
      },
    };
  }

  cancel(params: unknown): { result: Record<string, never> } | Refusal {
    const id = isJsonObject(params) ? params.job : undefined;
    if (!this.run || this.run.id !== id) return refusal('bad-request', 'No such test run on this connection.');
    this.run.cancel('client-cancel');
    return { result: {} };
  }

  /** Cancels the running test, if any, and resolves once its claims are settled. */
  async close(reason: CancelReason): Promise<void> {
    this.closed = true;
    this.run?.cancel(reason);
    await this.run?.done;
  }

  start(params: unknown): { result: { job: string } } | Refusal {
    if (
      !isJsonObject(params) ||
      !validRepo(params.repo) ||
      typeof params.dir !== 'string' ||
      (params.dir !== '' && !validBuildPath(params.dir)) ||
      !strings(params.argv) ||
      params.argv.length === 0 ||
      !strings(params.extra) ||
      (params.script !== null && typeof params.script !== 'string') ||
      typeof params.manager !== 'string' ||
      !MANAGERS.has(params.manager) ||
      (params.kind !== undefined && (typeof params.kind !== 'string' || !params.kind || params.kind.length > 32)) ||
      (params.slot !== undefined && params.slot !== 'build')
    )
      return refusal(
        'bad-request',
        'test.start needs repo, a relative dir, a non-empty argv, extra words, the script or null, and its package manager.',
      );
    if (this.closed) return refusal('build-refused', 'This offload job is ending.');
    if (this.run) return refusal('bad-request', 'A test run is already running on this connection.');
    const manifest = this.options.session.syncedManifest(params.repo);
    if ('error' in manifest) return manifest;
    const building = params.slot === 'build';
    const noun = building ? 'build' : 'test run';
    const { stopped, busy } = this.room(building);
    if (stopped) return refusal('build-busy', `This machine declines the ${noun}: ${stopped}.`);
    if (busy) return refusal('build-busy', `This machine declines the ${noun}: ${busy}.`, 'capacity');
    const { host, client } = this.options;
    const repo = params.repo;
    const clientDir = host.clientDir(client);
    const area = join(clientDir, 'repos', repo);
    const id = randomUUID();
    let fixed: number;
    try {
      fixed = building ? 0 : testWorkersSetting();
    } catch (error) {
      return refusal('build-refused', errorMessage(error));
    }
    let claim: ClaimHandle;
    try {
      const attempt = tryAcquireClaim({
        root: `${area}.claims`,
        mode: 'exclusive',
        details: { client, repo, kind: building ? 'build' : 'test' },
        label: building ? 'build worker' : 'test worker',
      });
      if (!attempt.acquired) {
        if (attempt.pending) releaseClaim(attempt.pending);
        return refusal('build-busy', 'Another run of this repository is running on this machine.', 'capacity');
      }
      claim = attempt.acquired;
    } catch (error) {
      return refusal('build-refused', errorMessage(error));
    }
    const slots = building ? machineCapacity().maxBuilds : testSlotLimit().max;
    let slot: ClaimHandle | null = null;
    try {
      const takeSlot = building ? tryAcquireBuildSlotClaim : tryAcquireTestSlotClaim;
      const taken = slots > 0 ? takeSlot({ max: slots, details: { offloaded: true, client, repo, job: id } }) : null;
      if (slots > 0 && !taken) {
        releaseClaim(claim);
        return refusal(
          'build-busy',
          `This machine declines the ${noun}: all ${slots} ${building ? 'build' : 'test'} slots busy.`,
          'capacity',
        );
      }
      slot = taken?.claim ?? null;
      useAreaHome(area);
      recordAreaUse(area);
      markClaimChildPending(claim);
      if (slot) markClaimChildPending(slot);
    } catch (error) {
      if (slot) releaseClaim(slot);
      releaseClaim(claim);
      return refusal('build-refused', errorMessage(error));
    }
    const releaseClaims = () => [slot ? releaseClaim(slot) : true, releaseClaim(claim)].every(Boolean);
    let child: ChildProcess;
    let winJob: ReturnType<typeof spawnWindowsJob> = null;
    let sccacheDir: string;
    try {
      sccacheDir = sharedSccache();
      // @ref LLP 0020#what-the-first-version-leaves-out -- a test run takes no claim on the engine build it runs from
      if (process.platform === 'win32') {
        winJob = spawnWindowsJob(process.execPath, [...this.options.worker, 'test'], {
          cwd: area,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: host.workerEnvironment(clientDir, area),
        });
        if (!winJob) {
          releaseClaims();
          return refusal('build-refused', 'Cannot contain the Windows test worker in a Job Object.');
        }
        child = winJob.child;
      } else {
        child = getExecutor().spawn(process.execPath, [...this.options.worker, 'test'], {
          cwd: area,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: host.workerEnvironment(clientDir, area),
        });
      }
    } catch (error) {
      winJob?.cleanup();
      releaseClaims();
      return refusal('build-refused', errorMessage(error));
    }
    if (child.pid !== undefined) {
      const captured = captureProcessIdentity(child.pid);
      if (captured.ok) {
        const record = { pid: child.pid, processToken: captured.token };
        setClaimChild(claim, record);
        if (slot) setClaimChild(slot, record);
      }
    }
    child.stdin?.on('error', () => {});
    child.stdin?.end(
      JSON.stringify({
        area,
        blobs: join(clientDir, 'blobs'),
        sccacheDir,
        manifest,
        dir: params.dir,
        argv: params.argv,
        script: params.script,
        manager: params.manager,
        extra: params.extra,
        ...(params.kind !== undefined ? { kind: params.kind } : {}),
        ...(building ? { slot: 'build' } : {}),
        cores: availableParallelism(),
        slots,
        fixed,
      }),
    );
    this.run = this.watch(id, repo, child, releaseClaims, winJob);
    return { result: { job: id } };
  }

  private watch(
    id: string,
    repo: string,
    child: ChildProcess,
    releaseClaims: () => boolean,
    winJob: ReturnType<typeof spawnWindowsJob>,
  ): Run {
    const { send, host } = this.options;
    const started = Date.now();
    const pid = child.pid;
    const stderrTail = keepTail(child.stderr);
    let killTimer: NodeJS.Timeout | null = null;
    let stopped: CancelReason | null = null;
    let groupGone = false;
    let childExited = false;
    const foreign = pid === undefined || process.platform === 'win32' ? null : foreignDescendants(pid);
    const signalGroup = (signal: NodeJS.Signals) => {
      if (pid === undefined || groupGone) return;
      if (process.platform === 'win32') {
        if (childExited) return;
        if (winJob) {
          winJob.cancel();
          if (signal === 'SIGKILL') {
            try {
              child.kill('SIGKILL');
            } catch {}
          }
        } else {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
        return;
      }
      try {
        process.kill(-pid, signal);
      } catch {}
    };
    const stop = (signal: NodeJS.Signals) => {
      foreign?.find(!groupGone);
      signalGroup(signal);
      foreign?.signal(signal);
    };
    const cancel = (reason: CancelReason) => {
      if (killTimer) return;
      stopped = reason;
      stop('SIGTERM');
      const graceMs = winJob ? Math.max(host.limits.killGraceMs, winJob.drainBudgetMs) : host.limits.killGraceMs;
      killTimer = setTimeout(() => stop('SIGKILL'), graceMs);
      killTimer.unref();
    };
    const timeout = setTimeout(() => cancel('timeout'), host.limits.timeoutMs);
    let result: Record<string, unknown> | null = null;
    if (child.stdout)
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          return;
        }
        if (!isJsonObject(value)) return;
        // @ref LLP 0020#what-the-first-version-leaves-out -- output is sent without waiting for the client to read it
        if (value.type === 'output' && (value.stream === 'stdout' || value.stream === 'stderr'))
          send({ event: 'test.output', job: id, stream: value.stream, data: String(value.data) });
        else if (value.type === 'phase' && typeof value.phase === 'string' && typeof value.msg === 'string')
          send({ event: 'build.progress', job: id, phase: value.phase, msg: value.msg });
        else if (value.type === 'result') result = value;
      });
    const done = new Promise<void>((resolve) => {
      child.on('error', () => {});
      child.on('exit', () => {
        childExited = true;
      });
      child.on('close', async (code, signal) => {
        childExited = true;
        clearTimeout(timeout);
        jobLog.log('test.job.exit', { job: id, code, signal, stderrTail: stderrTail() });
        const settled = () => {
          groupGone ||= pid === undefined || (winJob ? winJob.drained() : !processGroupAlive(pid));
          return groupGone && (stopped === null || !foreign || foreign.gone());
        };
        if (winJob) {
          if (killTimer) clearTimeout(killTimer);
          groupGone = winJob.drained();
        } else {
          if (!settled()) cancel('group-outlived-worker');
          const deadline = Date.now() + 2 * host.limits.killGraceMs;
          while (!settled() && Date.now() < deadline) await new Promise((wake) => setTimeout(wake, GROUP_POLL_MS));
          if (killTimer) clearTimeout(killTimer);
        }
        const released = settled() && !(stopped !== null && foreign?.unknown) && releaseClaims();
        winJob?.cleanup();
        const ran: Record<string, unknown> | null = result;
        const refused = ran?.ok === false && typeof ran.code === 'string';
        const exit: TestExitEvent =
          ran?.ok === true
            ? {
                event: 'test.exit',
                job: id,
                code: typeof ran.code === 'number' ? ran.code : null,
                signal: typeof ran.signal === 'string' ? ran.signal : null,
                started: true,
              }
            : {
                event: 'test.exit',
                job: id,
                code: null,
                signal: null,
                started: !refused,
                error: refused
                  ? { code: String(ran.code), message: String(ran.message) }
                  : stopped
                    ? { code: 'cancelled', message: `The test run was stopped (${stopped}).` }
                    : { code: 'worker-exited', message: 'The test worker exited without a result.' },
              };
        if (!released)
          exit.error = {
            code: 'cleanup-unresolved',
            message:
              'Processes the test command started still run on the worker, so its slot and area stay held until they exit.',
          };
        send(exit);
        this.options.finished?.({
          repo,
          ok: exit.code === 0 && !exit.error,
          ...(exit.error
            ? { error: { code: 'build-refused', message: `${exit.error.code}: ${exit.error.message}` } }
            : {}),
          durationMs: Date.now() - started,
        });
        if (this.run?.id === id) this.run = null;
        resolve();
      });
    });
    return { id, cancel, done };
  }
}
