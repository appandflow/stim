import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { LocalAgentDoctorCheck } from '@stim-cli/agent-driver';
import { argentCallLogPath } from './call-log.ts';

export const argentDoctorFinding: LocalAgentDoctorCheck = ({
  env,
  home,
  localIosSimulator,
  installed,
  packageResolvable,
}) => {
  if (!localIosSimulator) return null;
  const callLog = argentCallLogPath(env, home);
  const argentHome = env.ARGENT_HOME_DIR?.trim() ? resolve(env.ARGENT_HOME_DIR.trim()) : join(home, '.argent');
  try {
    if (statSync(callLog).isFile()) return null;
  } catch {}
  if (!existsSync(argentHome) && !installed() && !packageResolvable('@swmansion/argent')) return null;
  return {
    code: 'argent-call-log',
    level: 'note',
    title: 'Stim finds no Argent MCP call log',
    detail: `Argent is set up on this machine or in this project, but ${callLog} is not a file. Argent's MCP server writes it once an editor connects, at ARGENT_MCP_LOG, else in ARGENT_HOME_DIR, else in ~/.argent; \`argent run\` never does. Until Stim finds it, \`stim logs --source agent\` shows no Argent calls.`,
    fix: "If an editor has connected Argent's MCP server and its config sets ARGENT_MCP_LOG or ARGENT_HOME_DIR, set the same location, as an absolute path, in the environment Stim runs in.",
  };
};
