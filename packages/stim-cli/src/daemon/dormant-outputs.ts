import { removeTree } from '../engine/remove-tree.ts';
import { existsSync } from 'node:fs';
import { stat, utimes } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import type { StimContext } from '@stim-cli/core';
import { type DaemonLadderAction, type GcMark, type GcMarkCandidate, storageBlocked } from '@stim-cli/core/state';
import { workspaceOutputPaths } from '../commands/gc/workspaces.ts';
import { RESERVE_RELEASED, releaseReserveWhenFull } from '../disk-reserve.ts';
import { withWorkspaceProcessLock, workspaceProcessLockError } from '../engine/workspace-process-lock.ts';
import { addSize, formatSize, measureDirectoryAsync, type DirectorySize } from '../fs-util.ts';
import { projectOutputMembers } from '../integrations/project-outputs.ts';
import { usableMetroStore } from '../stimd/metro/metro-store.ts';
import {
  deleteCargoTarget,
  ownerKeep,
  recentTargetUse,
  removablePaths,
  type CargoTrimResult,
} from '../workspace/cargo-target.ts';
import { isPathPrefix, loadConfig, type Config } from '../workspace/config.ts';
import { realpathAsync } from '../commands/gc/paths.ts';
import { answered } from '../workspace/bounded-read.ts';
import { discoveredReads, type DiscoveredReads } from '../workspace/discovered-reads.ts';
import { withIdleWorkspace } from '../workspace/in-use.ts';
import { workspaceDir } from '../workspace/paths.ts';
import {
  cargoTargetDirsAsync,
  cargoTargetProblem,
  declaredCheckoutAsync,
  existingBuildDirKindsAsync,
  isBuildDirPath,
  isBuildDirPathAsync,
  regenerableDirProblem,
} from '../workspace/regenerable-dirs.ts';
import { lockReason, worktreeLockAsync } from '../workspace/worktree.ts';
import { idleOutputs, type IdlePassInput } from './idle.ts';
import { dormantAfterMs, sourceCheckoutIdle, stillIdle, type StageCandidate } from './stages.ts';
import { markDue, outputMark } from './marks.ts';

const SETTING = 'idle.dormantDays';
const PURPOSE = 'dormant reduction';
const SIZE_TIMEOUT_MS = 120_000;
const IN_USE_CHECKS = { devServer: false, hosted: false, hostedMacos: false };
const RESTORE = 'the next stim ios or stim android, from the build cache when nothing changed';

type Input = Pick<IdlePassInput, 'act' | 'log'> & {
  operation?: StimContext;
  force?: boolean;
  throttleOutputs?: boolean;
  marks?: true;
  /** Runs before each size walk and each removal, outside the workspace's claims: a unit boundary of the disk owner. */
  between?: () => Promise<void>;
};
type Result = Pick<DaemonLadderAction, 'outcome' | 'bytes' | 'partial' | 'detail'>;

interface Plan {
  paths: string[];
  /** What the dormant delete would remove from each planned Cargo `target/`, for report mode's sizes. */
  removable: Map<string, string[]>;
  /** The planned paths that are Cargo `target/` directories, which go only through the Cargo delete. */
  targets: Set<string>;
  kept: string[];
  /** Whether a Cargo `target/` is among the outputs kept. */
  keptTarget: boolean;
  /** Whether an output the repository declares is among the outputs kept. */
  keptDeclared: boolean;
  mark?: GcMark;
}

/**
 * The dormant reduction's build-output step, for `candidates` read idle `afterMs` in this pass: each workspace with
 * regenerable build outputs, idle `afterMs` by the full evidence (Stim activity, source and git writes, processes and
 * agent sessions in the checkout) and not in a locked worktree, loses the outputs the eligibility check allows, each
 * measured first and removed under the workspace's native-run and metro-start claims after checking again, one at a
 * time; a recognised Cargo `target/` goes whole under its trim claim and the Cargo checks. Report mode runs the same
 * checks and acts on nothing. A workspace that fails is reported failed and the next one still runs.
 */
