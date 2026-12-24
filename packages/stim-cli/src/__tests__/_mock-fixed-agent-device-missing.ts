import { homedir } from 'node:os';
import { join } from 'node:path';
import * as agentDeviceBin from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import { onTestFinished, vi } from 'vitest';

export function mockFixedAgentDeviceMissing(): void {
  const resolve = agentDeviceBin.resolveAgentDevice;
  const mock = vi.spyOn(agentDeviceBin, 'resolveAgentDevice').mockImplementation((env, projectBin) => {
    if (projectBin) return resolve(env, projectBin);
    const explicit = env.STIM_AGENT_DEVICE_BIN?.trim();
    if (explicit) {
      const resolved = resolve(env);
      if (resolved.source === 'explicit') return resolved;
      const candidates = [
        join(env.HOME || homedir(), '.local', 'bin', 'agent-device'),
        '/opt/homebrew/bin/agent-device',
        '/usr/local/bin/agent-device',
      ];
      throw Object.assign(
        new Error(
          `STIM_AGENT_DEVICE_BIN names ${explicit}, which does not exist, and agent-device is not installed (looked in ${candidates.join(', ')}).`,
        ),
        { code: 'agent-driver-unavailable' },
      );
    }
    throw new Error('agent-device is not installed');
  });
  onTestFinished(() => {
    mock.mockRestore();
  });
}
