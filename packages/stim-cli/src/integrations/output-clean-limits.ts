/** How long a project type's cleaner may take to list what it would remove; Exact's runs `bun exact.mjs help` first. */
export const OUTPUT_DRY_RUN_TIMEOUT_MS = 60_000;
/** How long a project type's clean may take; Exact's waits up to 60 seconds for its sweep's lock before it reports busy. */
export const OUTPUT_CLEAN_TIMEOUT_MS = 180_000;