export async function reduceDormantOutputs(
  candidates: readonly StageCandidate[],
  config: Config,
  afterMs: number,
  input: Input,
): Promise<DaemonLadderAction[]> {
  const { operation } = input;
  const reads = discoveredReads(operation?.signal);
  const actions: DaemonLadderAction[] = [];
  for (const candidate of candidates) {
    let result: Result | null;
    try {
      await input.between?.();
      const mark = input.marks ? await selectedOutputMark(candidate.path, operation) : undefined;
      result = await reduceWorkspace(candidate, config, afterMs, input, reads, mark);
    } catch (error) {
      if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
      operation?.signal.throwIfAborted();
      result = { outcome: 'failed', bytes: 0, detail: error instanceof Error ? error.message : String(error) };
    }
    if (!result) continue;
    const restore = result.outcome === 'done' ? { restore: RESTORE } : {};
    actions.push({
      rung: 4,
      kind: 'delete-build-outputs',
      target: candidate.path,
      workspace: candidate.path,
      ...result,
      ...restore,
    });
    if (input.act)
      input.log(
        result.outcome === 'failed' ? 'warn' : 'info',
        'dormant_outputs',
        `dormant stage: ${result.outcome} ${candidate.path} (${formatSize(result)} freed): ${result.detail}`,
        {
          workspace: candidate.path,
          outcome: result.outcome,
          bytes: result.bytes,
          ...(result.partial ? { partial: true } : {}),
          ...restore,
        },
      );
  }
  return actions;
}

/** `path`, or its nearest ancestor that exists, whose volume is the one a write at `path` lands on. */
export function nearestExisting(path: string): string {
  for (let at = path; ; at = dirname(at)) if (existsSync(at) || dirname(at) === at) return at;
}

async function reduceWorkspace(
  candidate: StageCandidate,
  config: Config,
  afterMs: number,
  input: Input,
  reads: DiscoveredReads,
  mark: GcMark | null | undefined,
): Promise<Result | null> {
  const { path } = candidate;
  const { operation } = input;
  const signal = operation?.signal;
  if (input.marks) {
    try {
      const outputs = mark?.candidates.some(
        (entry) => entry.kind === 'outputs' && entry.path !== usableMetroStore(path),
      );
      if (!outputs && !(await cargoTargetDirsAsync(path, signal)).length) return null;
    } catch (error) {
      if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
      signal?.throwIfAborted();
      return { outcome: 'kept', bytes: 0, detail: 'the saved output checkout could not be checked' };
    }
  }
  if (!input.marks && !workspaceOutputPaths(workspaceDir(path)).length) {
    const { dirs, refused } = await existingBuildDirKindsAsync(path, signal, { wholeCheckout: true });
    if (!dirs.length && !refused && !(await cargoTargetDirsAsync(path, signal)).length) return null;
  }
  const keep = (detail: string): Result | null => (input.force ? { outcome: 'kept', bytes: 0, detail } : null);
  const { checkout } = candidate;
  if (typeof checkout !== 'string') return keep(`its checkout cannot be established: ${checkout.unknown}`);
  const lock = await worktreeLockAsync(path, gitOptions(operation));
  if (lock) return keep(lockReason(lock));
  const verdict = await sourceCheckoutIdle(path, afterMs, SETTING, { operation, reads, checkout });
  if ('kept' in verdict) return keep(verdict.kept);
  const plan = await eligible({ ...candidate, checkout }, config, afterMs, input, mark);
  if (!plan.paths.length) return plan.keptTarget || plan.keptDeclared ? keep(plan.kept.join('; ')) : null;
  const measure = input.act || input.force === true;
  const sizeOf = async (dir: string) => {
    await input.between?.();
    return (await measureDirectoryAsync(dir, { timeoutMs: SIZE_TIMEOUT_MS, signal })) ?? { bytes: 0 };
  };
  const sizes = new Map<string, DirectorySize>();
  const freed: DirectorySize = { bytes: 0 };
  if (measure)
    for (const output of plan.paths) {
      if (!plan.targets.has(output)) sizes.set(output, await sizeOf(output));
      else if (!input.act)
        for (const removable of plan.removable.get(output) ?? []) sizes.set(removable, await sizeOf(removable));
    }
  if (!input.act) {
    for (const size of sizes.values()) addSize(freed, size);
    const detail = input.force ? 'stim gc would do this' : 'daemon.mode report acts on nothing';
    return { outcome: 'would', ...freed, detail: [detail, ...plan.kept].join('; ') };
  }
  const kept = [...plan.kept];
  const removed: string[] = [];
  const failures: string[] = [];
  const failed = (output: string, error: unknown) => {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    signal?.throwIfAborted();
    failures.push(`${output}: ${error instanceof Error ? error.message : String(error)}`);
  };
  // @ref LLP 0005#a-full-disk-releases-the-reserve -- the workspace claims are writes too
  let released = await releaseReserveWhenFull(nearestExisting(workspaceDir(path)));
  for (const output of plan.paths) {
    let outcome: string | CargoTrimResult | null;
    await input.between?.();
    try {
      outcome = await removeOutput(
        path,
        checkout,
        output,
        plan.targets.has(output),
        afterMs,
        operation,
        input.throttleOutputs ?? true,
        plan.targets.has(output) ? undefined : plan.mark,
      );
    } catch (error) {
      failed(output, error);
      continue;
    }
    if (typeof outcome === 'string') kept.push(`kept ${output}: ${outcome}`);
    else if (outcome === null) {
      removed.push(output);
      addSize(freed, sizes.get(output));
    } else {
      addSize(freed, outcome);
      if (outcome.removed.length) removed.push(`${output} (${outcome.removed.join(', ')})`);
      if (outcome.kept.length) kept.push(`kept in ${output}: ${outcome.kept.join('; ')}`);
      released ||= outcome.reserveReleased === true;
    }
  }
  if (released) kept.push(RESERVE_RELEASED);
  const rest = kept.length ? `; ${kept.join('; ')}` : '';
  const done = removed.length ? `deleted ${formatSize(freed)} of regenerable build outputs; ` : '';
  if (failures.length)
    return { outcome: 'failed', ...freed, detail: `${done}could not delete ${failures.join('; ')}${rest}` };
  if (!removed.length) return { outcome: 'kept', bytes: 0, detail: kept.join('; ') || 'nothing was removed' };
  return { outcome: 'done', ...freed, detail: `deleted ${formatSize(freed)} of regenerable build outputs${rest}` };
}

