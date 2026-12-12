import { isJsonObject, readHostedAppMetadata, readHostedSessions } from '@stim-cli/core/state';
import type { Finding } from '../diagnostics/doctor.ts';
import { loadConfig } from '../workspace/config.ts';

function hostedAgentDriverFinding(driver: unknown, apps: number): Finding | null {
  if (apps === 0 || (driver !== undefined && driver !== 'none')) return null;
  return {
    code: 'hosted-agent-driver',
    level: 'note',
    title: `${apps === 1 ? 'A hosted app runs' : `${apps} hosted apps run`} with no agent driver`,
    detail:
      "The client's coding agent cannot drive these apps because `hosting.agentDriver` is none. Set it to `auto`, `agent-device`, or `argent` to allow hosted commands over stim-server RPC.",
    fix: 'stim settings set hosting.agentDriver auto (or agent-device / argent)',
  };
}

function runningHostedApps(): number {
  try {
    return readHostedSessions().filter((session) => {
      if (!['macos', 'ios', 'android'].includes(session.platform) || session.state !== 'ready' || !session.appAttempt)
        return false;
      try {
        return readHostedAppMetadata(session.id, session.appAttempt).state === 'installed';
      } catch {
        return false;
      }
    }).length;
  } catch {
    return 0;
  }
}

/** Notes installed hosted apps on this machine while `hosting.agentDriver` disables hosted agent control. */
export function inspectHostedAgentDriver(): Finding | null {
  const hosting = loadConfig()?.hosting;
  return hostedAgentDriverFinding(isJsonObject(hosting) ? hosting.agentDriver : undefined, runningHostedApps());
}
