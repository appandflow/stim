/**
 * Cleanup rows and worktrees that take less than this many bytes are housekeeping: the `stim gc` summary, Stim
 * Desktop and the phone fold them into one row. A decimal megabyte, the unit the apps print, so a size they show as
 * "1 MB" is never folded.
 */
export const SIGNIFICANT_CLEANUP_BYTES = 1_000_000;

/**
 * Whether a cleanup row or a worktree is listed on its own rather than folded into the housekeeping row: it removes a
 * worktree, takes at least {@link SIGNIFICANT_CLEANUP_BYTES}, or its size is unknown (`null`). A record that frees
 * nothing passes `0`.
 */
export function isSignificantCleanup(bytes: number | null, removesWorktree = false): boolean {
  return removesWorktree || bytes === null || bytes >= SIGNIFICANT_CLEANUP_BYTES;
}
