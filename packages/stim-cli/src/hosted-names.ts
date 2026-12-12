import type { HostedAgentAccess } from '@stim-cli/core/state';

export function hostedAgentLine(agent: HostedAgentAccess, machine: string): string {
  return 'command' in agent
    ? agent.command
    : `Agent control is unavailable on ${machine}. On that machine, set \`hosting.agentDriver\` to \`auto\`, \`agent-device\`, or \`argent\` and install the driver.`;
}
