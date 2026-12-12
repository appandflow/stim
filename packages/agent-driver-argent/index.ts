import type { HostedAgentPlatform } from '@stim-cli/agent-driver';
import { resolveArgentHostBin } from './argent-bin.ts';

export { resolveArgentHostBin, type ArgentHostInvocation } from './argent-bin.ts';
export { argentCallLogPath, argentHomeDir, argentLinkConfigPath } from './call-log.ts';
export { argentLocalDriver } from './local.ts';
export { createArgentActionReader } from './actions.ts';
export { argentDoctorFinding } from './doctor.ts';
export {
  ALLOWED_ARGENT_TOOLS,
  REFUSED_ARGENT_TOOLS,
  argentArgs,
  argentHelpOrVersion,
  planArgent,
  planHostedArgent,
  prepareHostedArgentClientArgs,
  type ArgentBuiltArgs,
  type ArgentClientArtifact,
  type ArgentGesture,
  type ArgentPlan,
  type ArgentRefusal,
  type ArgentWorkspaceDevice,
  type HostedArgentArtifactOp,
  type HostedArgentPlan,
} from './plan.ts';

export const id: string = 'argent';

export const platforms: readonly HostedAgentPlatform[] = ['ios', 'android'];

export function available(env: NodeJS.ProcessEnv): boolean {
  return resolveArgentHostBin(env) !== null;
}
