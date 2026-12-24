import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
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
import { projectAgentDeviceBin } from '../workspace/settings.ts';
import { getExecutor } from '../exec.ts';
import { isPackageResolvable } from '../workspace/project-files.ts';

const ARGENT_PACKAGE = '@swmansion/argent';
const JS_ENTRY = /\.(?:mjs|cjs|js)$/i;
const WINDOWS_SHIM = /\.(?:cmd|bat)$/i;

export interface ArgentInvocation {
  command: string;
  args: string[];
}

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

function isAgentDeviceAvailable(env: NodeJS.ProcessEnv, bin?: string): boolean {
  try {
    resolveAgentDevice(env, bin);
    return true;
  } catch {
    return false;
  }
}

function projectBinNames(executable: string): string[] {
  return process.platform === 'win32' ? [`${executable}.cmd`, `${executable}.exe`, executable] : [executable];
}

function resolveProjectLocalBinInDir(dir: string, executable: string): string | null {
  const binDir = join(dir, 'node_modules', '.bin');
  for (const name of projectBinNames(executable)) {
    const candidate = join(binDir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function resolveProjectLocalBin(projectRoot: string, executable: string): string | null {
  for (let dir = resolve(projectRoot); ; dir = dirname(dir)) {
    const found = resolveProjectLocalBinInDir(dir, executable);
    if (found) return found;
    if (dirname(dir) === dir) return null;
  }
}

function readArgentPackageBin(pkgJsonPath: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('bin' in parsed)) return null;
    const { bin } = parsed;
    const rel =
      typeof bin === 'string'
        ? bin
        : bin && typeof bin === 'object' && !Array.isArray(bin) && 'argent' in bin && typeof bin.argent === 'string'
          ? bin.argent
          : null;
    if (!rel) return null;
    const entry = resolve(dirname(pkgJsonPath), rel);
    if (!statSync(entry).isFile()) return null;
    accessSync(entry, constants.R_OK);
    const real = realpathSync(entry);
    return JS_ENTRY.test(real) ? real : null;
  } catch {
    return null;
  }
}

function resolveJsEntryFromBin(binPath: string): ArgentInvocation {
  let real = binPath;
  try {
    real = realpathSync(binPath);
  } catch {}
  if (JS_ENTRY.test(real)) {
    try {
      if (statSync(real).isFile()) {
        accessSync(real, constants.R_OK);
        return { command: process.execPath, args: [real] };
      }
    } catch {}
  }
  const baseDirs = new Set([dirname(real), dirname(binPath)]);
  for (const base of baseDirs) {
    for (const pkgJson of [
      join(base, '..', '@swmansion', 'argent', 'package.json'),
      join(base, 'node_modules', '@swmansion', 'argent', 'package.json'),
      join(base, '..', 'lib', 'node_modules', '@swmansion', 'argent', 'package.json'),
    ]) {
      const entry = readArgentPackageBin(pkgJson);
      if (entry) return { command: process.execPath, args: [entry] };
    }
  }
  if (WINDOWS_SHIM.test(real)) {
    try {
      const content = readFileSync(real, 'utf8');
      const match = /%(?:~dp0|dp0%)[\\/]?([^"\r\n]+?\.(?:mjs|cjs|js))/i.exec(content);
      if (match?.[1]) {
        const target = resolve(dirname(real), match[1].replace(/\\/g, '/'));
        if (statSync(target).isFile()) {
          accessSync(target, constants.R_OK);
          return { command: process.execPath, args: [realpathSync(target)] };
        }
      }
    } catch {}
  }
  return { command: binPath, args: [] };
}

/**
 * Resolves `@swmansion/argent` for spawning, preferring project-local installs over `PATH`.
 * Resolves JS entrypoints to `{ command: process.execPath, args: [cliJs] }` so Windows never
 * routes JSON or quoted arguments through `cmd.exe` via an `argent.cmd` shim.
 */
export function resolveArgentInvocation(
  env: NodeJS.ProcessEnv,
  { projectRoot }: { projectRoot?: string | null } = {},
): ArgentInvocation | null {
  if (projectRoot) {
    try {
      for (let dir = resolve(projectRoot); ; dir = dirname(dir)) {
        const localBin = resolveProjectLocalBinInDir(dir, argentLocalDriver.executable);
        if (localBin) return resolveJsEntryFromBin(localBin);
        const pkgEntry = readArgentPackageBin(join(dir, 'node_modules', '@swmansion', 'argent', 'package.json'));
        if (pkgEntry) return { command: process.execPath, args: [pkgEntry] };
        if (dirname(dir) === dir) break;
      }
    } catch {}
  }
  try {
    const found = getExecutor().findExecutable(argentLocalDriver.executable, { env });
    return found ? resolveJsEntryFromBin(found) : null;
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
    'agent-device': () => isAgentDeviceAvailable(env, projectAgentDeviceBin(projectRoot, env)),
    argent: () => {
      try {
        if (getExecutor().findExecutable(argentLocalDriver.executable, { env })) return true;
      } catch {}
      return projectRoot ? isProjectLocalArgentInstalled(projectRoot) : false;
    },
  };
}
