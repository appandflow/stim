import type { ProjectOutputs } from './project-outputs.ts';

export const LEDGER = '.exact-sweep.json';

export const exactOutputs: ProjectOutputs = {
  id: 'exact',
  name: 'Exact',
  markers: ['exact.mjs', 'app.json'],
  outputs: [
    {
      dir: 'target',
      beside: ['exact.mjs'],
      deletedWhole: true,
      // Exact's dep-info check (exact2 scripts/cargo-dep-info.mjs) fails every build in a target/ built at another path.
      notCopied:
        "Exact refuses a Cargo target/ built in another checkout, so this worktree's first build compiles its own",
      ownedEntries: [LEDGER, `${LEDGER}.lock`, 'web-receipts', 'native-receipts', 'receipts', 'traces'],
      keptFiles: [`${LEDGER}.lock`],
      unenteredDirs: ['.apple-cargo-locks'],
      notProfiles: ['.exact-swept'],
      useRecord: LEDGER,
    },
  ],
  caches: [{ inHome: ['.cache', 'exact'], label: "Exact's shared cache", note: '(when no Exact build runs)' }],
  statusLabel: 'exact',
  headroomGb: { ios: 20 },
};
