import * as agentDeviceBin from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import { onTestFinished, vi } from 'vitest';

export function mockFixedAgentDeviceMissing(): void {
  const resolve = agentDeviceBin.resolveAgentDevice;
  const mock = vi.spyOn(agentDeviceBin, 'resolveAgentDevice').mockImplementation((env) => {
    if (env.STIM_AGENT_DEVICE_BIN?.trim()) return resolve(env);
    throw new Error('agent-device is not installed');
  });
  onTestFinished(() => {
    mock.mockRestore();
  });
}
