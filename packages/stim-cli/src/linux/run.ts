import { readdirSync } from 'node:fs';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import { readLinuxRecord } from '@stim-cli/core/state';
import { getExecutor } from '../exec.ts';
import { isLinuxSharedLibrary } from '../integrations/linux-project.ts';
import { createNdjsonWriter, logLines } from '../ndjson.ts';
import {
  clearClaimChild,
  markClaimChildPending,
  processGroupAlive,
  releaseClaim,
  tryAcquireClaim,
} from '../ownership-claim.ts';
import { waitForGroupExit } from '../process-group-exit.ts';
import {
  childExitedWithin,
  inspectProcessIdentity,
  sameProcessRecord,
  waitForProcessExit,
} from '../process-identity.ts';
import { linuxDisplayHint, linuxLogFile, linuxProcess, linuxRuntimeClaim, updateLinuxRecord } from './state.ts';

function signalTarget(targetPid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(targetPid, sig);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

function buildLinuxAppEnv(appDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  try {
    const hasSharedLibs = readdirSync(appDir).some((entry) => isLinuxSharedLibrary(entry));
    if (hasSharedLibs) {
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${appDir}:${env.LD_LIBRARY_PATH}` : appDir;
    }
  } catch {}
  return env;
}

export async function runLinuxSupervisor(root: string, launchId: string): Promise<void> {
  const record = readLinuxRecord(root);
  if (!record || record.launchId !== launchId || record.build.state !== 'ok') {
    throw new Error('The Linux launch record changed before its supervisor started.');
  }
  const owner = linuxProcess(process.pid);
  const attempt = tryAcquireClaim({ root: linuxRuntimeClaim(root), mode: 'exclusive', label: 'Linux app' });
  if (attempt.pending) releaseClaim(attempt.pending);
  const claim = attempt.acquired;
  if (!claim) {
    throw new Error(`The Linux runtime is already held at ${attempt.held?.path ?? linuxRuntimeClaim(root)}.`);
  }
  const writer = createNdjsonWriter(linuxLogFile(root), {
    maxBytes: LOG_ROTATE_BYTES,
    ...(record.runId ? { fields: { runId: record.runId } } : {}),
  });
  let app: ReturnType<typeof linuxProcess> | undefined;
  let childPid: number | undefined;
  let stopping = false;
  let drainPromise: Promise<void> | undefined;
  let spawned = false;
  let childExited = false;
  let accepted = false;
  let cleanupStdio: (() => void) | undefined;
  const graceAbort = new AbortController();

  const drainOwnedGroup = (): Promise<void> => {
    if (drainPromise) return drainPromise;
    const targetPid = app?.pid ?? childPid;
    if (targetPid === undefined) return Promise.resolve();
    drainPromise = (async () => {
      for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
        const status = app ? inspectProcessIdentity(app) : childExited ? 'gone' : 'same';
        const appLive = status === 'same';
        const groupLive = status !== 'different' && status !== 'unknown' && processGroupAlive(targetPid);
        if (!appLive && !groupLive) return;
        if (groupLive) signalTarget(-targetPid, sig);
        else if (appLive) signalTarget(targetPid, sig);
        const appDone =
          !appLive || (app ? await waitForProcessExit(app, 5000) : await waitForGroupExit(targetPid, 5000));
        const groupDone = appDone && (await waitForGroupExit(targetPid, 5000));
        if (appDone && groupDone) return;
      }
    })();
    return drainPromise;
  };
  const stop = (): Promise<void> => {
    stopping = true;
    graceAbort.abort();
    return drainOwnedGroup();
  };
  const drainAfterLeaderExit = async (): Promise<void> => {
    if (drainPromise) {
      await drainPromise;
      return;
    }
    if (childPid === undefined || !processGroupAlive(childPid)) return;
    await waitForGroupExit(childPid, 1000, graceAbort.signal);
    if (drainPromise) {
      await drainPromise;
      return;
    }
    if (processGroupAlive(childPid)) await drainOwnedGroup();
  };
  const onSignal = () => {
    void stop();
  };
  const disconnected = () => {
    if (!accepted) void stop();
  };
  const accept = (message: unknown) => {
    if (message !== 'linux-accept' || stopping) return;
    accepted = true;
    process.send?.('linux-accepted', () => {});
  };
  process.on('disconnect', disconnected);
  try {
    if (
      !record.supervisor ||
      !sameProcessRecord(readLinuxRecord(root)?.supervisor, record.supervisor) ||
      !updateLinuxRecord(root, record.supervisor, { supervisor: owner })
    ) {
      throw new Error('The Linux launch owner changed.');
    }
    if (stopping || !process.connected) throw new Error('The Linux launcher disconnected before startup.');
    // @ref LLP 0007#a-null-child-is-never-recovered-within-one-boot -- keep runtime claim child pending until process-group drain is confirmed
    markClaimChildPending(claim);
    const child = getExecutor().spawn(record.executable, record.arguments, {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildLinuxAppEnv(record.appDir),
    });
    spawned = child.pid !== undefined;
    childPid = child.pid;
    const stdioStreams = [child.stdout, child.stderr].filter(
      (stream): stream is NonNullable<typeof child.stdout> => stream !== null,
    );
    const log = (level: string, msg: string, event?: string) =>
      writer.write({ src: 'client', platform: 'linux', launchId, level, msg, event });
    if (child.stdout) logLines(child.stdout, (line) => log('info', line));
    if (child.stderr) logLines(child.stderr, (line) => log('warn', line));
    const streamDone = stdioStreams.map(
      (stream) =>
        new Promise<void>((resolve) => {
          stream.on('error', () => {});
          if (stream.destroyed || stream.readableEnded) {
            resolve();
            return;
          }
          const done = () => {
            stream.off('end', done);
            stream.off('close', done);
            stream.off('error', done);
            resolve();
          };
          stream.once('end', done);
          stream.once('close', done);
          stream.once('error', done);
        }),
    );
    const destroyStdio = () => {
      for (const stream of stdioStreams) {
        if (!stream.destroyed) stream.destroy();
      }
    };
    cleanupStdio = destroyStdio;
    const flushStdio = async (timeoutMs = 250): Promise<void> => {
      if (streamDone.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(streamDone),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref();
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
      destroyStdio();
    };
    const exited = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => {
        childExited = true;
        resolve();
      });
    });
    const logExit = (wasStopping: boolean) => {
      const failed = !wasStopping && child.exitCode !== 0;
      log(
        failed ? 'error' : 'info',
        `Exited ${record.product} (${child.exitCode ?? child.signalCode ?? 'unknown'}).${failed ? linuxDisplayHint(process.env) : ''}`,
        failed ? 'linux_app_crash' : undefined,
      );
    };
    const finishAfterLeaderExit = async (wasStopping: boolean): Promise<void> => {
      await drainAfterLeaderExit();
      await flushStdio();
      logExit(wasStopping);
    };
    if (!child.pid) {
      await exited;
      throw new Error('The Linux app did not start.');
    }
    try {
      app = linuxProcess(child.pid);
    } catch (error) {
      if (!(await childExitedWithin(child))) throw error;
      await exited;
      await finishAfterLeaderExit(stopping);
      return;
    }
    if (stopping) {
      await drainOwnedGroup();
      await exited;
      await flushStdio();
      logExit(true);
      return;
    }
    if (!updateLinuxRecord(root, owner, { app })) {
      await stop();
      throw new Error('The Linux launch owner changed.');
    }
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    process.on('message', accept);
    log('info', `Started ${record.product} (pid ${app.pid}).`);
    // Node reports a closed IPC channel through the send callback instead of an unhandled error.
    process.send?.('linux-registered', () => {});
    try {
      await exited;
      const wasStopping = stopping;
      await finishAfterLeaderExit(wasStopping);
    } finally {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }
  } finally {
    process.off('disconnect', disconnected);
    process.off('message', accept);
    if (drainPromise) {
      try {
        await drainPromise;
      } catch {}
    }
    cleanupStdio?.();
    const groupDrained = childPid === undefined || !processGroupAlive(childPid);
    const appGone = !app || ['gone', 'different'].includes(inspectProcessIdentity(app));
    const gone = !spawned || ((childExited || appGone) && groupDrained);
    if (gone) {
      updateLinuxRecord(root, owner, { app: undefined, supervisor: undefined });
      clearClaimChild(claim);
      releaseClaim(claim);
    } else {
      try {
        markClaimChildPending(claim);
      } catch {}
    }
    writer.close();
  }
}

if (
  process.argv[1]?.endsWith('/linux-run.mjs') ||
  process.argv[1]?.endsWith('\\linux-run.mjs') ||
  process.argv[1]?.endsWith('/linux/run.ts') ||
  process.argv[1]?.endsWith('\\linux\\run.ts')
) {
  const [root, launchId] = process.argv.slice(2);
  if (!root || !launchId) throw new Error('linux-run needs a workspace and launch identity.');
  await runLinuxSupervisor(root, launchId);
}
