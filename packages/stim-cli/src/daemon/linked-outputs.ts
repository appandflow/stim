import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import type { StimContext } from '@stim-cli/core';
import type { DaemonLadderAction } from '@stim-cli/core/state';
import { canonicalPath } from '../commands/gc/paths.ts';
import { RESERVE_RELEASED, releaseReserveWhenFull } from '../disk-reserve.ts';
import { removeTree } from '../engine/remove-tree.ts';
import { addSize, formatSize, measureDirectoryAsync, type DirectorySize } from '../fs-util.ts';
import { pluginProjectAt } from '../integrations/plugin-projects.ts';
import { projectOutputMembers, type ProjectOutputMembers } from '../integrations/project-outputs.ts';
import { bundledProjectIds } from '../integrations/projects.ts';
import { isPathPrefix, loadConfig, type Config } from '../workspace/config.ts';
import { withIdleWorkspace, type IdleWorkspaceRun } from '../workspace/in-use.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { declaredFolderProblem, regenerableDirProblem } from '../workspace/regenerable-dirs.ts';
import { nearestExisting, unseen } from './dormant-outputs.ts';
import type { IdlePassInput } from './idle.ts';
import { sourceCheckoutIdle, type StageCandidate } from './stages.ts';

const PURPOSE = 'linked checkout cleanup';
const SIZE_TIMEOUT_MS = 120_000;
const RESTORE = 'the next build of an app that links to it';

type Input = Pick<IdlePassInput, 'act' | 'log'> & {
  operation?: StimContext;
  protectedRoot?: string;
  force?: boolean;
  throttleOutputs?: boolean;
  /** Runs before each removal, outside the claims: a unit boundary of the disk owner. */
  between?: () => Promise<void>;
};
type Result = Pick<DaemonLadderAction, 'outcome' | 'bytes' | 'partial' | 'detail'>;

interface LinkedCheckout {
  path: string;
  dirs: Set<string>;
  /** The apps that link to it, each with how, and those whose link cannot be read, which may. */
  apps: Map<string, string>;
}

// @ref LLP 0002#build-output-in-a-checkout-apps-link-to -- every app that may use the checkout is as idle as the checkout
/**
 * Deletes the build output a project plugin names in the checkouts outside its projects that they link to
 * (`linkedOutputs`), once every registered app that links to one, every registered app inside it and the checkout
 * itself are idle `afterMs` by the full evidence. Each of those apps must also be among `candidates`, the idle
 * workspaces of this pass, which leaves out one whose device runs. An app whose link cannot be read counts as linking to
 * every checkout; one whose checkout does not exist links to none. It asks a plugin only when one of its apps is a
 * candidate. Each folder passes the checks of a folder a repository declares, and goes under the native-run claims
 * of all those apps after checking again. Report mode acts on nothing.
 */
export async function reduceLinkedCheckouts(
  candidates: readonly StageCandidate[],
  config: Config,
  afterMs: number,
  input: Input,
): Promise<DaemonLadderAction[]> {
  const { operation } = input;
  const idle = new Map(candidates.map((candidate) => [candidate.path, candidate]));
  const actions: DaemonLadderAction[] = [];
  for (const { project, members } of await projectOutputMembers()) {
    const apps = Object.keys(config.projects).filter(
      (root) => pluginProjectAt(root, bundledProjectIds())?.package === project.plugin,
    );
    if (!apps.some((root) => idle.has(root))) continue;
    for (const linked of await linkedCheckouts(apps, members, input)) {
      let result: Result | null;
      try {
        result = await reduceCheckout(linked, idle, config, afterMs, input);
      } catch (error) {
        if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
        operation?.signal.throwIfAborted();
        result = { outcome: 'failed', bytes: 0, detail: error instanceof Error ? error.message : String(error) };
      }
      if (!result) continue;
      const restore = result.outcome === 'done' ? { restore: RESTORE } : {};
      actions.push({ rung: 4, kind: 'delete-build-outputs', target: linked.path, ...result, ...restore });
      if (input.act)
        input.log(
          result.outcome === 'failed' ? 'warn' : 'info',
          'linked_outputs',
          `dormant stage: ${result.outcome} ${linked.path} (${formatSize(result)} freed): ${result.detail}`,
          { outcome: result.outcome, bytes: result.bytes, ...restore },
        );
    }
  }
  return actions;
}

async function linkedCheckouts(
  apps: readonly string[],
  members: ProjectOutputMembers,
  { operation, between }: Input,
): Promise<LinkedCheckout[]> {
  const checkouts = new Map<string, LinkedCheckout>();
  const unread = new Map<string, string>();
  for (const app of apps) {
    await between?.();
    const link = await members.linkedOutputs(app, { signal: operation?.signal });
    if (!link) continue;
    if ('unknown' in link) {
      unread.set(app, `may link to it (${link.unknown})`);
      continue;
    }
    if (!existsSync(link.checkout)) continue;
    const path = canonicalPath(link.checkout);
    const linked = checkouts.get(path) ?? { path, dirs: new Set(), apps: new Map() };
    checkouts.set(path, linked);
    linked.apps.set(app, 'links to it');
    for (const dir of link.dirs) linked.dirs.add(join(path, dir));
  }
  for (const linked of checkouts.values()) for (const [app, note] of unread) linked.apps.set(app, note);
  return [...checkouts.values()];
}

