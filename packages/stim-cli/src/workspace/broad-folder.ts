import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { parse, sep } from 'node:path';

export function canonicalHome(): string {
  try {
    return realpathSync(homedir());
  } catch {
    return homedir();
  }
}

/** The home directory, any folder holding it (such as `/Users`) and the filesystem root are too broad to manage. */
export function isBroadFolder(folder: string, home: string = canonicalHome()): boolean {
  return folder === parse(folder).root || home === folder || home.startsWith(`${folder}${sep}`);
}
