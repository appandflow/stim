import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { apkSimRequest, apkSimRequests } from '@stim-cli/core';
import { verifiedApkSimSocket, type ApkSimRecord } from '@stim-cli/core/state';
import { getExecutor } from '../exec.ts';
import { assertOwnedApkSim } from './state.ts';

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
  return apkSimRequest(() => ownedApkSimSocket(root, instance), command, timeoutMs);
}

export function apkSimDoubleTap(root: string, instance: ApkSimRecord, command: string): Promise<Buffer[]> {
  return apkSimRequests(() => ownedApkSimSocket(root, instance), [command, command]);
}

export async function ownedApkSimSocket(root: string, instance: ApkSimRecord): Promise<string> {
  return (
    await verifiedApkSimSocket(root, instance, async (path) =>
      Number(await getExecutor().runFileQuietAsync('/usr/sbin/lsof', ['-nP', '-t', path], { timeoutMs: 5000 })),
    )
  ).path;
}
