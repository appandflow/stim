import type { PressureLevel } from '@stim-cli/core/state';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Minimum idle window under critical pressure so active writes finish cleanly. */
const CRITICAL_IDLE_FLOOR_MS = 2 * MINUTE_MS;

const BUILD_OUTPUT_HIGH_MS = 2 * HOUR_MS;
const LINKED_DEPENDENCY_NORMAL_DAYS = 7;
const LINKED_DEPENDENCY_HIGH_MS = 2 * DAY_MS;
const SOURCE_DEPENDENCY_NORMAL_DAYS = 14;
const SOURCE_DEPENDENCY_HIGH_MS = 5 * DAY_MS;
const SOURCE_DEPENDENCY_CRITICAL_MS = 1 * DAY_MS;
const RUNTIME_NORMAL_DAYS = 14;
const RUNTIME_HIGH_DAYS = 3;
const RUNTIME_CRITICAL_DAYS = 1;

/**
 * Pressure-scaled staleness age in milliseconds for build outputs (`target/`, SwiftPM `.build/`,
 * Gradle `build/`, `.cxx`, `.next`, DerivedData):
 * - normal: `normalDays` (default 3 days)
 * - high: 2 hours (capped by `normalDays` when shorter)
 * - critical: 2 minutes (0m target with 2m active-write safety floor)
 */
export function buildOutputStalenessMs(level: PressureLevel, normalDays = 3): number {
  if (normalDays <= 0) return 0;
  const normalMs = normalDays * DAY_MS;
  if (level === 'normal') return normalMs;
  if (level === 'high') return Math.min(BUILD_OUTPUT_HIGH_MS, normalMs);
  return Math.min(CRITICAL_IDLE_FLOOR_MS, normalMs);
}

/**
 * Pressure-scaled staleness age in milliseconds for linked-worktree `node_modules` and `Pods`:
 * - normal: `dormantMs` (default 7 days)
 * - high: 2 days (capped by `dormantMs` when shorter)
 * - critical: 2 minutes (0m target with 2m active-write safety floor)
 */
export function linkedDependencyStalenessMs(
  level: PressureLevel,
  dormantMs: number = LINKED_DEPENDENCY_NORMAL_DAYS * DAY_MS,
): number {
  if (dormantMs <= 0) return 0;
  if (level === 'normal') return dormantMs;
  if (level === 'high') return Math.min(LINKED_DEPENDENCY_HIGH_MS, dormantMs);
  return Math.min(CRITICAL_IDLE_FLOOR_MS, dormantMs);
}

/**
 * Pressure-scaled staleness age in milliseconds for source-checkout `node_modules` and `Pods`:
 * - normal: `sourceDormantMs` (default 14 days)
 * - high: 5 days (capped by `sourceDormantMs` when shorter)
 * - critical: 1 day (capped by `sourceDormantMs` when shorter)
 */
export function sourceDependencyStalenessMs(
  level: PressureLevel,
  sourceDormantMs: number = SOURCE_DEPENDENCY_NORMAL_DAYS * DAY_MS,
): number {
  if (sourceDormantMs <= 0) return 0;
  if (level === 'normal') return sourceDormantMs;
  if (level === 'high') return Math.min(SOURCE_DEPENDENCY_HIGH_MS, sourceDormantMs);
  return Math.min(SOURCE_DEPENDENCY_CRITICAL_MS, sourceDormantMs);
}

/**
 * Pressure-scaled staleness age in days for unused iOS Simulator runtimes and unused Android system images:
 * - normal: at least 14 days (or `olderThanDays` when larger; 0 turns age removals off)
 * - high: 3 days
 * - critical: 1 day
 */
export function runtimeStalenessDays(level: PressureLevel, olderThanDays = 3): number | null {
  if (olderThanDays <= 0) return null;
  if (level === 'normal') return Math.max(olderThanDays, RUNTIME_NORMAL_DAYS);
  if (level === 'high') return RUNTIME_HIGH_DAYS;
  return RUNTIME_CRITICAL_DAYS;
}
