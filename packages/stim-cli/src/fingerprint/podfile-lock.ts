import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { pathPattern, sha1, splitChecksums } from '../workspace/pods-relocate.ts';
import { gitLocationOnDisk, sourceCheckoutOnDisk } from '../workspace/worktree.ts';

const CHECKOUT_PLACEHOLDER = '<stim-checkout>';
const CHECKSUM_LINE = /^( {2}"?)([^":\s]+)("?: )([0-9a-f]{40})$/gm;

function checkoutRootOf(dir: string): string | null {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return current;
    if (dirname(current) === current) return null;
  }
}

function checkoutRoots(projectRoot: string): string[] {
  const given = resolve(projectRoot);
  let real = given;
  try {
    real = realpathSync(given);
  } catch {}
  const candidates = [given, real];
  for (const start of [given, real]) {
    const top = checkoutRootOf(start);
    if (top) candidates.push(top);
  }
  return [...new Set(candidates)].toSorted((a, b) => b.length - a.length);
}

function inSourceCheckout(projectRoot: string): ((podspec: string) => string) | null {
  const location = gitLocationOnDisk(projectRoot);
  const source = location && sourceCheckoutOnDisk(location.commonDir);
  if (!location || !source || source === location.path) return null;
  const pattern = pathPattern(location.path, 'g');
  return (podspec) => podspec.replace(pattern, () => source);
}

/** A podspec whose checksum the client neutralized, so a machine without its Pods can verify the same replacement. */
export interface NeutralPodspec {
  /** The podspec json with each checkout path replaced by the placeholder. */
  neutral: string;
  /** The text each placeholder of `neutral` replaced, in order. */
  paths: string[];
}

const POD_NAME = /^[\w.+-]+$/;

function neutralPodspecs(
  entries: ReadonlyMap<string, string>,
  podsDir: string,
  projectRoot: string,
): Map<string, { neutral: string; verified: string }> {
  let patterns: RegExp[] | null = null;
  let toSource: ((podspec: string) => string) | null | undefined;
  const found = new Map<string, { neutral: string; verified: string }>();
  for (const [pod, checksum] of entries) {
    if (!POD_NAME.test(pod)) continue;
    let podspec: string;
    try {
      podspec = readFileSync(join(podsDir, 'Local Podspecs', `${pod}.podspec.json`), 'utf-8');
    } catch {
      continue;
    }
    let verified = podspec;
    if (sha1(podspec) !== checksum) {
      if (toSource === undefined) toSource = inSourceCheckout(projectRoot);
      if (!toSource) continue;
      verified = toSource(podspec);
      if (sha1(verified) !== checksum) continue;
    }
    patterns ??= checkoutRoots(projectRoot).map((root) => pathPattern(root, 'g'));
    const neutral = patterns.reduce((value, pattern) => value.replace(pattern, () => CHECKOUT_PLACEHOLDER), podspec);
    if (neutral !== podspec) found.set(pod, { neutral, verified });
  }
  return found;
}

function filled({ neutral, paths }: NeutralPodspec): string | null {
  const parts = neutral.split(CHECKOUT_PLACEHOLDER);
  if (
    paths.length === 0 ||
    parts.length !== paths.length + 1 ||
    !paths.every((path) => posix.isAbsolute(path) && !/["\n\0]/.test(path))
  )
    return null;
  return parts.reduce((text, part, index) => `${text}${paths[index - 1]}${part}`);
}

function placeholderPaths(neutral: string, verified: string): string[] | null {
  const [head = '', ...rest] = neutral.split(CHECKOUT_PLACEHOLDER);
  const paths: string[] = [];
  let at = head.length;
  for (const [index, part] of rest.entries()) {
    const end = index === rest.length - 1 ? verified.length - part.length : verified.indexOf(part, at + 1);
    if (end <= at) return null;
    paths.push(verified.slice(at, end));
    at = end + part.length;
  }
  return filled({ neutral, paths }) === verified ? paths : null;
}

/**
 * `text` with the checksum of each pod whose podspec names the checkout path replaced by the checksum of that podspec
 * with the path neutralized, so two checkouts of one commit that each ran `pod install` hash alike. Only a checksum
 * equal to the sha1 of its own `Pods/Local Podspecs/<pod>.podspec.json` is replaced, or in a linked worktree whose
 * carried Pods were moved to its path, the sha1 of that podspec with the worktree's path put back to the source
 * checkout's. A pod without such a podspec here is replaced from `supplied` only when its checksum equals the sha1 of
 * the supplied neutral podspec with its paths put back.
 */
export function canonicalPodfileLock(
  text: string,
  podsDir: string,
  projectRoot: string,
  supplied: Readonly<Record<string, NeutralPodspec>> = {},
): string {
  const parsed = splitChecksums(text);
  if (!parsed) return text;
  const replaced = new Map(
    [...neutralPodspecs(parsed.entries, podsDir, projectRoot)].map(([pod, { neutral }]) => [pod, sha1(neutral)]),
  );
  for (const [pod, podspec] of Object.entries(supplied)) {
    const checksum = parsed.entries.get(pod);
    if (checksum === undefined || replaced.has(pod)) continue;
    const original = filled(podspec);
    if (original !== null && sha1(original) === checksum) replaced.set(pod, sha1(podspec.neutral));
  }
  if (replaced.size === 0) return text;
  const blockEnd = text.length - parsed.after.length;
  const block = text
    .slice(parsed.before.length, blockEnd)
    .replace(CHECKSUM_LINE, (line, open: string, pod: string, close: string) => {
      const checksum = replaced.get(pod);
      return checksum === undefined ? line : `${open}${pod}${close}${checksum}`;
    });
  return text.slice(0, parsed.before.length) + block + text.slice(blockEnd);
}

/** The podspecs `canonicalPodfileLock` neutralizes in `text`, in the form a build worker verifies them in. */
export function neutralizedPodspecs(
  text: string,
  podsDir: string,
  projectRoot: string,
): Record<string, NeutralPodspec> {
  const parsed = splitChecksums(text);
  if (!parsed) return {};
  const result: Record<string, NeutralPodspec> = {};
  for (const [pod, { neutral, verified }] of neutralPodspecs(parsed.entries, podsDir, projectRoot)) {
    const paths = placeholderPaths(neutral, verified);
    if (paths) result[pod] = { neutral, paths };
  }
  return result;
}
