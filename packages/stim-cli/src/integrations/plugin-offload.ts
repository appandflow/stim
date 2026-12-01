import { isJsonObject } from '@stim-cli/core/state';
import type { IosPluginCheckout } from './plugin-ios.ts';

const CHECKOUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SIBLING = /^(?:\.\.\/){1,16}(?:(?!\.\.?\/)[A-Za-z0-9._-]{1,100}\/){0,16}(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

/**
 * The checkout layout of a plugin's offloaded build as a build machine accepts it: a plain ASCII folder name, and a
 * relative path to the second checkout made only of leading `../` segments and plain names; null otherwise.
 */
export function pluginCheckoutParam(value: unknown): IosPluginCheckout | null {
  if (!isJsonObject(value)) return null;
  const { name, sibling = null } = value;
  if (typeof name !== 'string' || !CHECKOUT_NAME.test(name)) return null;
  if (sibling !== null && (typeof sibling !== 'string' || !SIBLING.test(sibling))) return null;
  return { name, sibling };
}
