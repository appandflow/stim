import { realpath, realpathSync } from 'fs';
import { promisify } from 'node:util';
import { resolve } from 'path';
import { storageBlocked } from '@stim-cli/core/state';

export function canonicalPath(p: string): string {
  if (storageBlocked(p)) return resolve(p);
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

// Node's promise realpath expands Windows short paths; callback spelling matches realpathSync: https://github.com/nodejs/node/issues/37737.
export const realpathAsync: (path: string) => Promise<string> = promisify(realpath);
