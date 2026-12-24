import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readCreatedDevices } from './ledgers.ts';
import { getProject } from './config.ts';
import type { ApkSimRecord } from './config-types.ts';
import { inspectProcessIdentity } from '../process-identity.ts';

export const apkSimDirectory = (name: string): string => join(homedir(), '.apksim', 'run', name);
export const apkSimSocket = (name: string): string => join(apkSimDirectory(name), 'control.sock');

export const apkSimClosedByBack = 'Back closed the app because APKSim has no home screen.';

export function apkSimHomeProblem(requireRun = false): string | null {
  const home = homedir();
  const problem = 'APKSim requires accessible directories without symlinks for HOME, ~/.apksim and ~/.apksim/run.';
  try {
    if (realpathSync(home) !== home) return problem;
    for (const path of [join(home, '.apksim'), join(home, '.apksim', 'run')]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat)
        return requireRun
          ? 'Cannot verify APKSim ownership. Run `mkdir -p ~/.apksim/run` and retry `stim stop`.'
          : null;
      if (!stat.isDirectory()) return problem;
    }
    return null;
  } catch {
    return problem;
  }
}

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
  const problem = apkSimHomeProblem(true);
  if (problem) throw new Error(problem);
  try {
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

export async function verifiedApkSimSocket(
  root: string,
  instance: ApkSimRecord,
  owner: (path: string) => Promise<number>,
  verifiedInode?: number,
): Promise<{ path: string; inode: number }> {
  assertOwnedApkSim(instance);
  if (instance.exit?.closedByBack)
    throw Object.assign(new Error(apkSimClosedByBack), { remedy: 'Run `stim revive`, then retry.' });
  const path = apkSimSocket(instance.name);
  const socket = lstatSync(path, { throwIfNoEntry: false });
  if (socket?.isSocket() && instance.engine && apkSimState(instance) === 'running') {
    const pid = verifiedInode === socket.ino ? instance.engine.pid : await owner(path);
    const current = getProject(root)?.apksim;
    if (
      current &&
      current.name === instance.name &&
      current.inode === instance.inode &&
      current.appId === instance.appId &&
      current.engine?.processToken === instance.engine.processToken &&
      current.engine.pid === pid &&
      instance.engine.pid === pid &&
      current.supervisor?.processToken === instance.supervisor?.processToken &&
      apkSimState(current) === 'running' &&
      lstatSync(path, { throwIfNoEntry: false })?.ino === socket.ino
    ) {
      assertOwnedApkSim(current);
      return { path, inode: socket.ino };
    }
  }
  throw Object.assign(new Error('Cannot verify the running APKSim socket.'), {
    remedy: 'Check stim status. If the app stopped, run stim revive.',
  });
}
