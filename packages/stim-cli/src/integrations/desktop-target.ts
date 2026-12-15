import { isJsonObject } from '@stim-cli/core/state';

export function hasDesktopTarget(value: unknown): boolean {
  return (
    isJsonObject(value) &&
    (typeof value.product === 'string' ||
      typeof value.executable === 'string' ||
      typeof value.buildCommand === 'string')
  );
}
