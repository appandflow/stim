import type { LocalAgentDriver } from '@stim-cli/agent-driver';

export const agentDeviceLocalDriver: LocalAgentDriver = {
  id: 'agent-device',
  executable: 'agent-device',
  automationTools: [
    // agent-device runs its managed agent-browser from <state dir>/tools/agent-browser/<version>/package.
    { tool: 'agent-device', platforms: ['web'], cdp: /[/\\]tools[/\\]agent-browser[/\\][^/\\\s]+[/\\]package[/\\]/ },
    // agent-device's web backend is agent-browser; any other agent-browser must match before agent-device's name.
    { tool: 'agent-browser', platforms: ['web'], cdp: /agent-browser/i },
    {
      tool: 'agent-device',
      platforms: ['ios', 'android', 'web'],
      host: /agent-device/i,
      cdp: /agent-device/i,
    },
  ],
};
