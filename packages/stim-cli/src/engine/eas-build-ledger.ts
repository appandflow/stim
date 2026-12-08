import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { easBuildLedgerFile, easBuildLedgerLock, readEasBuildLedger, type EasBuildClaim } from '@stim-cli/core/state';
import { withDirLockAsync } from '../dir-lock.ts';

/** Applies `change` to the EAS builds ledger under its lock; throws when the ledger is unreadable. */
export async function changeEasBuildLedger(
  root: string,
  change: (claims: Map<string, EasBuildClaim>) => void,
): Promise<void> {
  await withDirLockAsync(
    easBuildLedgerLock(root),
    () => {
      const current = readEasBuildLedger(root);
      const file = easBuildLedgerFile(root);
      if (!current.safe) throw new Error(`The EAS builds ledger ${file} is unreadable.`);
      change(current.claims);
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, claims: Object.fromEntries(current.claims) }, null, 2)}\n`);
      try {
        renameSync(tmp, file);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    { ensureParent: () => mkdirSync(root, { recursive: true }) },
  );
}
