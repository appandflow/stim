import type { StatusPayload } from '@stim-cli/core/state';

/**
 * The `stim status --current --json` payload: `environments` holds only the entry marked `current`, `archived` is
 * left out and `unprovisionedWorktrees` is empty; the machine-wide sections stay whole.
 */
export function currentOnly(payload: StatusPayload): StatusPayload {
  const { archived: _archived, ...rest } = payload;
  return {
    ...rest,
    environments: payload.environments.filter((environment) => environment.current),
    unprovisionedWorktrees: [],
  };
}
