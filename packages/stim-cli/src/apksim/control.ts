import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { apkSimRequest, apkSimRequests } from '@stim-cli/core';
import type { ApkSimRecord } from '@stim-cli/core/state';
import { getExecutor } from '../exec.ts';
import { getProject } from '../workspace/config.ts';
import { apkSimSocket, apkSimState, assertOwnedApkSim } from './state.ts';

export function recordedApkSim(
  instance: ApkSimRecord | undefined,
  launch: { deviceId: string; appId: string },
): instance is ApkSimRecord {
  return !!instance && launch.deviceId === 'apksim:' + instance.name && launch.appId === instance.appId;
}

export function installedApk(record: ApkSimRecord): string {
  assertOwnedApkSim(record);
  const apps = join(record.directory, 'data', 'app');
  const matches = readdirSync(apps).filter((entry) => entry.startsWith(record.appId + '-'));
  const [entry] = matches;
  if (!entry || matches.length !== 1) throw new Error('Cannot identify the installed APKSim package.');
  const apk = join(apps, entry, 'base.apk');
  if (!lstatSync(apk).isFile()) throw new Error('APKSim package is missing.');
  return apk;
}

export function apkSimControl(
  root: string,
  instance: ApkSimRecord,
  command: string,
  timeoutMs?: number,
): Promise<Buffer> {
  return apkSimRequest(ownedSocket(root, instance), command, timeoutMs);
}

export function apkSimDoubleTap(root: string, instance: ApkSimRecord, command: string): Promise<Buffer[]> {
  return apkSimRequests(ownedSocket(root, instance), [command, command]);
}

function ownedSocket(root: string, instance: ApkSimRecord) {
  return async () => {
    assertOwnedApkSim(instance);
    const path = apkSimSocket(instance.name);
    const socket = lstatSync(path, { throwIfNoEntry: false });
    if (socket?.isSocket() && apkSimState(instance) === 'running') {
      const pid = await getExecutor().runFileQuietAsync('/usr/sbin/lsof', ['-nP', '-t', path], { timeoutMs: 5000 });
      const current = getProject(root)?.apksim;
      if (
        current &&
        current.name === instance.name &&
        current.inode === instance.inode &&
        current.appId === instance.appId &&
        current.engine?.processToken === instance.engine?.processToken &&
        current.engine?.pid === Number(pid) &&
        apkSimState(current) === 'running' &&
        lstatSync(path, { throwIfNoEntry: false })?.ino === socket.ino
      ) {
        assertOwnedApkSim(current);
        return path;
      }
    }
    throw Object.assign(new Error('Cannot verify the running APKSim socket.'), {
      remedy: 'Check stim status. If the app stopped, run stim revive.',
    });
  };
}
