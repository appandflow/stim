import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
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
  /** The agent-device came from the project's dependencies, so a global install does not replace it. */
  fromProject?: true;
}

function projectAgentDevice(projectDir: string): string | null {
  const manifest = (createRequire(join(projectDir, 'package.json')).resolve.paths('agent-device') ?? [])
    .map((dir) => join(dir, 'agent-device', 'package.json'))
    .find((candidate) => existsSync(candidate));
  if (!manifest) return null;
  try {
    const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
    const relative = typeof bin === 'string' ? bin : bin?.['agent-device'];
    return typeof relative === 'string' ? join(dirname(manifest), relative) : null;
  } catch {
    return null;
  }
}

/**
 * Finds agent-device at a fixed path: the stim-server LaunchAgent's PATH holds only system directories, and
 * agent-device's `#!/usr/bin/env node` script cannot find Node there, so a JavaScript entry runs under the
 * server's own Node. With `projectDir`, the agent-device that folder's dependencies resolve to comes first.
 */
export function resolveAgentDevice(env: NodeJS.ProcessEnv, projectDir?: string): AgentDeviceInvocation {
  const explicit = env[AGENT_DEVICE_BIN_ENV]?.trim();
  const local = !explicit && projectDir ? projectAgentDevice(projectDir) : null;
  const candidates = explicit ? [explicit] : [...(local ? [local] : []), ...CANDIDATES(env.HOME || homedir())];
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      accessSync(real, constants.R_OK);
      const invocation = /\.(mjs|cjs|js)$/.test(real)
        ? { command: process.execPath, args: [real] }
        : { command: real, args: [] };
      return candidate === local ? { ...invocation, fromProject: true } : invocation;
    } catch {}
  }
  throw Object.assign(
    new Error(
      explicit
        ? `${AGENT_DEVICE_BIN_ENV} names ${explicit}, which is not a readable agent-device on the hosting Mac.`
        : `agent-device is not installed on the hosting Mac (looked in ${[...(projectDir ? [`the dependencies of ${projectDir}`] : []), ...candidates].join(', ')}). Install it with: npm install --global --prefix "$HOME/.local" agent-device`,
    ),
    { code: UNAVAILABLE },
  );
}