function gitOptions(operation: StimContext | undefined) {
  return { env: operation?.env, signal: operation?.signal, declareFor: operation };
}

async function selectedOutputMark(path: string, operation?: StimContext): Promise<GcMark | null> {
  try {
    const current = loadConfig();
    if (!current) return null;
    const root = await answered(path, () => realpathAsync(path), 3_000, operation?.signal);
    return await outputMark(current, root, operation);
  } catch (error) {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    operation?.signal.throwIfAborted();
    return null;
  }
}

async function markedIdentityProblem(
  path: string,
  output: string,
  mark: GcMark,
  expected: GcMarkCandidate | undefined,
  operation: StimContext | undefined,
): Promise<string | null> {
  try {
    if (!expected) return 'its saved output identity is unknown';
    const signal = operation?.signal;
    const root = await answered(path, () => realpathAsync(path), 3_000, signal);
    const device = (await answered(path, () => stat(path), 3_000, signal)).dev;
    if (root !== mark.root || device !== mark.device) return 'the marked checkout moved or changed volume';
    const current = await answered(output, () => realpathAsync(output), 3_000, signal);
    const outputDevice = (await answered(output, () => stat(output), 3_000, signal)).dev;
    return current === output && outputDevice === expected.device ? null : 'the marked output moved or changed volume';
  } catch (error) {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    operation?.signal.throwIfAborted();
    return 'the saved output identity could not be checked';
  }
}

async function savedOutputs(
  path: string,
  config: Config,
  input: Input,
  mark: GcMark | null | undefined,
): Promise<{ paths: string[]; targets: string[]; kept: string[]; mark?: GcMark }> {
  const result: { paths: string[]; targets: string[]; kept: string[]; mark?: GcMark } = {
    paths: [],
    targets: [],
    kept: [],
  };
  const { operation } = input;
  try {
    if (!mark || markDue(mark, Date.now(), dormantAfterMs(config, operation?.env))) {
      result.kept.push('kept non-Cargo outputs: their normal mark is missing or due');
      return result;
    }
    result.mark = mark;
    for (const candidate of mark.candidates) {
      const { kind, path: output } = candidate;
      if (kind !== 'outputs' || output === usableMetroStore(path) || storageBlocked(output)) continue;
      const problem =
        (await markedIdentityProblem(path, candidate.path, mark, candidate, operation)) ??
        (await outputProblem(path, candidate.path, false, operation?.signal));
      if (problem) result.kept.push(`kept ${candidate.path}: ${problem}`);
      else result.paths.push(candidate.path);
    }
  } catch (error) {
    if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
    operation?.signal.throwIfAborted();
    result.paths = [];
    result.kept.push('kept non-Cargo outputs: current eligibility could not be checked');
  }
  return result;
}

