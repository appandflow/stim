import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function argentHomeDir(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  const argentHome = env.ARGENT_HOME_DIR?.trim();
  return argentHome ? resolve(argentHome) : join(home, '.argent');
}

/**
 * Argent's MCP call log: `ARGENT_MCP_LOG`, else `mcp-calls.log` in `ARGENT_HOME_DIR`, else in `~/.argent`
 * (software-mansion/argent `packages/argent-mcp/src/mcp-server.ts`, `configuration-core/src/home.ts`). The MCP
 * server reads these from its own environment, which its editor config sets; Stim can only read its own.
 */
export function argentCallLogPath(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  const log = env.ARGENT_MCP_LOG?.trim();
  if (log) return resolve(log);
  return join(argentHomeDir(env, home), 'mcp-calls.log');
}

/** Argent's persisted remote link file (`packages/argent-tools-client/src/link-config.ts`). */
export function argentLinkConfigPath(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  return join(argentHomeDir(env, home), 'link.json');
}
