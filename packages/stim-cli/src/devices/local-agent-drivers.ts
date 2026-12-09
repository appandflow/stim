import type { LocalAgentDriver } from '@stim-cli/agent-driver';
import { agentDeviceLocalDriver } from '@stim-cli/agent-driver-agent-device/local';
import { argentLocalDriver } from '@stim-cli/agent-driver-argent/local';

export const LOCAL_AGENT_DRIVERS: readonly LocalAgentDriver[] = [agentDeviceLocalDriver, argentLocalDriver];