/**
 * The read-only eligibility check that report and acting mode share: each output the regenerable-directory checks
 * allow, among them every recognised Cargo `target/`, which stays while it shows use within `afterMs`
 * (`recentTargetUse`).
 */
async function eligible(
  candidate: StageCandidate & { checkout: string },
  config: Config,
  afterMs: number,
  input: Input,
  mark: GcMark | null | undefined,
): Promise<Plan> {
  const store = usableMetroStore(candidate.path);
  const outputs: { paths: string[]; targets: string[]; kept: string[]; keptDeclared?: boolean; mark?: GcMark } =
    input.marks
      ? await savedOutputs(candidate.path, config, input, mark)
      : await idleOutputs(candidate.path, config, (output) => output !== store, {
          signal: input.operation?.signal,
          wholeCheckout: true,
        });
  const kept = outputs.kept.filter((reason) => store === null || !reason.includes(store));
  const plan: Plan = {
    paths: [],
    removable: new Map(),
    targets: new Set(),
    kept,
    keptTarget: false,
    keptDeclared: outputs.keptDeclared === true,
  };
  plan.mark = outputs.mark;
  const targets = [...outputs.targets];
  // @ref LLP 0005#the-dormant-reduction-deletes-an-idle-target-whole -- untagged too, never build output
  for (const dir of await cargoTargetDirsAsync(candidate.path, input.operation?.signal)) {
    if (!input.marks && isBuildDirPath(dir)) continue;
    const problem = await regenerableDirProblem(candidate.path, dir, input.operation?.signal);
    if (problem) {
      plan.kept.push(`kept ${dir}: ${problem}`);
      plan.keptTarget = true;
    } else targets.push(dir);
  }
  plan.keptTarget ||= kept.some((reason) => reason.startsWith(`kept ${join(candidate.path, 'target')}:`));
  for (const output of [...outputs.paths, ...targets.filter((dir) => !outputs.paths.includes(dir))]) {
    const target = targets.includes(output);
    const recent = target
      ? ((await recentTargetUse(output, await projectOutputMembers(), Date.now(), afterMs, input.operation?.signal)) ??
        (input.act ? null : await ownerKeep(output)) ??
        (await nothingRemovable(output, plan)))
      : await otherAppProblem(candidate.path, candidate.checkout, output, afterMs, input.operation);
    if (recent) {
      plan.kept.push(`kept ${output}: ${recent}`);
      plan.keptTarget = true;
    } else {
      plan.paths.push(output);
      if (target) plan.targets.add(output);
    }
  }
  return plan;
}

/**
 * Why `output` stays for another registered app: it holds that app, or it is a declared folder of `checkout` outside the
 * app at `path`, which each app of that checkout may use, and that one is not idle `afterMs`.
 */
async function otherAppProblem(
  path: string,
  checkout: string,
  output: string,
  afterMs: number,
  operation: StimContext | undefined,
): Promise<string | null> {
  const shared = !isPathPrefix(path, output) && isPathPrefix(checkout, output);
  for (const key of Object.keys(loadConfig()?.projects ?? {})) {
    if (key === path) continue;
    if (isPathPrefix(output, key)) return `it holds the app ${key}`;
    if (!shared || !isPathPrefix(checkout, key)) continue;
    const verdict = await sourceCheckoutIdle(key, afterMs, SETTING, { operation, checkout });
    if ('kept' in verdict) return `${key} may use it: ${verdict.kept}`;
  }
  return null;
}

/** Why the dormant delete would remove nothing from the target `output`; null when it would, noting what in `plan`. */
async function nothingRemovable(output: string, plan: Plan): Promise<string | null> {
  const removable = await removablePaths(output);
  if ('kept' in removable) return removable.kept;
  if (!removable.paths.length) return 'it holds nothing the dormant delete removes';
  plan.removable.set(output, removable.paths);
  return null;
}

