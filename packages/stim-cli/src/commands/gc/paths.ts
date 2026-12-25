import { realpath, realpathSync } from 'fs';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { parse, resolve, sep } from 'path';

export function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** The home directory, any folder holding it (such as `/Users`) and the filesystem root are too broad to manage. */
export function isBroadFolder(folder: string, home: string = canonicalPath(homedir())): boolean {
  return folder === parse(folder).root || home === folder || home.startsWith(`${folder}${sep}`);
}

// Node's promise realpath expands Windows short paths; callback spelling matches realpathSync: https://github.com/nodejs/node/issues/37737.
export const realpathAsync: (path: string) => Promise<string> = promisify(realpath);
