import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { exactClean } from './exact-clean.ts';
import { LEDGER } from './exact-outputs.ts';
import type { OutputUse, ProjectOutputMembers } from './project-outputs.ts';

const RECENT = "Exact's ledger stamps a unit in that time";

/**
 * Exact's `.exact-sweep.json` ledger (`{ units: { "<profile>#<hash>": ms } }`): the stamp of each unit and the newest
 * per profile, which Exact refreshes from the fingerprint files a build read. Null when the text is not that shape.
 */
function parseSweepLedger(
  text: string,
): { units: Map<string, number>; newest: Map<string, number>; at: number | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const units = isRecord(parsed) ? parsed.units : undefined;
  if (!isRecord(units)) return null;
  const stamps = new Map<string, number>();
  const newest = new Map<string, number>();
  for (const [key, at] of Object.entries(units)) {
    const profile = key.split('#')[0];
    if (!profile || typeof at !== 'number' || !Number.isFinite(at)) return null;
    stamps.set(key, at);
    newest.set(profile, Math.max(newest.get(profile) ?? 0, at));
  }
  const at = isRecord(parsed) && typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : null;
  return { units: stamps, newest, at };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The newest stamp per profile in the ledger of the Cargo `target/` `dir`; none when it has no ledger. */
function ledgerUse(dir: string): OutputUse {
  const ledgerPath = join(dir, LEDGER);
  if (!lstatSync(ledgerPath, { throwIfNoEntry: false })) return { entry: LEDGER, lastUse: new Map(), recent: RECENT };
  let text: string;
  try {
    text = readFileSync(ledgerPath, 'utf8');
  } catch {
    return { entry: LEDGER, unknown: `Exact's ${ledgerPath} cannot be read` };
  }
  const ledger = parseSweepLedger(text);
  return ledger
    ? { entry: LEDGER, lastUse: ledger.newest, recent: RECENT }
    : { entry: LEDGER, unknown: `Exact's ${ledgerPath} is not a unit ledger` };
}

export const exactOutputMembers: ProjectOutputMembers = {
  outputUse: ledgerUse,
  cleanOutput: (dir, options) => exactClean(dirname(dir), options),
};
