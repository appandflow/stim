import type { ChildProcess } from 'node:child_process';
import { readMacosRecord, type MacosAppRecord } from '@stim-cli/core/state';
import { cancellableSleep } from '../cancellation.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { getExecutor } from '../exec.ts';
import { inspectProcessIdentity } from '../process-identity.ts';

export function waitForMacosRegistration(
  root: string,
  launchId: string,
  child: ChildProcess,
  deadline: number,
  beforeAccept: (record: MacosAppRecord) => void = () => {},
): Promise<MacosAppRecord | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let accepting = false;
    let accepted = false;
    let repairTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (record: MacosAppRecord | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(repairTimer);
      clearTimeout(deadlineTimer);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
      child.removeListener('message', onMessage);
      child.removeListener('disconnect', check);
      if (child.connected) child.disconnect();
      if (error) reject(error);
      else resolve(record);
    };
    const check = () => {
      if (settled) return;
      if (Date.now() >= deadline) return finish(null);
      const current = readMacosRecord(root);
      if (
        current?.launchId === launchId &&
        current.app &&
        current.supervisor &&
        inspectProcessIdentity(current.app) === 'same' &&
        inspectProcessIdentity(current.supervisor) === 'same'
      ) {
        if (accepted) return finish(current);
        if (!child.connected) return finish(null);
        if (accepting) return;
        accepting = true;
        try {
          beforeAccept(current);
          child.send('macos-accept', (error) => {
            if (error) finish(null, error);
          });
        } catch (error) {
          finish(null, error instanceof Error ? error : new Error(String(error)));
        }
      } else if (child.exitCode !== null || child.signalCode !== null) finish(null);
    };
    const onExit = () => {
      check();
      finish(null);
    };
    const onError = (error: Error) => finish(null, error);
    const onMessage = (message: unknown) => {
      if (message === 'macos-registered') check();
      else if (message === 'macos-accepted' && accepting) {
        accepted = true;
        check();
      }
    };
    const repair = () => {
      check();
      if (!settled) repairTimer = setTimeout(repair, 1000);
    };
    child.once('exit', onExit);
    child.once('error', onError);
    child.on('message', onMessage);
    child.once('disconnect', check);
    deadlineTimer = setTimeout(() => finish(null), Math.max(0, deadline - Date.now()));
    check();
    if (!settled) repairTimer = setTimeout(repair, 100);
  });
}

const LAUNCH_SERVICES_CALL_MS = 2_000;

export async function waitForLaunchServices(
  record: MacosAppRecord,
  deadline: number,
  signal?: AbortSignal,
): Promise<'listed' | 'timeout' | 'skipped' | 'exited'> {
  if (record.host || !record.app) return 'skipped';
  const app = record.app;
  const exited = () => {
    const identity = inspectProcessIdentity(app);
    return identity === 'gone' || identity === 'different';
  };
  const args = ['find', `bundleid=${record.bundleId}`, `pid=${app.pid}`];
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const out = await getExecutor()
      .runFileAsync('lsappinfo', args, { timeoutMs: LAUNCH_SERVICES_CALL_MS, signal })
      .catch((error: unknown) => {
        if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
          throw error;
        return '';
      });
    signal?.throwIfAborted();
    if (exited()) return 'exited';
    if (out.includes('ASN:')) return 'listed';
    await cancellableSleep(100, { signal, what: 'LaunchServices' });
  }
  return exited() ? 'exited' : 'timeout';
}
