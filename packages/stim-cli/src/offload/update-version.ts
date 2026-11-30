import { isJsonObject } from '@stim-cli/core/state';
import { compareVersions } from '../../bin/route.mjs';

export interface Packument {
  'dist-tags': Partial<Record<'latest' | 'next', string>>;
  versions: Record<string, { peer?: number }>;
}

/** The `dist-tags` and `versions` of `npm view stim dist-tags versions --json`; anything else reads as empty. */
export function parsePackument(output: string): Packument {
  const record: unknown = JSON.parse(output);
  const result: Packument = { 'dist-tags': {}, versions: {} };
  if (!isJsonObject(record)) return result;
  if (Array.isArray(record.versions))
    for (const version of record.versions) if (typeof version === 'string') result.versions[version] = {};
  if (isJsonObject(record['dist-tags'])) result['dist-tags'] = record['dist-tags'];
  return result;
}

export function pickUpdateVersion(packument: Packument, channel: 'latest' | 'next', peer: number): string | null {
  const tip = packument['dist-tags'][channel];
  if (!tip) return null;
  return (
    Object.entries(packument.versions)
      .filter(([version, metadata]) => {
        const order = compareVersions(version, tip);
        return (
          order !== null &&
          order <= 0 &&
          (channel === 'next' || !version.includes('-')) &&
          (metadata.peer === undefined ? version === tip : metadata.peer >= peer)
        );
      })
      .map(([version]) => version)
      .toSorted((a, b) => compareVersions(b, a) ?? 0)[0] ?? null
  );
}
