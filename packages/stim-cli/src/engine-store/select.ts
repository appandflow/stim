import { compareVersions } from '../../bin/route.mjs';
import type { Current, StoreState } from './store.ts';

export const majorOf = (version: string): string => version.split('.')[0] ?? '';

export const badInMajor = (bad: StoreState['bad'], version: string): StoreState['bad'] =>
  bad.filter((each) => majorOf(each.version) === majorOf(version));

/** The newest version a crash loop marked bad, or undefined. */
export const newestBad = (bad: StoreState['bad']): string | undefined =>
  bad
    .map((each) => each.version)
    .toSorted((a, b) => compareVersions(a, b) ?? 0)
    .at(-1);

/**
 * Why `engine-select` keeps the engine off `target`, or null. Unattended promotions stop at a pin, at or below the
 * newest build marked bad, at a version that is not newer, and at a prerelease while the engine follows `latest`;
 * a person's `stim engine use|update|rollback` is `explicit` and passes. An `exactRequest` may be a prerelease on
 * either channel. A Desktop update authorized to clear a pin still checks bad builds and version order.
 */
export function promotionRefusal(
  target: { version: string },
  current: Current | null,
  bad: StoreState['bad'],
  explicit: boolean,
  exactRequest: boolean = false,
  allowPinned: boolean = false,
): string | null {
  if (explicit) return null;
  if (!current) return 'no engine is installed; run stim engine install';
  if (current.pinned && !allowPinned)
    return `the engine is pinned at ${current.version} (${current.pinReason}); run stim engine update to resume updates`;
  const worst = newestBad(bad);
  if (worst && (compareVersions(target.version, worst) ?? 1) <= 0)
    return `${target.version} is marked bad (crash loop); the engine stays on ${current.version}`;
  if ((compareVersions(target.version, current.version) ?? 0) <= 0)
    return `${target.version} is not newer than the engine (${current.version})`;
  if (target.version.includes('-') && current.channel === 'latest' && !exactRequest)
    return `${target.version} is a prerelease and the engine follows latest; run stim engine use --channel next`;
  return null;
}
