import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import { withDirLock } from '@stim-cli/core';
import {
  assertHostedDeviceLedger,
  parseHostedWindowsChoice,
  parseHostedLinuxChoice,
  type HostedLinuxChoice,
  type HostedLinuxState,
  type LinuxAppRecord,
  readHostedDevice,
  type HostedWindowsChoice,
  type HostedWindowsState,
  type WindowsAppRecord,
} from '@stim-cli/core/state';
import { processContext } from '../cli-operation.ts';
import { launchLinuxApp } from '../linux/launch.ts';
import { linuxProcess } from '../linux/state.ts';
import { stopLinuxAppHeld } from '../linux/stop.ts';
import { launchWindowsApp } from '../windows/launch.ts';
import { windowsProcess } from '../windows/state.ts';
import { stopWindowsAppHeld } from '../windows/stop.ts';
import { ensureWorkspaceStorage } from '../workspace/paths.ts';
import { writeWorkspaceState } from '../workspace/workspace-state.ts';
import { materializeHostedApp, removeHostedAppData } from './app.ts';
import type { HostedWorkerResult } from './worker.ts';

export function selectHostedWindows(): HostedWindowsChoice {
  const choice = parseHostedWindowsChoice({ architecture: process.arch, windowsVersion: release() });
  if (process.platform !== 'win32' || !choice) throw new Error('Windows apps require a Windows worker.');
  return choice;
}

export function selectHostedLinux(): HostedLinuxChoice {
  const choice = parseHostedLinuxChoice({ architecture: process.arch, linuxRelease: release() });
  if (process.platform !== 'linux' || !choice) throw new Error('Linux apps require a Linux worker.');
  return choice;
}

export async function runHostedDesktopApp(
  platform: 'windows' | 'linux',
  mode: 'prepare' | 'install' | 'stop',
  home: string | undefined,
  session: string,
  appSlot: number,
  attempt?: string,
): Promise<HostedWorkerResult> {
  const linux = platform === 'linux';
  if (!home) throw new Error('Hosted desktop apps require a private worker home.');
  let device: HostedWindowsState | HostedLinuxState | null = null;
  try {
    const path = join(home, 'hosted-device.json');
    assertHostedDeviceLedger(home, `${platform}-${appSlot}`, platform);
    if (mode === 'prepare') {
      device = { ...(linux ? selectHostedLinux() : selectHostedWindows()), appSlot };
      withDirLock(join(home, 'hosted-device.lock'), () => {
        if (existsSync(path)) throw new Error('Stop the recorded desktop session first.');
        writeFileSync(path + '.tmp', JSON.stringify(device), { mode: 0o600 });
        renameSync(path + '.tmp', path);
      });
      return { state: 'ready', device };
    }
    device = linux ? readHostedDevice(home, 'linux') : readHostedDevice(home, 'windows');
    if (device.appSlot !== appSlot) throw new Error('The hosted desktop app slot changed.');
    const runRoot = join(realpathSync(home), platform + '-app');
    if (existsSync(runRoot)) await (linux ? stopLinuxAppHeld : stopWindowsAppHeld)(realpathSync(runRoot));
    if (mode === 'stop') {
      removeHostedAppData(home);
      return { state: 'stopped', device };
    }
    if (!attempt) throw new Error('A desktop launch needs an admitted app attempt.');
    const { root: appDir, record } = await materializeHostedApp(home, session, attempt);
    const executable = linux ? record.linuxExecutable : record.windowsExecutable;
    if (!executable) throw new Error('Missing desktop executable.');
    mkdirSync(runRoot, { recursive: true });
    const root = realpathSync(runRoot);
    ensureWorkspaceStorage(root);
    const launch: WindowsAppRecord | LinuxAppRecord = {
      launchId: randomUUID(),
      runId: record.runId,
      product: executable,
      appDir,
      executable: join(appDir, executable),
      arguments: record.arguments ?? [],
      build: { state: 'ok', startedAt: new Date().toISOString() },
      supervisor: (linux ? linuxProcess : windowsProcess)(process.pid),
    };
    writeWorkspaceState(root, { [platform]: launch });
    await (linux ? launchLinuxApp : launchWindowsApp)(processContext(root), root, launch);
    return { state: 'installed', device, launched: true };
  } catch (error) {
    return { state: 'unknown', device, notice: error instanceof Error ? error.message : String(error) };
  }
}
