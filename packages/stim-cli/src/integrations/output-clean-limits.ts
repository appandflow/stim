/** How long a project type's cleaner may take to find itself; Exact's runs `bun exact.mjs help` to name its checkout. */
export const OUTPUT_CLEANER_LOOKUP_TIMEOUT_MS = 60_000;
/** How long a project type's clean may take; Exact's waits up to 60 seconds for its sweep's lock before it reports busy. */
export const OUTPUT_CLEAN_TIMEOUT_MS = 180_000;
/** How long one call of a project type's cleaner may take, dry run or clean: the lookup, then the clean. */
export const OUTPUT_CLEAN_CALL_TIMEOUT_MS: number = OUTPUT_CLEANER_LOOKUP_TIMEOUT_MS + OUTPUT_CLEAN_TIMEOUT_MS;
