import os from 'node:os';
import path from 'node:path';
import { ambientContext, ambientEnv } from './context.ts';

const warnedRelative = new Set<string>();

export function absoluteEnvPath(
  name: 'STIM_HOME' | 'STIM_BUILD_CACHE' | 'STIM_METRO_CACHE',
  env: NodeJS.ProcessEnv = ambientEnv(),
): string | null {
  const value = env[name];
  if (!value) return null;
  if (path.isAbsolute(value)) return value;
  if (!warnedRelative.has(name)) {
    warnedRelative.add(name);
    process.emitWarning(`${name}=${value} is not an absolute path and is ignored.`, { code: 'STIM_RELATIVE_PATH' });
  }
  return null;
}

export function configDir(): string {
  return ambientContext()?.home ?? (absoluteEnvPath('STIM_HOME') || path.join(os.homedir(), '.stim'));
}
