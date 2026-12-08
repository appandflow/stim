import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const STIM_VERSION: string = manifest.version;

/** The lowest Node version that runs Stim, from `engines.node` (`>=X.Y.Z`). */
export const STIM_NODE_FLOOR: string = manifest.engines.node.replace(/^>=/, '');
