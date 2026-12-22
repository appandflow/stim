import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readCreatedDevices, type ApkSimRecord } from '@stim-cli/core/state';
import { inspectProcessIdentity } from '../process-identity.ts';

export const apkSimDirectory = (name: string): string => join(homedir(), '.apksim', 'run', name);
export const apkSimSocket = (name: string): string => join(apkSimDirectory(name), 'control.sock');

export function assertOwnedApkSim(record: ApkSimRecord): void {
  const { name, directory, inode } = record;
  if (
    !record.owned ||
    !/^stim-[a-f0-9]{12}$/.test(name) ||
    directory !== apkSimDirectory(name) ||
    !readCreatedDevices().apksim.has(directory) ||
    realpathSync(directory) !== directory ||
    lstatSync(directory).ino !== inode
  )
    throw new Error('Cannot verify APKSim ownership. Keep its directory and inspect the workspace record.');
}

export function apkSimState(
  record: ApkSimRecord,
): 'running' | 'exited' | 'crashed' | 'stopped' | 'unverified' | 'orphaned' {
  if (record.exit) return record.exit.code === 0 ? 'exited' : 'crashed';
  const supervisor = record.supervisor && inspectProcessIdentity(record.supervisor);
  const engine = record.engine && inspectProcessIdentity(record.engine);
  if (engine === 'unknown' || supervisor === 'unknown') return 'unverified';
  if (engine === 'same') return supervisor === 'same' ? 'running' : 'orphaned';
  if (supervisor === 'same' || record.engine || record.supervisor) return 'unverified';
  return 'stopped';
}
