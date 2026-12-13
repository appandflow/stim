import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import { withDirLock } from '@stim-cli/core';
import {
  assertHostedDeviceLedger,
  parseHostedWindowsChoice,
  readHostedDevice,
  type HostedWindowsChoice,
  type HostedWindowsState,
  type WindowsAppRecord,
} from '@stim-cli/core/state';
import { processContext } from '../cli-operation.ts';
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

export async function runHostedWindowsApp(
  mode: 'prepare' | 'install' | 'stop',
  home: string | undefined,
  session: string,
  appSlot: number,
  attempt?: string,
): Promise<HostedWorkerResult> {
  if (!home) throw new Error('Hosted Windows apps require a private worker home.');
  let device: HostedWindowsState | null = null;
  try {
    const path = join(home, 'hosted-device.json');
    assertHostedDeviceLedger(home, `windows-${appSlot}`, 'windows');
    if (mode === 'prepare') {
      device = { ...selectHostedWindows(), appSlot };
      withDirLock(join(home, 'hosted-device.lock'), () => {
        if (existsSync(path)) throw new Error('Stop the recorded Windows session first.');
        writeFileSync(path + '.tmp', JSON.stringify(device), { mode: 0o600 });
        renameSync(path + '.tmp', path);
      });
      return { state: 'ready', device };
    }
    device = readHostedDevice(home, 'windows');
    if (device.appSlot !== appSlot) throw new Error('The hosted Windows app slot changed.');
    const runRoot = join(realpathSync(home), 'windows-app');
    if (existsSync(runRoot)) await stopWindowsAppHeld(realpathSync(runRoot));
    if (mode === 'stop') {
      removeHostedAppData(home);
      return { state: 'stopped', device };
    }
    if (!attempt) throw new Error('A Windows launch needs an admitted app attempt.');
    const { root: appDir, record } = await materializeHostedApp(home, session, attempt);
    if (!record.windowsExecutable) throw new Error('Missing Windows executable.');
    mkdirSync(runRoot, { recursive: true });
    const root = realpathSync(runRoot);
    ensureWorkspaceStorage(root);
    const launch: WindowsAppRecord = {
      launchId: randomUUID(),
      runId: record.runId,
      product: record.windowsExecutable,
      appDir,
      executable: join(appDir, record.windowsExecutable),
      arguments: record.arguments ?? [],
      build: { state: 'ok', startedAt: new Date().toISOString() },
      supervisor: windowsProcess(process.pid),
    };
    writeWorkspaceState(root, { windows: launch });
    await launchWindowsApp(processContext(root), root, launch);
    return { state: 'installed', device, launched: true };
  } catch (error) {
    return { state: 'unknown', device, notice: error instanceof Error ? error.message : String(error) };
  }
}
