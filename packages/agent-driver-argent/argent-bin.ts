import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const ARGENT_BIN_ENV = 'STIM_ARGENT_BIN';
const JS_ENTRY = /\.(?:mjs|cjs|js)$/i;

export interface ArgentHostInvocation {
  command: string;
  args: string[];
}

function invokeReal(path: string): ArgentHostInvocation | null {
  try {
    const real = realpathSync(path);
    if (!statSync(real).isFile()) return null;
    accessSync(real, constants.R_OK);
    if (JS_ENTRY.test(real)) return { command: process.execPath, args: [real] };
    if (process.platform !== 'win32') accessSync(real, constants.X_OK);
    return { command: real, args: [] };
  } catch {
    return null;
  }
}

/**
 * Resolves `argent` on a hosting Mac: checks `STIM_ARGENT_BIN`, then `PATH`, then fixed install folders
 * (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) so LaunchAgent servers with minimal PATH still find it.
 */
export function resolveArgentHostBin(env: NodeJS.ProcessEnv): ArgentHostInvocation | null {
  const explicit = env[ARGENT_BIN_ENV]?.trim();
  if (explicit) return invokeReal(explicit);

  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const home = env.HOME || homedir();
  const candidates = [
    ...pathDirs.map((dir) => join(dir, 'argent')),
    join(home, '.local', 'bin', 'argent'),
    '/opt/homebrew/bin/argent',
    '/usr/local/bin/argent',
  ];
  for (const candidate of candidates) {
    const found = invokeReal(candidate);
    if (found) return found;
  }
  return null;
}
