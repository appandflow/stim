import type { LocalAgentDriver } from '@stim-cli/agent-driver';

export const argentLocalDriver: LocalAgentDriver = {
  id: 'argent',
  executable: 'argent',
  automationTools: [
    {
      tool: 'argent',
      platforms: ['ios', 'android', 'web'],
      host: /\/bin\/[\w-]+\/(simulator-server(\.exe)?\s+(ios|android|android_device)|ax-service)\b|com\.argent\.androiddevtools/,
      instrumentation: /com\.argent\.androiddevtools/,
      cdp: /@swmansion\/argent\/dist\/tool-server/,
    },
  ],
};
