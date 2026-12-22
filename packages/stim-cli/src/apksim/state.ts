import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readCreatedDevices, type ApkSimRecord } from '@stim-cli/core/state';
import { inspectProcessIdentity } from '../process-identity.ts';

export const apkSimDirectory = (name: string): string => join(homedir(), '.apksim', 'run', name);
export const apkSimSocket = (name: string): string => join(apkSimDirectory(name), 'control.sock');

const ownershipError = () =>
  new Error(
    'Cannot verify APKSim ownership. Check the sandbox and its parent under ~/.apksim/run, then retry stim stop.',
  );

export function ownedApkSimExists(record: ApkSimRecord): boolean {
  const { name, directory, inode } = record;
  if (
    !record.owned ||
    !/^stim-[a-f0-9]{12}$/.test(name) ||
    directory !== apkSimDirectory(name) ||
    !readCreatedDevices().apksim.has(directory)
  )
    throw ownershipError();
  try {
    const parent = dirname(directory);
    if (realpathSync(parent) !== parent || !lstatSync(parent).isDirectory()) throw ownershipError();
    const folder = lstatSync(directory, { throwIfNoEntry: false });
    if (!folder) return false;
    if (!folder.isDirectory() || folder.ino !== inode) throw ownershipError();
    return true;
  } catch {
    throw ownershipError();
  }
}

export function assertOwnedApkSim(record: ApkSimRecord): void {
  if (!ownedApkSimExists(record)) throw ownershipError();
}

export function apkSimState(
  record: ApkSimRecord,
): 'running' | 'exited' | 'crashed' | 'stopped' | 'unverified' | 'orphaned' {
  if (record.exit) return record.exit.code === 0 ? 'exited' : 'crashed';
  const supervisor = record.supervisor && inspectProcessIdentity(record.supervisor);
  const engine = record.engine && inspectProcessIdentity(record.engine);
  if (engine === 'unknown' || supervisor === 'unknown') return 'unverified';
  if (engine === 'same') return supervisor === 'same' ? 'running' : 'orphaned';
  if (supervisor === 'same') return 'unverified';
  return 'stopped';
}