async function reduceCheckout(
  { path: checkout, dirs, apps }: LinkedCheckout,
  idle: ReadonlyMap<string, StageCandidate>,
  config: Config,
  afterMs: number,
  input: Input,
): Promise<Result | null> {
  const { operation } = input;
  const signal = operation?.signal;
  const present = [...dirs].filter((dir) => existsSync(dir));
  if (!present.length) return null;
  const users = new Map(apps);
  for (const key of Object.keys(config.projects))
    if (isPathPrefix(checkout, key) && existsSync(key)) users.set(key, 'lies in it');
  users.set(checkout, 'is the checkout');

  const useProblem = async (locked: boolean): Promise<string | null> => {
    for (const [path, note] of users) {
      if (input.protectedRoot && isPathPrefix(path, input.protectedRoot))
        return `${path} ${note}: this command runs there`;
      if (!locked) await input.between?.();
      const candidate = idle.get(path);
      const owner = candidate?.checkout ?? path;
      if (typeof owner !== 'string') return `${path} ${note}: ${owner.unknown}`;
      const verdict = await sourceCheckoutIdle(path, afterMs, 'idle.dormantDays', {
        operation,
        locked,
        checkout: owner,
      });
      if ('kept' in verdict) return `${path} ${note}: ${verdict.kept}`;
      if (!candidate && Object.hasOwn(config.projects, path)) return `${path} ${note}: something of it may run`;
    }
    return null;
  };
  // SwiftPM keeps git clones in `.build`: a declared folder may hold none, a `.build` only clean ones at their pins.
  const dirProblem = async (dir: string) => {
    const swift = basename(dir) === '.build';
    return (
      (await declaredFolderProblem(checkout, swift ? dirname(dir) : dir, signal)) ??
      (await regenerableDirProblem(checkout, dir, signal, { recentMs: afterMs, ...(swift ? {} : { checkout }) }))
    );
  };

  const kept: string[] = [];
  const freed: DirectorySize = { bytes: 0 };
  const used = await useProblem(false);
  if (used) return input.force ? { outcome: 'kept', bytes: 0, detail: used } : null;
  // @ref LLP 0005#a-full-disk-releases-the-reserve -- the workspace claims are writes too
  if (input.act && (await releaseReserveWhenFull(nearestExisting(workspaceDir(checkout))))) kept.push(RESERVE_RELEASED);
  let removed = 0;
  for (const dir of present) {
    await input.between?.();
    let problem = await dirProblem(dir);
    const size =
      !problem && (input.act || input.force)
        ? await measureDirectoryAsync(dir, { timeoutMs: SIZE_TIMEOUT_MS, signal })
        : null;
    if (!problem && input.act) {
      await input.between?.();
      const run = await holdingAll([...users.keys()], operation, async () => {
        const added = Object.keys(loadConfig()?.projects ?? {}).find((key) => !Object.hasOwn(config.projects, key));
        const changed = added
          ? `${added} was registered during this pass`
          : ((await useProblem(true)) ?? (await dirProblem(dir)));
        if (!changed) await unseen(dir, () => removeTree(dir, operation, signal, input.throttleOutputs ?? true));
        return changed;
      });
      problem = run.ran ? run.value : `in use: ${run.reasons.join('; ')}`;
    }
    if (problem) kept.push(`kept ${dir}: ${problem}`);
    else {
      removed += 1;
      addSize(freed, size ?? { bytes: 0 });
    }
  }
  if (!removed) return input.force ? { outcome: 'kept', bytes: 0, detail: kept.join('; ') } : null;
  const done = input.act
    ? `deleted ${formatSize(freed)} of build output that apps linking to it made`
    : input.force
      ? 'stim gc would do this'
      : 'daemon.mode report acts on nothing';
  return { outcome: input.act ? 'done' : 'would', ...freed, detail: [done, ...kept].join('; ') };
}

/** Runs `run` while this process holds the native-run claim of each of `paths` and none is in use. */
async function holdingAll<T>(
  paths: readonly string[],
  operation: StimContext | undefined,
  run: () => Promise<T>,
): Promise<IdleWorkspaceRun<T>> {
  const [path, ...rest] = paths;
  if (path === undefined) return { ran: true, value: await run() };
  const held = await withIdleWorkspace(path, () => holdingAll(rest, operation, run), { purpose: PURPOSE, operation });
  return held.ran ? held.value : { ran: false, reasons: held.reasons.map((reason) => `${path}: ${reason}`) };
}
