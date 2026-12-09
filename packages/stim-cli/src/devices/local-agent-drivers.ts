import { accessSync, constants, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { LocalAgentDriver } from '@stim-cli/agent-driver';
import { resolveAgentDevice } from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import { agentDeviceLocalDriver } from '@stim-cli/agent-driver-agent-device/local';
import { argentLocalDriver } from '@stim-cli/agent-driver-argent/local';
import {
  AGENT_DRIVER_CHOICES,
  settingValueAt,
  type AgentDriverChoice,
  type LocalAgentDriverId,
} from '@stim-cli/core/state';
import { getExecutor } from '../exec.ts';
import { isPackageResolvable } from '../workspace/project-files.ts';

const ARGENT_PACKAGE = '@swmansion/argent';

export const LOCAL_AGENT_DRIVERS: readonly LocalAgentDriver[] = [agentDeviceLocalDriver, argentLocalDriver];

export type LocalAgentDriverLookups = Readonly<Record<LocalAgentDriverId, () => boolean>>;

export function agentDriverSetting(settings: unknown, env: NodeJS.ProcessEnv): AgentDriverChoice {
  for (const value of [env.STIM_AGENT_DRIVER?.trim(), settingValueAt(settings, 'agentDriver')]) {
    const match = AGENT_DRIVER_CHOICES.find((choice) => choice === value);
    if (match) return match;
  }
  return 'auto';
}

export function resolveLocalAgentDriver(
  choice: AgentDriverChoice,
  installed: LocalAgentDriverLookups,
): LocalAgentDriverId {
  if (choice !== 'auto') return choice;
  return installed.argent() && !installed['agent-device']() ? 'argent' : 'agent-device';
}

function isAgentDeviceAvailable(env: NodeJS.ProcessEnv): boolean {
  try {
    resolveAgentDevice(env);
    return true;
  } catch {
    return false;
  }
}

function projectBinNames(executable: string): string[] {
  return process.platform === 'win32' ? [`${executable}.cmd`, `${executable}.exe`, executable] : [executable];
}

function resolveProjectLocalBin(projectRoot: string, executable: string): string | null {
  const names = projectBinNames(executable);
  for (let dir = resolve(projectRoot); ; dir = dirname(dir)) {
    const binDir = join(dir, 'node_modules', '.bin');
    for (const name of names) {
      const candidate = join(binDir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
        return candidate;
      } catch {}
    }
    if (dirname(dir) === dir) return null;
  }
}

export function resolveArgentBin(
  env: NodeJS.ProcessEnv,
  { projectRoot }: { projectRoot?: string | null } = {},
): string | null {
  if (projectRoot) {
    try {
      const local = resolveProjectLocalBin(projectRoot, argentLocalDriver.executable);
      if (local) return local;
    } catch {}
  }
  try {
    return getExecutor().findExecutable(argentLocalDriver.executable, { env }) ?? null;
  } catch {
    return null;
  }
}

function isProjectLocalArgentInstalled(projectRoot: string): boolean {
  try {
    return (
      resolveProjectLocalBin(projectRoot, argentLocalDriver.executable) !== null ||
      isPackageResolvable(projectRoot, ARGENT_PACKAGE)
    );
  } catch {
    return false;
  }
}

export function localAgentDriverLookups(
  env: NodeJS.ProcessEnv,
  { projectRoot }: { projectRoot?: string } = {},
): LocalAgentDriverLookups {
  return {
    'agent-device': () => isAgentDeviceAvailable(env),
    argent: () => {
      try {
        if (getExecutor().findExecutable(argentLocalDriver.executable, { env })) return true;
      } catch {}
      return projectRoot ? isProjectLocalArgentInstalled(projectRoot) : false;
    },
  };
}
