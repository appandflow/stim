import { delimiter } from 'node:path';
import {
  meetsNodePinMajor,
  projectNodeBin,
  projectNodePin,
  resolveNodePinSpec,
  satisfiesNodePin,
} from '@stim-cli/core/toolchain';
import { getExecutor } from '../../exec.ts';

/** The version of the `node` that `env`'s `PATH` runs. */
export function pathNodeVersion(env: NodeJS.ProcessEnv): string | null {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) childEnv[key] = value;
  return getExecutor().runFileQuiet('node', ['-p', 'process.versions.node'], { timeoutMs: 5000, env: childEnv });
}

/**
 * `env` with the Node `projectNodeBin` picks for the pin in `root`, or the nearest directory above it up to `top`
 * (`.nvmrc`, `.node-version`, `.tool-versions` or Volta), first on `PATH`, for the processes Stim starts that run the
 * project's own Node code. It changes nothing when the project pins no Node, when no install fits the pin, or when
 * the `node` already on `PATH` satisfies it: matching the pin, or, when no install matches it, of its major and not
 * older than it.
 */
export function withProjectNode(
  root: string,
  env: NodeJS.ProcessEnv,
  {
    nodeVersion = pathNodeVersion,
    top = root,
  }: { nodeVersion?: (env: NodeJS.ProcessEnv) => string | null; top?: string } = {},
): {
  env: NodeJS.ProcessEnv;
  pinned: { bin: string; version: string; pin: string; spec: string; match: 'exact' | 'major' } | null;
} {
  const pinned = projectNodeBin(root, env, undefined, top);
  if (!pinned) return { env, pinned: null };
  const current = nodeVersion(env);
  if (
    current &&
    (satisfiesNodePin(current, pinned.spec) || (pinned.match === 'major' && meetsNodePinMajor(current, pinned.spec)))
  )
    return { env, pinned: null };
  return {
    env: { ...env, PATH: [pinned.bin, ...(env.PATH ?? '').split(delimiter).filter(Boolean)].join(delimiter) },
    pinned,
  };
}

/**
 * Why the project's own Node code may have failed under `env`: the pin that `root`, or the nearest directory above it
 * up to `top`, sets when neither an install nor the `node` on `PATH` fits it as `withProjectNode` decides, else null.
 */
export function unmetNodePin(
  root: string,
  env: NodeJS.ProcessEnv,
  {
    nodeVersion = pathNodeVersion,
    top = root,
  }: { nodeVersion?: (env: NodeJS.ProcessEnv) => string | null; top?: string } = {},
): string | null {
  const pin = projectNodePin(root, undefined, top);
  if (!pin || projectNodeBin(root, env, undefined, top)) return null;
  const spec = resolveNodePinSpec(pin.spec, env);
  const current = nodeVersion(env) ?? 'unknown';
  if (!spec)
    return `Stim cannot resolve ${pin.file} ${pin.spec} through nvm's aliases, so Node ${current} on PATH ran.`;
  if (satisfiesNodePin(current, spec) || meetsNodePinMajor(current, spec)) return null;
  return `Node ${current} on PATH does not satisfy ${pin.file} ${pin.spec}, and no installed Node does.`;
}

type ProjectNodePin = NonNullable<ReturnType<typeof withProjectNode>['pinned']>;

/** The log line naming the Node `withProjectNode` put first on `PATH` and the pin it stands for. */
export function projectNodeLine(pinned: ProjectNodePin): string {
  const line = `Node ${pinned.version} from ${pinned.bin}, for ${pinned.pin} ${pinned.spec}`;
  return pinned.match === 'major'
    ? `${line} (no install has ${pinned.spec}; the newest ${pinned.version.split('.')[0]}.x not older than it)`
    : line;
}

export function devServerNodeLine(server: string, pinned: ProjectNodePin, runWithOwnNode: boolean): string {
  const pin = projectNodeLine(pinned);
  return runWithOwnNode
    ? `${server} runs on Stim's Node ${process.versions.node} at ${process.execPath}. Stim put ${pin} first on PATH for child processes.`
    : `${server} runs on ${pin}`;
}

/**
 * The refusal for a local native build whose `PATH` Node does not fit the installed Node that `root`, or the nearest
 * directory above it up to `top`, pins, as `withProjectNode` decides; null when the pin is missing, not installed, or
 * already met.
 */
export function nodePinBuildRefusal(
  root: string,
  env: NodeJS.ProcessEnv,
  {
    nodeVersion = pathNodeVersion,
    top = root,
  }: { nodeVersion?: (env: NodeJS.ProcessEnv) => string | null; top?: string } = {},
): { code: 'STIM_BUILD_FAILED'; message: string; remedy: string } | null {
  let current: string | null = null;
  const { pinned } = withProjectNode(root, env, {
    top,
    nodeVersion: (probed) => (current = nodeVersion(probed)),
  });
  if (!pinned) return null;
  return {
    code: 'STIM_BUILD_FAILED',
    message: `Node ${current ?? 'unknown'} on PATH does not satisfy ${pinned.pin} ${pinned.spec}, so the native build would run the project's Node code on it.`,
    remedy: `Put the pinned Node first on PATH and run the command again in that same shell, for example \`nvm use ${pinned.version} && <command>\` (Node ${pinned.version} is installed for ${pinned.pin} ${pinned.spec}).`,
  };
}
