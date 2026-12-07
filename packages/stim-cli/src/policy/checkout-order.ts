/** A linked worktree, or a source checkout: the one new worktrees are created and warmed from. */
export type CheckoutRole = 'linked' | 'source';

const RANK: Record<CheckoutRole, number> = { linked: 0, source: 1 };

/** Linked worktrees before source checkouts, keeping the given order within each role. */
export function linkedFirst<T extends { role: CheckoutRole }>(items: readonly T[]): T[] {
  return items.toSorted((a, b) => RANK[a.role] - RANK[b.role]);
}

/**
 * Whether a source checkout's node_modules and Pods are candidates now: once it has been idle `dormantMs`
 * (`idle.sourceDormantDays`; 0 never). Linked worktrees are taken before it.
 */
export function sourceDependenciesDue({ idleMs, dormantMs }: { idleMs: number; dormantMs: number }): boolean {
  return dormantMs > 0 && idleMs >= dormantMs;
}