/** Why `output` must stay, asked under the workspace's claims right before its removal; null when it may go. */
async function outputProblem(
  path: string,
  output: string,
  cargo: boolean,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (output === usableMetroStore(path)) return 'the shared Metro store is not a dormant output';
  const recognised = cargo ? await cargoTargetProblem(output, signal) : null;
  if (recognised) return recognised;
  if (!cargo && basename(output) === 'target') return 'a Cargo target/ goes only through the Cargo delete';
  if (workspaceOutputPaths(workspaceDir(path)).includes(output)) return null;
  if (!cargo) {
    const checkout = await declaredCheckoutAsync(path, output, signal);
    if (checkout) return regenerableDirProblem(path, output, signal, { checkout });
  }
  const rel = relative(path, output);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return 'it is outside its checkout';
  if (!cargo && !(await isBuildDirPathAsync(output, signal ?? new AbortController().signal)))
    return 'it is no longer a build output Stim recognises';
  return regenerableDirProblem(path, output, signal);
}

/**
 * Removes one output under the workspace's native-run and metro-start claims after checking again that the workspace
 * is idle by the full evidence, its worktree is not locked and the output is still eligible; a Cargo `target/`
 * (`cargo`, from the plan) goes through `deleteCargoTarget`. Returns why it stays, the Cargo delete's result, or null
 * once it is gone.
 */
async function removeOutput(
  path: string,
  checkout: string,
  output: string,
  cargo: boolean,
  afterMs: number,
  operation: StimContext | undefined,
  throttleIo: boolean,
  mark?: GcMark,
): Promise<string | CargoTrimResult | null> {
  const signal = operation?.signal;
  const run = await withIdleWorkspace(
    path,
    async (): Promise<string | CargoTrimResult | null> => {
      try {
        return await withWorkspaceProcessLock(
          workspaceDir(path),
          'metro-start',
          async (): Promise<string | CargoTrimResult | null> => {
            if (mark) {
              try {
                const current = loadConfig();
                const allowed = current && (await outputMark(current, mark.root, operation));
                if (!allowed?.candidates.some((entry) => entry.kind === 'outputs' && entry.path === output))
                  return 'the saved output is no longer in the current cleanup scope';
                if (markDue(allowed, Date.now(), dormantAfterMs(current, operation?.env)))
                  return 'the normal output mark became due before deletion';
                const expected = allowed.candidates.find((entry) => entry.kind === 'outputs' && entry.path === output);
                const changed = await markedIdentityProblem(path, output, allowed, expected, operation);
                if (changed) return changed;
              } catch (error) {
                if (isClaimUnavailable(error) || (error instanceof Error && 'reportCleanup' in error)) throw error;
                operation?.signal.throwIfAborted();
                return 'the saved output cleanup scope could not be checked';
              }
            }
            if (!(await stillIdle(path, afterMs, { operation, full: true, setting: SETTING, checkout })))
              return 'it is no longer idle';
            const lock = await worktreeLockAsync(path, gitOptions(operation));
            if (lock) return lockReason(lock);
            const problem =
              (await otherAppProblem(path, checkout, output, afterMs, operation)) ??
              (await outputProblem(path, output, cargo, signal));
            if (problem) return problem;
            if (cargo) return unseen(output, () => deleteCargoTarget(output, { idleMs: afterMs, signal }));
            await unseen(output, () => removeTree(output, operation, signal, throttleIo));
            return null;
          },
          { external: true, waitMs: 0, ownerPurpose: PURPOSE, signal, declareSpawnsFor: operation },
        );
      } catch (error) {
        if (workspaceProcessLockError(error)) return 'a stim start holds its metro-start lock';
        throw error;
      }
    },
    { purpose: PURPOSE, ...IN_USE_CHECKS, operation },
  );
  return run.ran ? run.value : `in use: ${run.reasons.join('; ')}`;
}

/**
 * Runs `remove` on `output` and puts its parent directory's modification time back, so the source-write scan that
 * decides idleness does not count Stim's own removal as activity of the checkout.
 */
export async function unseen<T>(output: string, remove: () => Promise<T>): Promise<T> {
  const parent = dirname(output);
  const before = await stat(parent).catch(() => null);
  try {
    return await remove();
  } finally {
    if (before) await utimes(parent, before.atime, before.mtime).catch(() => {});
  }
}
