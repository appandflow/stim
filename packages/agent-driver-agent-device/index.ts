import type { HostedAgentPlatform } from '@stim-cli/agent-driver';
import { resolveAgentDevice } from './agent-device-bin.ts';

export { REFUSED_DEVICE_COMMANDS } from './device-policy.ts';
export {
  AGENT_DEVICE_COMMANDS,
  MACOS_HOSTED_ALLOWED_COMMANDS,
  POINT_COMMANDS,
  REOPENABLE_COMMANDS,
  SESSIONLESS_COMMANDS,
  TARGETED_COMMANDS,
  UNSELECTED_COMMANDS,
  localAgentDeviceArgs,
  needsNoWorkspace,
  planAgentDevice,
  planHostedAgentDevice,
  positionals,
  prepareHostedAgentDeviceClientArgs,
  safeArtifactExt,
  unselectedArgs,
  type AgentDeviceClientArtifact,
  type AgentDevicePlan,
  type AgentDeviceRefusal,
  type AgentDeviceWorkspaceDevice,
  type HostedAgentDeviceArtifactOp,
  type HostedAgentDevicePlan,
} from './plan.ts';

export const id: string = 'agent-device';

export const platforms: readonly HostedAgentPlatform[] = ['ios', 'android', 'macos'];

export function available(env: NodeJS.ProcessEnv): boolean {
  try {
    resolveAgentDevice(env);
    return true;
  } catch {
    return false;
  }
}
