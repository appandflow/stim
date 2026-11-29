import { delimiter, dirname } from 'node:path';
import { getExecutor } from '../exec.ts';

export const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org/';

/** `env` with PATH led by the directory of the Node running stim, where npm and the `node` its shebang names live. */
export function npmEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  return { [key]: [dirname(process.execPath), env[key]].filter(Boolean).join(delimiter) };
}

export async function npmChannelVersion(
  channel: string,
  timeoutMs: number,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return (
    await getExecutor().runFileAsync('npm', ['view', `stim@${channel}`, 'version'], {
      cwd,
      timeoutMs,
      env: npmEnv(env),
    })
  ).trim();
}
