import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AGENT_DRIVER_UNAVAILABLE } from '@stim-cli/agent-driver';

const AGENT_DEVICE_BIN_ENV = 'STIM_AGENT_DEVICE_BIN';

const CANDIDATES = (home: string): string[] => [
  join(home, '.local', 'bin', 'agent-device'),
  '/opt/homebrew/bin/agent-device',
  '/usr/local/bin/agent-device',
];

const UNAVAILABLE: typeof AGENT_DRIVER_UNAVAILABLE = 'agent-driver-unavailable';

// agent-device 0.21.42 `daemon stop` waits DAEMON_TEARDOWN_GRACE_MS (75 s; 10 s up to 0.21.39) after SIGTERM, 2 s after
// SIGKILL, then up to 1 s each for a startup join and the registration lock before it removes daemon.json, and it
// accepts no shorter grace (callstack/agent-device#4806).
export const AGENT_DEVICE_RETIRE_MS: number = 75_000 + 2000 + 1000 + 1000;

export interface AgentDeviceInvocation {
  command: string;
  args: string[];
  source: 'explicit' | 'fixed-folder' | 'path';
  missingExplicit?: string;
}

function invokeReal(
  real: string,
  source: 'explicit' | 'fixed-folder',
  missingExplicit?: string,
): AgentDeviceInvocation {
  if (!statSync(real).isFile()) throw new Error(`${real} is not a regular file`);
  accessSync(real, constants.R_OK);
  const extra = missingExplicit ? { missingExplicit } : {};
  if (/\.(mjs|cjs|js)$/.test(real)) return { command: process.execPath, args: [real], source, ...extra };
  if (process.platform !== 'win32') accessSync(real, constants.X_OK);
  return { command: real, args: [], source, ...extra };
}

/**
 * Finds agent-device at a fixed path: the stim-server LaunchAgent's PATH holds only system directories, and
 * agent-device's `#!/usr/bin/env node` script cannot find Node there, so a JavaScript entry runs under the
 * server's own Node.
 */
export function resolveAgentDevice(env: NodeJS.ProcessEnv, projectBin?: string): AgentDeviceInvocation {
  const explicit = env[AGENT_DEVICE_BIN_ENV]?.trim();
  if (!explicit && projectBin) {
    try {
      return invokeReal(realpathSync(projectBin), 'explicit');
    } catch {
      throw Object.assign(
        new Error(`agentDeviceBin names ${projectBin}, which is missing, unreadable, or not executable.`),
        { code: UNAVAILABLE },
      );
    }
  }
  let missingExplicit: string | undefined;
  if (explicit) {
    let real: string | undefined;
    try {
      real = realpathSync(explicit);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') missingExplicit = explicit;
      else
        throw Object.assign(
          new Error(`${AGENT_DEVICE_BIN_ENV} names ${explicit}, which is missing, unreadable, or not executable.`),
          { code: UNAVAILABLE },
        );
    }
    if (real !== undefined) {
      try {
        return invokeReal(real, 'explicit');
      } catch {
        throw Object.assign(
          new Error(`${AGENT_DEVICE_BIN_ENV} names ${explicit}, which is missing, unreadable, or not executable.`),
          { code: UNAVAILABLE },
        );
      }
    }
  }
  const candidates = CANDIDATES(env.HOME || homedir());
  for (const candidate of candidates) {
    try {
      return invokeReal(realpathSync(candidate), 'fixed-folder', missingExplicit);
    } catch {}
  }
  throw Object.assign(
    new Error(
      missingExplicit
        ? `${AGENT_DEVICE_BIN_ENV} names ${missingExplicit}, which does not exist, and agent-device is not installed (looked in ${candidates.join(', ')}).`
        : `agent-device is not installed (looked in ${candidates.join(', ')}). Install it with: npm install --global --prefix "$HOME/.local" agent-device`,
    ),
    { code: UNAVAILABLE },
  );
}
