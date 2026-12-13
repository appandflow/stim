import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  parseHostedWindowsDevice,
  parseHostedLinuxDevice,
  placementWord,
  type WindowsAppRecord,
  type LinuxAppRecord,
} from '@stim-cli/core/state';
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

export async function desktopHost(
  platform: 'windows' | 'linux',
  root: string,
  remote: string | undefined,
  buildMachine: string,
  signal: AbortSignal,
  previousHost?: { machine: string },
): Promise<string | undefined> {
  if (!remote) return undefined;
  const word = placementWord(remote);
  if (word === 'local') return undefined;
  if (!word) return remote.trim();
  if (previousHost) return previousHost.machine;
  const { placement } = await automaticDevicePlacement({
    root,
    slot: 'default',
    platform,
    placement: process.platform === (platform === 'linux' ? 'linux' : 'win32') ? word : 'remote-only',
    selectors: {},
    buildMachine,
    noWait: true,
    signal,
  });
  return placement.decision === 'hosted' ? placement.machine : undefined;
}

export async function placeHostedDesktop(
  platform: 'windows' | 'linux',
  root: string,
  machine: string,
  record: WindowsAppRecord | LinuxAppRecord,
  signal: AbortSignal,
  note: (line: string) => void,
): Promise<WindowsAppRecord | LinuxAppRecord> {
  const label = platform === 'linux' ? 'Linux' : 'Windows';
  const parseDevice = platform === 'linux' ? parseHostedLinuxDevice : parseHostedWindowsDevice;
  const host = await connectHost(machine, undefined, true, signal);
  const cancel = () => host.connection.close();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const request = { workspace: root, slot: 'default', attempt: record.launchId, platform };
    note(`Reserving a ${label} session on ${machine}`);
    let session = hostedSession(host, await call(host, 'device-host.reserve', request, RESERVE_TIMEOUT_MS), platform);
    const appSlot = session.appSlot;
    if (!appSlot) throw new Error(`${machine} did not reserve a ${label} app slot.`);
    const placement = { machine, session: session.id, appSlot, appAttempt: randomUUID() };
    const placed = { ...record, supervisor: undefined, host: placement };
    await writeWorkspaceStateAsync(root, { [platform]: placed });
    session = await settle(host, session, ['preparing'], PREPARE_TIMEOUT_MS, platform, signal);
    if (session.state === 'stopped') throw stoppedSession(host, session);
    if (session.state !== 'ready' || parseDevice(session.device)?.appSlot !== appSlot)
      throw unknownSession(host, session);
    const { files, content } = bundleManifest(record.appDir);
    const executable = basename(record.executable);
    if (platform === 'linux' && process.platform === 'win32') {
      const entry = files.find((file) => file.path === executable);
      if (entry?.kind === 'file') entry.kind = 'exec';
    }
    const manifest = Buffer.from(JSON.stringify(files));
    const digest = sha256(manifest);
    content.set(digest, () => manifest);
    const ids = { session: session.id, attempt: placement.appAttempt };
    const offer = {
      ...ids,
      bundleId: platform + '.' + digest,
      [platform + 'Executable']: executable,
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
          `${machine} could not start the ${label} app. ${String(delivery.notice ?? 'Run stim stop to reconcile the session.')}`,
        );
      await cancellableSleep(POLL_MS, { signal, what: 'hosted ' + label + ' launch' });
      delivery = await call(host, 'device-host.app.attach', ids);
    }
    const result: WindowsAppRecord | LinuxAppRecord = {
      ...placed,
      hostLaunched: delivery.launched === true ? true : 'unverified',
    };
    await writeWorkspaceStateAsync(root, { [platform]: result });
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
    host.connection.close();
  }
}
