import { readFileSync, rmSync } from 'node:fs';
import { LOG_ROTATE_BYTES } from '@stim-cli/core';
import { readWindowsRecord } from '@stim-cli/core/state';
import { getExecutor, spawnWindowsJob } from '../exec.ts';
import { createNdjsonWriter, logLines } from '../ndjson.ts';
import {
  clearClaimChild,
  markClaimChildPending,
  releaseClaim,
  setClaimChild,
  tryAcquireClaim,
} from '../ownership-claim.ts';
import {
  childExitedWithin,
  inspectProcessIdentity,
  sameProcessRecord,
  waitForProcessExit,
} from '../process-identity.ts';
import {
  windowsLogFile,
  windowsProcess,
  windowsRuntimeClaim,
  windowsStopRequestFile,
  updateWindowsRecord,
} from './state.ts';

export async function runWindowsSupervisor(root: string, launchId: string): Promise<void> {
  const record = readWindowsRecord(root);
  if (!record || record.launchId !== launchId || record.build.state !== 'ok') {
    throw new Error('The Windows launch record changed before its supervisor started.');
  }
  const owner = windowsProcess(process.pid);
  const attempt = tryAcquireClaim({ root: windowsRuntimeClaim(root), mode: 'exclusive', label: 'Windows app' });
  if (attempt.pending) releaseClaim(attempt.pending);
  const claim = attempt.acquired;
  if (!claim)
    throw new Error(`The Windows runtime is already held at ${attempt.held?.path ?? windowsRuntimeClaim(root)}.`);
  const writer = createNdjsonWriter(windowsLogFile(root), {
    maxBytes: LOG_ROTATE_BYTES,
    ...(record.runId ? { fields: { runId: record.runId } } : {}),
  });
  let app: ReturnType<typeof windowsProcess> | undefined;
  let winJob: ReturnType<typeof spawnWindowsJob> = null;
  let stopping = false;
  let spawned = false;
  let childExited = false;
  let accepted = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (winJob) {
      winJob.cancel();
      if (app && (await waitForProcessExit(app, winJob.drainBudgetMs))) return;
    }
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (!app || inspectProcessIdentity(app) !== 'same') return;
      try {
        process.kill(app.pid, signal);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return;
        throw error;
      }
      if (await waitForProcessExit(app, 5000)) return;
    }
  };
  const disconnected = () => {
    if (!accepted) void stop();
  };
  const accept = (message: unknown) => {
    if (message !== 'windows-accept' || stopping) return;
    accepted = true;
    process.send?.('windows-accepted', () => {});
  };
  process.on('disconnect', disconnected);
  try {
    if (
      !record.supervisor ||
      !sameProcessRecord(readWindowsRecord(root)?.supervisor, record.supervisor) ||
      !updateWindowsRecord(root, record.supervisor, { supervisor: owner })
    ) {
      throw new Error('The Windows launch owner changed.');
    }
    if (stopping || !process.connected) throw new Error('The Windows launcher disconnected before startup.');
    markClaimChildPending(claim);
    const spawnOpts: { cwd: string; stdio: ['ignore', 'pipe', 'pipe']; env: NodeJS.ProcessEnv } = {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    };
    winJob = spawnWindowsJob(record.executable, record.arguments, spawnOpts);
    const child = winJob ? winJob.child : getExecutor().spawn(record.executable, record.arguments, spawnOpts);
    spawned = child.pid !== undefined;
    const ended = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => {
        childExited = true;
        resolve();
      });
    });
    const log = (level: string, msg: string, event?: string) =>
      writer.write({ src: 'client', platform: 'windows', launchId, level, msg, event });
    if (child.stdout) logLines(child.stdout, (line) => log('info', line));
    if (child.stderr) logLines(child.stderr, (line) => log('warn', line));
    const logExit = () => {
      const failed = !stopping && child.exitCode !== 0;
      log(
        failed ? 'error' : 'info',
        `Exited ${record.product} (${child.exitCode ?? child.signalCode ?? 'unknown'}).`,
        failed ? 'windows_app_crash' : undefined,
      );
    };
    if (!child.pid) {
      await ended;
      throw new Error('The Windows app did not start.');
    }
    try {
      app = windowsProcess(child.pid);
    } catch (error) {
      if (!(await childExitedWithin(child))) throw error;
      await ended;
      logExit();
      return;
    }
    setClaimChild(claim, app);
    if (!updateWindowsRecord(root, owner, { app })) {
      if (winJob) winJob.cancel();
      else if (inspectProcessIdentity(app) === 'same') process.kill(app.pid, 'SIGTERM');
      throw new Error('The Windows launch owner changed.');
    }
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    process.on('message', accept);
    // On Windows process.kill(pid, 'SIGTERM') terminates Node without running signal handlers,
    // so stim stop writes a launch-scoped stop-request file to trigger cooperative Job Object drain.
    const stopFile = windowsStopRequestFile(root);
    const stopPoll = setInterval(() => {
      try {
        if (readFileSync(stopFile, 'utf8').trim() === launchId) {
          rmSync(stopFile, { force: true });
          void stop();
        }
      } catch {}
    }, 100);
    stopPoll.unref();
    log('info', `Started ${record.product} (pid ${app.pid}).`);
    process.send?.('windows-registered', () => {});
    try {
      await ended;
    } finally {
      clearInterval(stopPoll);
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
    logExit();
    updateWindowsRecord(root, owner, { app: undefined, supervisor: undefined });
  } finally {
    process.off('disconnect', disconnected);
    process.off('message', accept);
    const jobClear = !winJob || winJob.drained();
    const gone =
      !spawned ||
      (childExited && jobClear) ||
      (app && ['gone', 'different'].includes(inspectProcessIdentity(app)) && jobClear);
    if (gone) {
      clearClaimChild(claim);
      releaseClaim(claim);
    }
    winJob?.cleanup();
    writer.close();
  }
}

if (
  process.argv[1]?.endsWith('/windows-run.mjs') ||
  process.argv[1]?.endsWith('\\windows-run.mjs') ||
  process.argv[1]?.endsWith('/windows/run.ts') ||
  process.argv[1]?.endsWith('\\windows\\run.ts')
) {
  const [root, launchId] = process.argv.slice(2);
  if (!root || !launchId) throw new Error('windows-run needs a workspace and launch identity.');
  await runWindowsSupervisor(root, launchId);
}
