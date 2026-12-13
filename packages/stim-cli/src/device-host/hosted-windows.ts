import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { parseHostedWindowsDevice, placementWord, type WindowsAppRecord } from '@stim-cli/core/state';
import { cancellableSleep } from '../cancellation.ts';
import { writeWorkspaceStateAsync } from '../workspace/workspace-state.ts';
import { automaticDevicePlacement } from './auto-placement.ts';
import {
  bundleManifest,
  call,
  connectHost,
  hostedSession,
  settle,
  sha256,
  upload,
  unknownSession,
  stoppedSession,
  INSTALL_TIMEOUT_MS,
  POLL_MS,
  PREPARE_TIMEOUT_MS,
  RESERVE_TIMEOUT_MS,
} from './hosted-client.ts';

export async function windowsHost(
  root: string,
  remote: string | undefined,
  buildMachine: string,
  signal: AbortSignal,
  previousHost?: WindowsAppRecord['host'],
): Promise<string | undefined> {
  if (!remote) return undefined;
  const word = placementWord(remote);
  if (word === 'local') return undefined;
  if (!word) return remote.trim();
  if (previousHost) return previousHost.machine;
  const { placement } = await automaticDevicePlacement({
    root,
    slot: 'default',
    platform: 'windows',
    placement: process.platform === 'win32' ? word : 'remote-only',
    selectors: {},
    buildMachine,
    noWait: true,
    signal,
  });
  return placement.decision === 'hosted' ? placement.machine : undefined;
}

export async function placeHostedWindows(
  root: string,
  machine: string,
  record: WindowsAppRecord,
  signal: AbortSignal,
  note: (line: string) => void,
): Promise<WindowsAppRecord> {
  const host = await connectHost(machine, undefined, true, signal);
  const cancel = () => host.connection.close();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const request = { workspace: root, slot: 'default', attempt: record.launchId, platform: 'windows' };
    note(`Reserving a Windows session on ${machine}`);
    let session = hostedSession(host, await call(host, 'device-host.reserve', request, RESERVE_TIMEOUT_MS), 'windows');
    const appSlot = session.appSlot;
    if (!appSlot) throw new Error(`${machine} did not reserve a Windows app slot.`);
    const placement = { machine, session: session.id, appSlot, appAttempt: randomUUID() };
    const placed = { ...record, supervisor: undefined, host: placement };
    await writeWorkspaceStateAsync(root, { windows: placed });
    session = await settle(host, session, ['preparing'], PREPARE_TIMEOUT_MS, 'windows', signal);
    if (session.state === 'stopped') throw stoppedSession(host, session);
    if (session.state !== 'ready' || parseHostedWindowsDevice(session.device)?.appSlot !== appSlot)
      throw unknownSession(host, session);
    const { files, content } = bundleManifest(record.appDir);
    const manifest = Buffer.from(JSON.stringify(files));
    const digest = sha256(manifest);
    content.set(digest, () => manifest);
    const ids = { session: session.id, attempt: placement.appAttempt };
    const offer = {
      ...ids,
      bundleId: 'windows.' + digest,
      windowsExecutable: basename(record.executable),
      mode: 'release',
      arguments: record.arguments,
      manifest: { sha256: digest, size: manifest.length },
    };
    note(`Delivering ${files.length} files to ${machine}`);
    await upload(host, ids, (await call(host, 'device-host.app.offer', offer)).missing, content);
    await upload(host, ids, (await call(host, 'device-host.app.offer', offer)).missing, content);
    let delivery = await call(host, 'device-host.app.launch', ids);
    const deadline = Date.now() + INSTALL_TIMEOUT_MS;
    while (delivery.state !== 'installed') {
      if (delivery.state === 'unknown' || Date.now() > deadline)
        throw new Error(
          `${machine} could not start the Windows app. ${String(delivery.notice ?? 'Run stim stop to reconcile the session.')}`,
        );
      await cancellableSleep(POLL_MS, { signal, what: 'hosted Windows launch' });
      delivery = await call(host, 'device-host.app.attach', ids);
    }
    const result: WindowsAppRecord = { ...placed, hostLaunched: delivery.launched === true ? true : 'unverified' };
    await writeWorkspaceStateAsync(root, { windows: result });
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
    host.connection.close();
  }
}
