import { listOp } from './worktree-list.ts';
import { claudeHooksOp } from './worktree-claude-hooks.ts';
import type { StimContext } from '@stim-cli/core';
import { runProcessOperation } from '../cli-operation.ts';
import { operationState } from '../engine/operation-state.ts';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from 'fs';
import { lstat, readFile, realpath, stat as statAsync } from 'node:fs/promises';
import { answered, READ_TIMEOUT_MS } from '../workspace/bounded-read.ts';
import { projectOutputs } from '../integrations/project-outputs.ts';
import { declaredPackagesText } from '../workspace/regenerable-dirs.ts';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { brokenPodLinks, inspectPodsFlavor } from '../diagnostics/doctor-pods-flavor.ts';
import { iosConfigurationSetting } from './ios/support.ts';
import chalk from 'chalk';
import { defineOp, type Op } from '../cli/define-op.ts';
import { phaseLine, plural, releasedLeaseFact, shortHash, shortUdid } from '../command-output.ts';
import { isTimeoutError } from '../exec.ts';
import {
  resolveIosProjectDir,
  resolveProjectSettings,
  type IosProjectDir,
  resolveSettings,
  SETTING_SHAPE_REMEDY,
  settingShapeErrors,
  inertSettingWarning,
  unknownSettingKeys,
  type SettingsObject,
} from '../workspace/settings.ts';
import {
  getProject,
  isPathPrefix,
  loadConfig,
  removeProject,
  upsertProject,
  withConfigLockAsync,
  type ProjectRecord,
} from '../workspace/config.ts';
import type { ReleasedLease } from '../engine/device-lease.ts';
import { podInstallCommand } from '../engine/bundler.ts';
import { relocatePods } from '../workspace/pods-relocate.ts';
import { projectPluginAt, projectRegistry } from '../integrations/projects.ts';
import { detectIsExpo, isMobileProject, findProjectRoot } from '../workspace/project.ts';
import { nativeDirCarry, recordPrebuildAsync } from '../engine/prebuild.ts';
import { prepareInstallCarry } from '../fingerprint/index-store.ts';
import { recordWorkspaceUseAsync } from '../workspace/workspace-state.ts';
import { recordWarmedFrom, sourceDependenciesNotice } from '../workspace/source-dependencies.ts';
import { forgetStatusMeasures } from '../status-measures.ts';
import { reclaimProject, type ReclaimResult } from '../devices/reclaim.ts';
import { teardownServices } from '../services.ts';
import { classifyProjectEntries } from './gc/projects.ts';
import { listMountedVolumes } from '../fs-util.ts';
import { claimFailure } from '../ownership-claim.ts';
import { SERVICE_IN_USE, serviceRunningFrom, stimCliEntries, stimCliUseOf } from '../workspace/service-guard.ts';
import {
  archiveWorktreeChanges,
  discardWorktreeArchive,
  releaseWorktreeArchive,
  worktreeArchiveMismatch,
  type WorktreeArchive,
} from '../workspace/worktree-archive.ts';
import { parkedMaxSetting, POOL_SETTING_REMEDY } from '../devices/sim-pool.ts';
import { measureDisk, measureDiskAsync } from '../stimd/passes/measure.ts';
import { diskPressure, diskThresholds } from '../daemon/pressure.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { nativeRunWaitNotice } from '../engine/native-run.ts';
import type { IdleWorkspaceWait } from '../workspace/in-use.ts';
import { workspaceLinkLine, workspaceLinks } from '../devices/stim-desktop.ts';
import type { ParkedDevice } from '../devices/teardown.ts';
import { withManagedRemoteWorktreeRemovalLock, withManagedTunnelRemovalLock } from '../engine/tunnel.ts';
import { warmClaimAcquiredLine, withWarmClaim, type WarmClaimWait } from '../engine/warm-claim.ts';
import {
  gcMarkFile,
  readBuildAreas,
  readGcMark,
  readWorkspaceState,
  trace,
  type BuildAreaRecord,
} from '@stim-cli/core/state';
import { startWarmProgress, type WarmProgress } from '../engine/warm-progress.ts';
import {
  incompleteInstallRefusal,
  refreshMainCheckout,
  type RefreshCommand,
  type RefreshFailure,
} from '../workspace/worktree-refresh.ts';
import { readRemoteSession } from '../stimd/metro/state.ts';
import { workspaceManagedTunnel } from '../daemon/client.ts';
import {
  branchExistsAsync,
  branchStatusAsync,
  depsOutOfSync,
  deleteBranchAsync,
  pruneDeletedWorktreeAsync,
  cloneIgnoredEntries,
  listCarryableIgnoredEntries,
  listGitignoredEntries,
  dirtyPathsAsync,
  gitCommonDirAsync,
  hasRemoteAsync,
  hasPopulatedSubmodulesAsync,
  hasUncommittedWorkAsync,
  listWorktreesAsync,
  matchWorktreeEntry,
  nativeCanonicalPath,
  sourceCheckoutOf,
  podsOutOfSync,
  readWorktreeExclude,
  repoRootAsync,
  resolveSourceCheckoutAsync,
  removeWorktreeAsync,
  resolveFullRefAsync,
  restoreFileAsync,
  unpushedCommitsAsync,
  warmWorktreePaths,
} from '../workspace/worktree.ts';
import type { AsyncReadOptions, StaleDependencies, WorktreeEntry } from '../workspace/worktree.ts';
import {
  disposeTrash,
  moveIgnoredTreesToTrash,
  restoreTrashedTrees,
  type WorktreeTrash,
} from '../workspace/worktree-trash.ts';
import { refreshPullRequests } from '../pull-request-state.ts';
import { endedPullRequest } from '../workspace/pull-request.ts';
import { podsAreStale, readPodState } from '../engine/deps.ts';
import { hiddenEditHold } from '../workspace/hidden-edits.ts';
import { gitAsync, powershellQuoted, shellQuoted } from '../workspace/git.ts';
import { childEnvironment } from '../workspace/git-read.ts';
import { cloneSiblingTarget } from '../workspace/sibling-target.ts';
import {
  cloneCheckout,
  cloneSource,
  discardWorktree,
  endsOperation,
  pruneUncarried,
  runPostCheckout,
  showOutput,
} from '../workspace/worktree-add.ts';
import { lightenedPodLocks, podLockHash } from '../workspace/lightened-pod-locks.ts';

interface WorktreeSettings {
  worktree?: { exclude?: string[] };
}

function packageManagerInstall(installRoot: string): string {
  if (existsSync(resolve(installRoot, 'pnpm-lock.yaml'))) return 'pnpm install';
  if (existsSync(resolve(installRoot, 'yarn.lock'))) return 'yarn install';
  if (existsSync(resolve(installRoot, 'bun.lock')) || existsSync(resolve(installRoot, 'bun.lockb')))
    return 'bun install';
  return existsSync(resolve(installRoot, 'package-lock.json')) ? 'npm ci' : 'npm install';
}

export function dependencyInstallCommand(target: string, dir = '.'): string {
  const installRoot = resolve(target, dir);
  return `cd '${installRoot.replaceAll("'", "'\\''")}' && ${packageManagerInstall(installRoot)}`;
}

function cloneReplacementNote(target: string, dirs: string[]): string {
  return dirs.some((dir) => packageManagerInstall(resolve(target, dir)) === 'npm ci')
    ? ' `npm ci` deletes node_modules first, so it replaces the clone, which shares its disk with the source checkout, with a private copy of every package.'
    : '';
}

async function relocateCarriedPods(
  root: string,
  target: string,
  copied: string[],
  out: (line: string) => void,
): Promise<void> {
  const canRelocate = depsOutOfSync(root, target, copied).length === 0;
  for (const rel of copied) {
    if (rel !== 'Pods' && !rel.endsWith('/Pods')) continue;
    const iosDir = rel === 'Pods' ? '' : rel.slice(0, -'/Pods'.length);
    const broken = await brokenPodLinks(join(target, rel));
    if (broken.length > 0) {
      rmSync(join(target, rel, 'Manifest.lock'), { force: true });
      out(
        chalk.yellow(
          phaseLine(
            'carry',
            `carried ${rel} has ${broken.length} broken link${broken.length === 1 ? '' : 's'}, such as ${relative(target, broken[0] ?? '')}; removed ${rel}/Manifest.lock so pod install runs. To fix the source checkout, run ${podInstallCommand(root, join(root, iosDir), '--clean-install')} in ${join(root, iosDir)}`,
          ),
        ),
      );
      continue;
    }
    try {
      const result = relocatePods({
        podsDir: join(target, rel),
        podfileLockPath: join(target, iosDir, 'Podfile.lock'),
        sourceRoot: root,
        targetRoot: target,
        canRelocate,
      });
      if (result.ok) {
        out(
          chalk.dim(
            phaseLine(
              'carry',
              result.pods.length > 0
                ? `moved ${rel} to this checkout's path; ${result.pods.join(', ')} checksum depends on the checkout path, so pod install is not needed`
                : `moved ${rel} to this checkout's path; the locks match, so pod install is not needed`,
            ),
          ),
        );
      } else if (result.withheld) {
        out(
          chalk.yellow(
            phaseLine(
              'carry',
              `${rel} names the source checkout's path; removed ${rel}/Manifest.lock so pod install runs`,
            ),
          ),
        );
      }
    } catch (error) {
      out(
        chalk.yellow(
          phaseLine(
            'carry',
            `could not move ${rel} to this checkout's path: ${(error as Error).message}. pod install will run`,
          ),
        ),
      );
    }
  }
}

function checkNativeDir(
  root: string,
  generatedFrom: Map<string, string>,
  releases: ((failures: readonly unknown[]) => void)[],
  failures: unknown[],
  operation: StimContext,
): (rel: string) => Promise<string | null> | null {
  return (rel) => {
    const platform = basename(rel);
    const app = join(root, dirname(rel));
    if ((platform !== 'ios' && platform !== 'android') || !detectIsExpo(app)) return null;
    return nativeDirCarry(app, platform, operation, (release) => releases.push(release))
      .then((carry) => {
        if ('reason' in carry) return carry.reason;
        generatedFrom.set(rel, carry.generatedFrom);
        return null;
      })
      .catch((error: unknown) => {
        failures.push(error);
        throw error;
      });
  };
}

/** Whether the `package.json` in `project` declares one of `names`, or cannot be read as one, so it may. */
function mayDeclare(project: string, names: readonly string[]): boolean {
  let declared: string[] | false;
  try {
    declared = declaredPackagesText(readFileSync(join(project, 'package.json'), 'utf8'));
  } catch {
    return true;
  }
  return declared === false || names.some((name) => declared.includes(name));
}

function declaredOutputWithheld(root: string, rel: string): string | null {
  const target = join(root, rel);
  const project = join(root, dirname(rel));
  for (const { outputs, packageDependencies } of projectOutputs())
    for (const output of outputs)
      if (
        output.notCopied !== null &&
        basename(rel) === output.dir &&
        ((output.beside.every((name) => existsSync(join(project, name))) &&
          (packageDependencies === undefined || mayDeclare(project, packageDependencies))) ||
          (statSync(target, { throwIfNoEntry: false })?.isDirectory() &&
            output.ownedEntries.some((name) => lstatSync(join(target, name), { throwIfNoEntry: false }))))
      )
        return output.notCopied;
  return null;
}

function reportCarriedStateHealth(
  root: string,
  target: string,
  copied: string[],
  configuration: string,
  out: (line: string) => void,
): StaleDependencies[] {
  const outOfSync = depsOutOfSync(root, target, copied);
  for (const d of outOfSync.filter((dependency) => dependency.reason === 'installed')) {
    const where = d.dir === '.' ? d.lockfile : `${d.dir}/${d.lockfile}`;
    const modules = d.dir === '.' ? 'node_modules' : `${d.dir}/node_modules`;
    out(
      chalk.yellow(
        phaseLine(
          'carry',
          `carried ${modules} was installed from a different ${d.lockfile} than the ${where} on disk here. node_modules is gitignored and cloned from the source checkout; ${d.lockfile} is tracked, so the two can disagree. Run \`${dependencyInstallCommand(target, d.dir)}\` before building, or pod install and native builds see the wrong package versions.${cloneReplacementNote(target, [d.dir])}`,
        ),
      ),
    );
  }
  const staleDeps = outOfSync.filter((dependency) => dependency.reason === 'lockfile');
  if (staleDeps.length) {
    const manifests = staleDeps.map((d) => (d.dir === '.' ? d.lockfile : `${d.dir}/${d.lockfile}`)).join(', ');
    const remedies = [...new Set(staleDeps.map((dependency) => dependencyInstallCommand(target, dependency.dir)))];
    out(
      chalk.yellow(
        phaseLine(
          'carry',
          `carried dependencies may be stale: they do not match ${manifests}. Run ${remedies.map((command) => `\`${command}\``).join(' and ')} before building.${cloneReplacementNote(
            target,
            staleDeps.map((dependency) => dependency.dir),
          )}`,
        ),
      ),
    );
  }
  for (const p of podsOutOfSync(target, copied)) {
    const where = p.dir === '.' ? 'Podfile.lock' : `${p.dir}/Podfile.lock`;
    const pod = podInstallCommand(p.dir === '.' ? target : resolve(target, p.dir, '..'), resolve(target, p.dir));
    out(
      chalk.yellow(
        phaseLine(
          'carry',
          p.reason === 'missing'
            ? `carried ${p.dir === '.' ? 'Pods' : `${p.dir}/Pods`} but there is no ${where}. Run \`${pod}\` before building.`
            : `carried ${p.dir === '.' ? 'Pods' : `${p.dir}/Pods`} does not match the ${where} on disk here. Pods are gitignored and cloned; Podfile.lock is tracked, so the two can disagree. Run \`${pod}\` before building, or xcodebuild fails with "sandbox is not in sync" only after every pod has compiled.`,
        ),
      ),
    );
  }
  for (const rel of copied) {
    if (rel !== 'Pods' && !rel.endsWith('/Pods')) continue;
    const iosDir = rel.slice(0, -'Pods'.length);
    const flavor = inspectPodsFlavor(join(root, iosDir), join(target, iosDir), configuration);
    if (flavor) out(chalk.yellow(phaseLine('carry', `carried ${rel}: ${flavor.detail} ${flavor.fix}`)));
  }
  return outOfSync;
}

function reportRefreshFailure(failure: RefreshFailure, out: (line: string) => void): void {
  out(chalk.red(failure.message));
  for (const line of failure.lines) out(chalk.dim(`  ${line}`));
  if (failure.remedy) out(chalk.dim(failure.remedy));
  out(chalk.red(`failed: ${failure.code}`));
}

function mainCheckoutAppDir(root: string, target: string, cwd: string): string {
  const app = warmedWorkspace(root, target, cwd) ?? findProjectRoot(cwd);
  if (!app) return root;
  const rel = relative(target, app);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return root;
  return resolve(root, rel);
}

function warmRegisters(path: string): boolean {
  return isMobileProject(path) || projectPluginAt(path) !== null;
}

/**
 * The app workspace a warm prepares: the nearest app below the worktree root, or else the one app registered in
 * the source checkout, at the same place in this worktree, or else the one registered in this worktree, or else
 * the worktree root when it is the app. A monorepo root can declare react-native without being the app. A project
 * type a plugin declares counts as an app here, since warm is the only command that registers one.
 */
export function warmedWorkspace(root: string, target: string, cwd: string): string | null {
  const nearest = findProjectRoot(cwd);
  const app = nearest && isPathPrefix(target, nearest) && warmRegisters(nearest) ? nearest : null;
  if (app && app !== target) return app;
  const registered = Object.keys(loadConfig()?.projects ?? {});
  const appsUnder = (checkout: string): Set<string> => {
    const apps = new Set<string>();
    for (const path of registered) {
      const rel = relative(checkout, path);
      if (rel.startsWith('..') || isAbsolute(rel)) continue;
      const mapped = resolve(target, rel);
      if (warmRegisters(mapped)) apps.add(mapped);
    }
    return apps;
  };
  const source = appsUnder(root);
  const apps = source.size ? source : appsUnder(target);
  return apps.size === 1 ? [...apps][0]! : app;
}

async function registerWarmedWorkspace(workspace: string, out: (line: string) => void): Promise<void> {
  try {
    await withConfigLockAsync(() => {
      if (!getProject(workspace)) upsertProject(workspace, {});
    });
  } catch (error) {
    out(chalk.yellow(`Could not register ${workspace} for status: ${(error as Error)?.message || String(error)}`));
  }
}

export const warmOp: Op = defineOp({
  name: 'warm',
  description: 'Copy missing ignored paths from the source checkout into the current linked worktree.',
  options: {
    refresh: {
      flags: '--refresh',
      description:
        'Before copying, fast-forward the source checkout to its upstream and install what the new commits moved.',
    },
  },
  run: async ({ options: opts }) => {
    const { value, interrupted } = await runProcessOperation(process.cwd(), async (operation) => {
      try {
        return await warmWorktreeTarget({
          cwd: operation.cwd,
          refresh: opts.refresh,
          operation,
        });
      } catch (error) {
        if (!operation.signal.aborted || error instanceof WorkspaceProcessCleanupError) {
          const code = (error as { code?: string })?.code;
          console.error(chalk.red(`Could not warm this worktree: ${(error as Error).message}`));
          const claim = claimFailure(error, `stim worktree warm${opts.refresh ? ' --refresh' : ''}`);
          if (claim) console.error(chalk.dim(claim.remedy));
          if (typeof code === 'string' && code.startsWith('STIM_')) console.error(chalk.red(`failed: ${code}`));
        }
        return { exitCode: 1 };
      }
    });
    if (interrupted !== null) process.exitCode = interrupted;
    else if (value.exitCode) process.exitCode = 1;
  },
});

function readWarmSettings(root: string, common: string, out: (line: string) => void): SettingsObject | null {
  const settings = resolveSettings({
    gitCommonDir: common,
    repoRoot: root,
  });
  const shapeErrors = settingShapeErrors(settings);
  if (shapeErrors.length) {
    for (const message of shapeErrors) out(chalk.red(message));
    out(chalk.dim(SETTING_SHAPE_REMEDY));
    return null;
  }
  for (const key of unknownSettingKeys(settings)) {
    out(chalk.yellow(inertSettingWarning(key)));
  }
  return settings;
}

/**
 * The `--refresh` of `stim worktree warm` and `stim worktree add`: fast-forwards the source checkout `root` and
 * installs what the new commits moved. `whileCurrent` runs under the shared claim when there is nothing to change.
 * A refusal or failure is reported before it returns `failed`.
 */
async function refreshSourceCheckout(opts: {
  root: string;
  appDir: () => string;
  readSettings: () => SettingsObject | null;
  operation: StimContext;
  out: (line: string) => void;
  command: RefreshCommand;
  whileCurrent?: () => Promise<void>;
}): Promise<'failed' | 'current' | 'refreshed'> {
  const { root, readSettings, operation, out, command } = opts;
  const mutation = await withWarmClaim(
    {
      repositoryRoot: root,
      phase: 'refresh',
      mode: 'shared',
      signal: operation.signal,
      declareSpawnsFor: operation,
      out,
    },
    async (hold) => {
      const settings = readSettings();
      if (!settings) return 'failed' as const;
      const lines: string[] = [];
      const result = await refreshMainCheckout({
        root,
        appDir: opts.appDir(),
        settings,
        iosProject: appIosProjectDir(opts.appDir()),
        emit: (line) => lines.push(line),
        inspectOnly: true,
        command,
      });
      if (!result || !('mutation' in result)) {
        out(warmClaimAcquiredLine(hold.wait, result ? 'shared' : 'shared (seed current)'));
        for (const line of lines) out(line);
        if (result) {
          reportRefreshFailure(result, out);
          return 'failed' as const;
        }
        await opts.whileCurrent?.();
        return 'current' as const;
      }
      return result.mutation;
    },
  );
  if (mutation === 'failed' || mutation === 'current') return mutation;
  const failure = await withWarmClaim(
    {
      repositoryRoot: root,
      phase: 'refresh',
      out,
      signal: operation.signal,
    },
    async (hold) => {
      out(warmClaimAcquiredLine(hold.wait, `exclusive (${mutation})`));
      const settings = readSettings();
      if (!settings) return 'failed' as const;
      return refreshMainCheckout({
        root,
        appDir: opts.appDir(),
        settings,
        iosProject: appIosProjectDir(opts.appDir()),
        emit: (line) => out(line),
        installer: hold.installer,
        command,
      });
    },
  );
  if (failure === 'failed') return 'failed';
  if (failure) {
    reportRefreshFailure(failure, out);
    return 'failed';
  }
  return 'refreshed';
}

export async function warmWorktreeTarget(opts: {
  cwd: string;
  refresh?: boolean;
  operation: StimContext;
  beforeWarm?: (workspace: string) => void;
  /**
   * `stim worktree add` cloned the worktree whole from the source checkout, and still holds the source's warm claim;
   * see `cloneIgnoredEntries`.
   */
  precloned?: boolean;
  /** See `cloneIgnoredEntries`. */
  ignored?: readonly string[];
  carried?: (copied: string[]) => void;
}): Promise<{ exitCode: 0 | 1 }> {
  let exitCode: 0 | 1 = 0;
  const operation = opts.operation;
  const out = (line: string) => operation.output('stderr', `${line}\n`);
  let progress: WarmProgress | null = null;
  let workspace: string | null = null;
  try {
    const { root, target, common } = await warmWorktreePaths(opts.cwd, operation);
    operation.signal.throwIfAborted();
    const app = findProjectRoot(opts.cwd);
    workspace = warmedWorkspace(root, target, opts.cwd);
    const scope = new Set([...reclaimKeys(target), ...(app ? [app] : []), ...(workspace ? [workspace] : [])]);
    for (const key of scope) opts.beforeWarm?.(nativeCanonicalPath(key));
    if (app) await recordWorkspaceUseAsync(app, new Date(), operation.env, opts.cwd, operation.signal);
    if (workspace && workspace !== app)
      await recordWorkspaceUseAsync(workspace, new Date(), operation.env, opts.cwd, operation.signal);
    if (!workspace) {
      if (!app || !projectRegistry.keepsWorkspace(app))
        out(
          chalk.dim(
            phaseLine(
              'project',
              opts.refresh
                ? 'no iOS or Android app at this directory, so warm registers nothing in status here; --refresh updates only the repository root. If the app is in a subdirectory, run warm --refresh there. stim web lists a web app'
                : 'no iOS or Android app at this directory, so warm registers nothing in status here. If the app is in a subdirectory, run warm there. stim web lists a web app',
            ),
          ),
        );
    } else {
      await registerWarmedWorkspace(workspace, out);
      progress = startWarmProgress(workspace, opts.refresh ? 'refresh' : 'copy', {
        note: (line) => out(chalk.yellow(line)),
      });
    }
    const readSettings = () => readWarmSettings(root, common, out);
    const copy = async (wait: WarmClaimWait | null): Promise<void> => {
      const state = operationState(operation);
      const wasDraining = state.draining;
      state.draining = true;
      try {
        await withWarmClaim(
          {
            repositoryRoot: target,
            phase: 'copy',
            mode: 'exclusive',
            out,
            signal: operation.signal,
            declareSpawnsFor: operation,
          },
          async (hold) => {
            if (hold.wait.holder) out(warmClaimAcquiredLine(hold.wait));
            operation.signal.throwIfAborted();
            progress?.step('copy');
            if (wait?.holder) out(warmClaimAcquiredLine(wait));
            const incomplete = incompleteInstallRefusal(root, mainCheckoutAppDir(root, target, opts.cwd));
            if (incomplete) {
              reportRefreshFailure(incomplete, out);
              exitCode = 1;
              return;
            }
            const settings = readSettings();
            if (!settings) {
              exitCode = 1;
              return;
            }
            const sourceApp = mainCheckoutAppDir(root, target, opts.cwd);
            recordWarmedFrom(sourceApp);
            const excluded = readWorktreeExclude(root);
            const patterns = excluded?.length ? excluded : (settings as WorktreeSettings).worktree?.exclude || [];
            const generatedFrom = new Map<string, string>();
            const releases: ((failures: readonly unknown[]) => void)[] = [];
            const failures: unknown[] = [];
            const nativeDir = checkNativeDir(root, generatedFrom, releases, failures, operation);
            // Warming a repository with several apps from its root cannot establish which app's patch inputs apply.
            const recordInstall = workspace
              ? prepareInstallCarry(join(root, relative(target, workspace)), workspace)
              : null;
            let result: Awaited<ReturnType<typeof cloneIgnoredEntries>>;
            try {
              result = await trace.spanAsync('carry ignored entries', () =>
                cloneIgnoredEntries({
                  root,
                  target,
                  patterns,
                  operation,
                  precloned: opts.precloned,
                  ignored: opts.ignored,
                  withhold: (rel) => {
                    const declared = declaredOutputWithheld(root, rel);
                    return declared ? Promise.resolve(declared) : nativeDir(rel);
                  },
                }),
              );
              opts.carried?.(result.copied);
              for (const entry of result.skipped) {
                out(chalk.dim(phaseLine('carry', `kept ${entry.file} (${entry.reason})`)));
              }
              for (const entry of result.withheld) {
                out(chalk.yellow(phaseLine('carry', `left out ${entry.file}: ${entry.reason}`)));
              }
              for (const rel of result.copied) {
                const fingerprint = generatedFrom.get(rel);
                if (!fingerprint) continue;
                await recordPrebuildAsync(join(target, dirname(rel)), basename(rel), fingerprint).catch(
                  (error: unknown) =>
                    out(
                      chalk.yellow(
                        phaseLine(
                          'carry',
                          `could not record that ${rel} was generated from ${shortHash(fingerprint)}: ${error instanceof Error ? error.message : String(error)}. stim ${basename(rel)} regenerates it`,
                        ),
                      ),
                    ),
                );
              }
              for (const entry of result.failed) {
                out(chalk.yellow(phaseLine('carry', `could not copy ${entry.file}: ${entry.error}`)));
              }
            } catch (error) {
              failures.push(error);
              throw error;
            } finally {
              for (const release of releases) release(failures);
            }
            if (result.copied.length) {
              out(chalk.dim(phaseLine('carry', `copied ${carriedFileList(result.copied)} from ${root}`)));
              await relocateCarriedPods(root, target, result.copied, out);
              const stale = reportCarriedStateHealth(
                root,
                target,
                result.copied,
                iosConfigurationSetting(settings) ?? 'Debug',
                out,
              );
              recordInstall?.(
                result.copied
                  .map((rel) => join(target, rel))
                  .filter((path) => !stale.some(({ dir }) => path === join(target, dir, 'node_modules'))),
              );
            }
            const noDependencies = sourceDependenciesNotice({
              root,
              target,
              appDir: sourceApp,
              iosDir: appIosProjectDir(sourceApp).dir,
              install: (dir) => dependencyInstallCommand(dir),
              pods: (dir) => `cd '${dir.replaceAll("'", "'\\''")}' && ${podInstallCommand(root, dir)}`,
            });
            out(
              phaseLine(
                'carry',
                `${result.failed.length ? 'incomplete' : 'complete'}: ${result.copied.length} ignored entries copied, ${result.skipped.length} kept, ${result.failed.length} failed${noDependencies ? `; ${noDependencies}` : ''}`,
              ),
            );
            if (result.failed.length) exitCode = 1;
          },
        );
      } finally {
        state.draining = wasDraining;
      }
    };
    if (opts.refresh) {
      const refreshed = await refreshSourceCheckout({
        root,
        appDir: () => mainCheckoutAppDir(root, target, opts.cwd),
        readSettings,
        operation,
        out,
        command: 'warm',
        whileCurrent: () => copy(null),
      });
      if (refreshed === 'failed') exitCode = 1;
      if (refreshed !== 'refreshed') return { exitCode };
    }
    if (opts.precloned) await copy(null);
    else
      await withWarmClaim(
        {
          repositoryRoot: root,
          phase: 'copy',
          out,
          signal: operation.signal,
          declareSpawnsFor: operation,
        },
        (hold) => copy(hold.wait),
      );
  } catch (error) {
    exitCode = 1;
    throw error;
  } finally {
    progress?.finish(!exitCode && !operation.signal.aborted);
    const links = workspace && !exitCode && !operation.signal.aborted ? await workspaceLinks(workspace) : undefined;
    if (links) out(chalk.dim(workspaceLinkLine(links)));
  }
  return { exitCode };
}

const CLEANUP_TIMEOUT_MS = 30_000;

/** The entries of `ignored` that no exclude of the source checkout `root` leaves out of a warm. */
async function carryableEntries(root: string, ignored: readonly string[], reads: AsyncReadOptions): Promise<string[]> {
  const common = await gitCommonDirAsync(root, reads);
  let settings: WorktreeSettings = {};
  try {
    if (common) settings = resolveSettings({ gitCommonDir: common, repoRoot: root });
  } catch {}
  const excluded = readWorktreeExclude(root);
  const patterns = excluded?.length ? excluded : settings.worktree?.exclude || [];
  return listCarryableIgnoredEntries(root, patterns, reads, ignored);
}

/**
 * The ignored directories of the source checkout `root` that a warm leaves out or checks before carrying. A wrong
 * answer costs time only: the warm copies what is missing and the prune removes what it did not carry.
 */
async function uncarriedDirectories(
  root: string,
  ignored: readonly string[],
  operation: StimContext,
): Promise<Set<string>> {
  const reads = { env: operation.env, signal: operation.signal, declareFor: operation };
  const carried = new Set(await carryableEntries(root, ignored, reads));
  const expoNative = (rel: string) =>
    ['ios', 'android'].includes(basename(rel)) && detectIsExpo(join(root, dirname(rel)));
  return new Set(
    ignored.filter(
      (rel) =>
        (!carried.has(rel) || expoNative(rel) || declaredOutputWithheld(root, rel) !== null) &&
        lstatSync(join(root, rel), { throwIfNoEntry: false })?.isDirectory(),
    ),
  );
}

function lastLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().split('\n').at(-1) ?? '';
}

/**
 * `git worktree add` from `cwd` with the same arguments, then the warm. Where the source checkout can be cloned, git
 * registers the worktree without a checkout and one clone pass supplies its tracked and ignored files together; any
 * failure there removes what this call created and takes the plain path.
 * @ref LLP 0029#it-falls-back-instead-of-refusing -- never a refusal the plain path would not give
 */
export async function addWorktreeTarget(opts: {
  cwd: string;
  path: string;
  branch?: string;
  commitish?: string;
  refresh?: boolean;
  operation: StimContext;
}): Promise<{ exitCode: 0 | 1; path: string }> {
  const operation = opts.operation;
  const out = (line: string) => operation.output('stderr', `${line}\n`);
  const reads = { env: operation.env, signal: operation.signal, declareFor: operation, timeoutThrows: true };
  const current = await repoRootAsync(opts.cwd, reads);
  if (!current) throw new Error('Not a git repository.');
  const checkout = await resolveSourceCheckoutAsync(current, reads);
  if ('refusal' in checkout) throw new Error(checkout.refusal);
  const root = realpathSync(checkout.path);
  const path = resolve(opts.cwd, opts.path);
  if (opts.refresh) {
    const common = await gitCommonDirAsync(root, reads);
    if (!common) throw new Error('Could not find the git directory of the source checkout.');
    const refreshed = await refreshSourceCheckout({
      root,
      appDir: () => mainCheckoutAppDir(root, realpathSync(current), opts.cwd),
      readSettings: () => readWarmSettings(root, realpathSync(common), out),
      operation,
      out,
      command: 'add',
    });
    if (refreshed === 'failed') return { exitCode: 1, path };
  }
  // @ref LLP 0029#refresh-runs-first -- with no commit-ish, the worktree starts from the refreshed source HEAD
  const addFrom = opts.refresh && !opts.commitish ? root : opts.cwd;
  const git: NonNullable<Parameters<typeof gitAsync>[2]> = {
    ...childEnvironment(operation.env),
    declareFor: operation,
    timeoutMs: 'unbounded',
    write: true,
  };
  const add = (flags: string[], onSpawn?: ReturnType<typeof showOutput>) =>
    gitAsync(
      addFrom,
      [
        'worktree',
        'add',
        ...flags,
        ...(opts.branch ? ['-b', opts.branch] : []),
        '--',
        path,
        ...(opts.commitish ? [opts.commitish] : []),
      ],
      { ...git, signal: operation.signal, onSpawn },
    );
  const bounded = () => ({ ...git, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) });
  const branchRefs = async (signal = operation.signal) =>
    new Set(
      (await gitAsync(opts.cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads'], { ...git, signal })).split('\n'),
    );
  const revParse = (cwd: string, args: string[]) =>
    gitAsync(cwd, ['rev-parse', ...args], bounded()).then(
      (output) => output.trim(),
      () => '',
    );
  const rollingBack = () => out(chalk.dim(phaseLine('worktree', `interrupted, removing ${path}`)));
  const ownBranch = async (ref: string, branches: Set<string>) => {
    const owned = ref.startsWith('refs/heads/') && !branches.has(ref);
    const target = realpathSync(path);
    await withConfigLockAsync(() => {
      if (owned)
        upsertProject(target, {
          worktreeBranch: ref.slice('refs/heads/'.length),
          worktreeBranchOwned: true,
          worktreeMainRoot: root,
          worktreeRemovalComplete: undefined,
          worktreePendingBranchSha: undefined,
        });
      else if (getProject(target)?.worktreeBranchOwned) upsertProject(target, { worktreeBranchOwned: false });
    });
  };
  const carry = async (cloned: boolean, slow: string | null, ignored?: readonly string[]) => {
    const target = realpathSync(path);
    out(
      chalk.dim(
        phaseLine(
          'worktree',
          cloned
            ? `created ${target} as a clone of ${root}`
            : `created ${target} with git worktree add, because ${slow}`,
        ),
      ),
    );
    const inside = join(target, relative(realpathSync(current), realpathSync(opts.cwd)));
    let carried: string[] = [];
    const warmed = await warmWorktreeTarget({
      cwd: existsSync(inside) ? inside : target,
      operation,
      precloned: cloned,
      ignored,
      carried: (copied) => {
        carried = copied;
      },
    }).then(
      ({ exitCode }) => ({ exitCode }),
      (error: unknown) => ({ error }),
    );
    return { target, carried, warmed };
  };
  const takeSiblingTarget = async (target: string) => {
    const allowed = async () =>
      (await carryableEntries(root, ['target', 'target/debug'], reads)).length === 2 &&
      declaredOutputWithheld(target, 'target') === null &&
      (await gitAsync(target, ['check-ignore', '-q', 'target/debug'], bounded()).then(
        () => true,
        () => false,
      ));
    const line = await cloneSiblingTarget({ root, target, allowed, operation }).catch((error: unknown) => {
      if (endsOperation(error, operation)) throw error;
      return `left target/ empty: ${lastLine(error)}`;
    });
    if (line) out(chalk.dim(phaseLine('carry', line)));
  };
  const settle = async (
    { target, carried, warmed }: Awaited<ReturnType<typeof carry>>,
    head: string | null,
    failed: string | null,
  ) => {
    if (head !== null) {
      await pruneUncarried(
        target,
        carried,
        operation,
        operation.signal.aborted ? AbortSignal.timeout(CLEANUP_TIMEOUT_MS) : operation.signal,
      );
    }
    if (!('error' in warmed) && warmed.exitCode === 0 && !operation.signal.aborted) await takeSiblingTarget(target);
    if (head !== null) {
      // @ref LLP 0029#the-result-equals-git-worktree-add-then-warm -- the hook's own ignored files outlive the prune
      if (!operation.signal.aborted) failed = await runPostCheckout(target, head, operation);
    }
    if (failed !== null) out(chalk.red(phaseLine('worktree', `post-checkout failed: ${failed}`)));
    if ('error' in warmed) throw warmed.error;
    return { exitCode: failed === null ? warmed.exitCode : 1, path: target };
  };
  const state = operationState(operation);
  const wasDraining = state.draining;
  state.draining = true;
  try {
    let slow = await cloneSource(root, path, operation);
    if (slow === null) {
      let head = '';
      // @ref LLP 0029#the-source-claim-spans-the-clone-and-the-warm -- taken before git registers anything, gone before the hook
      const cloned = await withWarmClaim(
        { repositoryRoot: root, phase: 'copy', out, signal: operation.signal, declareSpawnsFor: operation },
        async () => {
          let ignored: string[] | undefined;
          const skipped = await listGitignoredEntries(root, reads)
            .then(async (listed) => {
              const found = await uncarriedDirectories(root, listed, operation);
              ignored = listed;
              return found;
            })
            .catch(() => new Set<string>());
          const branches = await branchRefs();
          await add(['--no-checkout']);
          let gitDir = '';
          let ref = '';
          try {
            [gitDir = '', head = '', ref = ''] = (
              await gitAsync(
                path,
                ['rev-parse', '--absolute-git-dir', 'HEAD', '--symbolic-full-name', 'HEAD'],
                bounded(),
              )
            ).split('\n');
            await cloneCheckout({ root, target: realpathSync(path), skipped, operation });
          } catch (error) {
            let trash: WorktreeTrash | null = null;
            if (operation.signal.aborted) {
              rollingBack();
              trash = await moveIgnoredTreesToTrash(path, {
                env: operation.env,
                signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
                declareFor: operation,
              }).catch(() => null);
            }
            await discardWorktree({
              cwd: opts.cwd,
              target: path,
              gitDir,
              created: ref.startsWith('refs/heads/') && !branches.has(ref) ? { ref, sha: head } : null,
              git: bounded,
            });
            if (trash) await disposeTrash(trash);
            if (endsOperation(error, operation)) throw error;
            slow = `cloning failed (${lastLine(error)})`;
            return null;
          }
          await ownBranch(ref, branches);
          return carry(true, null, ignored);
        },
      );
      if (cloned) return await settle(cloned, head, null);
    }
    const existed = existsSync(path);
    const hadGit = existsSync(join(path, '.git'));
    const branches = await branchRefs();
    const failed = await add([], showOutput(operation)).then(
      () => null,
      async (error: unknown) => {
        if (endsOperation(error, operation)) {
          if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
            throw error;
          // gitrepository-layout(5): a linked worktree's .git file reads `gitdir: <path>`. git-worktree(1): `locked`
          // holds "initializing" until that add's checkout ends, so only an add killed mid-checkout leaves it.
          const linked = hadGit
            ? null
            : await readFile(join(path, '.git'), 'utf8').then(
                (text) => /^gitdir: (.+)$/m.exec(text)?.[1],
                () => undefined,
              );
          const gitDir = linked ? resolve(path, linked) : '';
          const made =
            gitDir !== '' &&
            (await readFile(join(gitDir, 'locked'), 'utf8').then(
              (text) => text.trim() === 'initializing',
              () => false,
            ));
          if (made) {
            const ref = opts.branch
              ? `refs/heads/${opts.branch}`
              : await revParse(path, ['--symbolic-full-name', 'HEAD']);
            const after = await branchRefs(AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(() => new Set<string>());
            const sha = after.has(ref) && !branches.has(ref) ? await revParse(opts.cwd, ['--verify', '-q', ref]) : '';
            rollingBack();
            await discardWorktree({
              cwd: opts.cwd,
              target: path,
              gitDir,
              created: sha ? { ref, sha } : null,
              git: bounded,
            });
          }
          throw error;
        }
        // git-worktree(1) keeps the worktree it created when post-checkout fails, and exits with the hook's status.
        if (existed || !existsSync(join(path, '.git'))) throw error;
        return lastLine(error);
      },
    );
    await ownBranch(await revParse(path, ['--symbolic-full-name', 'HEAD']), branches);
    return await settle(await carry(false, slow), null, failed);
  } finally {
    state.draining = wasDraining;
  }
}

function carriedFileList(files: string[]): string {
  const shown = files.slice(0, 3).join(', ');
  return files.length > 3 ? `${shown}, +${files.length - 3}` : shown;
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

function unquoteC(text: string): { value: string; rest: string } | null {
  const bytes = Buffer.from(text, 'utf8');
  const out: number[] = [];
  for (let i = 1; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    if (byte === 34) return { value: Buffer.from(out).toString('utf8'), rest: bytes.subarray(i + 1).toString('utf8') };
    if (byte !== 92) {
      out.push(byte);
      continue;
    }
    const next = String.fromCharCode(bytes[i + 1] ?? 0);
    if (/[0-7]/.test(next)) {
      out.push(parseInt(bytes.subarray(i + 1, i + 4).toString('latin1'), 8));
      i += 3;
    } else {
      const code = C_ESCAPES[next];
      if (code === undefined) return null;
      out.push(code);
      i += 1;
    }
  }
  return null;
}

export function porcelainPath(line: string): string | null {
  let path = String(line).slice(3);
  if (path === '') return null;
  if (path.startsWith('"')) {
    const first = unquoteC(path);
    if (!first) return path;
    if (!first.rest.startsWith(' -> ')) return first.value;
    path = first.rest.slice(4);
  } else if (path.includes(' -> ')) path = path.slice(path.indexOf(' -> ') + 4);
  return path.startsWith('"') ? (unquoteC(path)?.value ?? path) : path;
}

const SAFE_DIFF_PATH = /^[A-Za-z0-9._/-]+$/;

const POD_LOCK_PATH = /(?:^|\/)ios\/Podfile\.lock$/;
export interface CustomIosDir {
  dir: string;
}

function podLockDir(path: string, iosDirs: readonly CustomIosDir[]): string | null {
  if (POD_LOCK_PATH.test(path)) return dirname(path);
  return iosDirs.find(({ dir }) => path === (dir === '.' ? 'Podfile.lock' : `${dir}/Podfile.lock`))?.dir ?? null;
}

export function customIosDirs(worktree: string): CustomIosDir[] {
  let root: string;
  try {
    root = realpathSync(worktree);
  } catch {
    return [];
  }
  return Object.keys(loadConfig()?.projects ?? {})
    .filter((path) => isPathPrefix(worktree, path))
    .map((path) => ({ path, ios: appIosProjectDir(path) }))
    .filter(({ ios }) => ios.custom && existsSync(ios.dir))
    .map(({ ios }) => ({ dir: relative(root, ios.dir) || '.' }));
}

function appIosProjectDir(appDir: string): IosProjectDir {
  let settings: SettingsObject | null = null;
  try {
    settings = resolveProjectSettings(appDir).settings;
  } catch {}
  return resolveIosProjectDir(settings, appDir);
}

const WATCHMAN_COOKIE_PATH = /(?:^|\/)\.watchman-cookie-[A-Za-z0-9._-]+$/;

export function excludeWatchmanCookies(lines: string[] | null | undefined): {
  lines: string[];
  cookies: string[];
} {
  const kept: string[] = [];
  const cookies: string[] = [];
  for (const line of lines || []) {
    const path = String(line).startsWith('?? ') ? porcelainPath(line) : null;
    if (path && SAFE_DIFF_PATH.test(path) && WATCHMAN_COOKIE_PATH.test(path)) cookies.push(path);
    else kept.push(line);
  }
  return { lines: kept, cookies };
}

interface PodChurnResult {
  lines: string[];
  restore: string[];
}

/**
 * The modified `Podfile.lock` files among `lines` that are `pod install` output, which removal restores. Stim keeps no
 * record of its own pod installs, so the evidence is the install's output in the worktree: `Pods/Manifest.lock` is a
 * copy of the `Podfile.lock` the install wrote, so the two match only when it ran there and nothing edited the lock
 * since. When gc deleted `Pods` while they matched, it recorded the lock's hash, and a lock that still has that hash
 * with `Pods` absent counts too. Stim cannot tell what `pod install` changed in a `project.pbxproj` from a hand edit,
 * so that file, and a lock without that evidence, stay in the dirty list. A deliberate `pod update` followed by an
 * install leaves the same evidence, so an uncommitted one is restored as churn.
 */
export function provenPodChurn(
  path: string,
  lines: readonly string[] | null | undefined,
  iosDirs: readonly CustomIosDir[] = [],
  keys: readonly string[] = reclaimKeys(path),
): string[] {
  const proven: string[] = [];
  let recorded: Record<string, string> | null = null;
  for (const line of lines || []) {
    const file = porcelainPath(line);
    if (!file || !String(line).startsWith(' M ') || !SAFE_DIFF_PATH.test(file)) continue;
    const dir = podLockDir(file, iosDirs);
    if (dir === null) continue;
    const state = readPodState(path, join(path, dir));
    const status = podsAreStale(state.lockText, state.manifestText);
    if (!status.noPods && !status.stale) {
      proven.push(file);
      continue;
    }
    if (state.lockText === null || existsSync(join(path, dir, 'Pods'))) continue;
    recorded ??= lightenedPodLocks(keys);
    try {
      if (recorded[join(realpathSync(path), file)] === podLockHash(state.lockText)) proven.push(file);
    } catch {}
  }
  return proven;
}

export function excludePodChurn(lines: string[] | null | undefined, proven: readonly string[]): PodChurnResult {
  const kept: string[] = [];
  const restore: string[] = [];
  for (const line of lines || []) {
    const file = porcelainPath(line);
    if (file && String(line).startsWith(' M ') && proven.includes(file)) restore.push(file);
    else kept.push(line);
  }
  if (kept.length) return { lines: lines ? [...lines] : [], restore: [] };
  return { lines: kept, restore };
}

/** Other worktrees git lists inside `path`, which removing `path` would delete with it. */
export function nestedWorktrees(entries: readonly WorktreeEntry[], path: string): string[] {
  const root = nativeCanonicalPath(path);
  return entries
    .filter((candidate) => !candidate.bare && nativeCanonicalPath(candidate.path) !== root)
    .filter((candidate) => isPathPrefix(root, nativeCanonicalPath(candidate.path)))
    .map((candidate) => candidate.path);
}

export function removalRemedy(
  dirtyLines: string[] | null | undefined,
  { worktree = '<worktree>' }: { worktree?: string } = {},
): string[] {
  const tracked: string[] = [];
  const untracked: string[] = [];
  for (const line of dirtyLines || []) {
    if (porcelainPath(line) === null) continue;
    if (line.startsWith('??')) untracked.push(line);
    else if (line[0] === ' ' && 'MDT'.includes(line[1] ?? '')) tracked.push(line);
  }

  const lines: string[] = [];
  const dir = shellQuoted(worktree);
  const command = (git: string, porcelain: string[], limit = 5) => {
    const paths = porcelain.map(porcelainPath).filter((p): p is string => Boolean(p));
    lines.push(`  git --literal-pathspecs -C ${dir} ${git} -- ${paths.slice(0, limit).map(shellQuoted).join(' ')}`);
    if (paths.length > limit)
      lines.push(`  (${paths.length - limit} more not listed; git -C ${dir} status -s shows them all)`);
  };
  if (tracked.length) {
    lines.push('Tracked files were modified -- if a build or a setup script did it, restore them and retry:');
    command('checkout', tracked);
  }
  if (untracked.length) {
    lines.push('If a build or a setup script left these untracked files, delete them and retry:');
    command('clean -fd', untracked);
  }
  return lines;
}

const DIRTY_BLOCKER = 'uncommitted changes or untracked files';

export function removalBlockers({ dirty, unpushed }: { dirty: boolean | null; unpushed: string[] | null }): string[] {
  const blockers: string[] = [];
  if (dirty === null || unpushed === null) {
    blockers.push('could not determine git status; re-run with --force to override');
  }
  if (dirty) blockers.push(DIRTY_BLOCKER);
  if (unpushed && unpushed.length) {
    blockers.push(`${plural(unpushed.length, 'commit')} not on any remote or any other local branch`);
  }
  return blockers;
}

interface SkippedDevice {
  platform?: string;
  name: string;
  udid?: string;
  reason: string;
}

interface RetainedResource extends SkippedDevice {
  project: string;
}

function describeKeptDevice(s: SkippedDevice): string {
  return s.udid && s.udid !== s.name ? `${s.name} (${s.udid})` : s.name;
}

interface ReclaimAllResult {
  dereferenced: string[];
  killedPids: number[];
  deletedDevices: string[];
  parkedDevices: ParkedDevice[];
  evictedDevices: ParkedDevice[];
  poolNotes: string[];
  parkedMax: Record<'ios' | 'android', number>;
  skippedDevices: SkippedDevice[];
  keptEntries: string[];
  retainedResources: RetainedResource[];
  reclaimedKeys: string[];
  stoppedSessions: string[];
  stoppedTunnels: string[];
  releasedLeases: ReleasedLease[];
  removedWorkspaceDirs: string[];
  failedWorkspaceDirs: string[];
}

function* reclaimKeyReads(rootPath: string): Generator<string, string[], string> {
  const cfg = loadConfig();
  const keys = new Set([rootPath]);
  const root = yield rootPath;
  for (const key of Object.keys(cfg?.projects ?? {}))
    if (isPathPrefix(rootPath, key) || isPathPrefix(root, yield key)) keys.add(key);
  return [...keys].toSorted();
}

export function reclaimKeys(rootPath: string): string[] {
  const reads = reclaimKeyReads(rootPath);
  let step = reads.next();
  while (!step.done) step = reads.next(nativeCanonicalPath(step.value));
  return step.value;
}

/**
 * Current bounded reclaim membership. With known keys, an unrelated outside registration's permission failure
 * retains its lexical identity; known keys and identities within the holder still require current proof.
 */
export async function reclaimKeysAsync(
  rootPath: string,
  operation?: StimContext,
  knownKeys?: readonly string[],
): Promise<string[]> {
  const reads = reclaimKeyReads(rootPath);
  let step = reads.next();
  while (!step.done) {
    const path = step.value;
    let identity: string;
    try {
      identity = await answered(path, () => realpath(path), 3_000, operation?.signal);
    } catch (error) {
      if (
        path !== rootPath &&
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' ||
          error.code === 'ENOTDIR' ||
          (knownKeys !== undefined &&
            (error.code === 'EACCES' || error.code === 'EPERM') &&
            !knownKeys.includes(path) &&
            !isPathPrefix(resolve(rootPath), resolve(path))))
      )
        identity = resolve(path);
      else throw error;
    }
    step = reads.next(identity);
  }
  return step.value;
}

async function withReclaimLocks<T>(
  readKeys: () => string[],
  fn: (lockedKeys: readonly string[]) => Promise<T>,
  operation?: StimContext,
  beforeRemove?: (workspace: string) => void,
): Promise<T> {
  const keys = readKeys();
  for (const key of keys) beforeRemove?.(nativeCanonicalPath(key));
  const acquire = (index: number): Promise<T> =>
    index === keys.length
      ? fn(keys)
      : withManagedTunnelRemovalLock(keys[index]!, () => acquire(index + 1), {
          signal: operation?.signal,
          declareSpawnsFor: operation,
        });
  return acquire(0);
}

async function archiveRefusal(
  path: string,
  archive: WorktreeArchive | null,
  operation?: StimContext,
): Promise<string | null> {
  if (!archive) return null;
  try {
    return await worktreeArchiveMismatch(path, archive, operation);
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    return `its archive could not be checked: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Tears down the services of the workspaces a removal deletes; null when every one went, else why one did not. */
async function teardownReclaimed(
  keys: readonly string[],
  force: boolean,
  log: (line: string) => void,
  operation?: StimContext,
): Promise<string | null> {
  for (const key of keys) {
    try {
      const outcomes = await teardownServices(key, {
        force,
        ...(operation ? { operation, signal: operation.signal } : {}),
      });
      for (const outcome of outcomes) {
        if (outcome.detail !== 'torn down') log(`service ${outcome.name}: ${outcome.detail}`);
      }
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      operation?.signal.throwIfAborted();
      return error instanceof Error ? error.message : String(error);
    }
  }
  return null;
}

async function reclaimAll(
  rootPath: string,
  keys: readonly string[] = reclaimKeys(rootPath),
  {
    preserveRootProject = false,
    preserveAllProjects = false,
    removedBy,
    lockWait,
    operation,
    readKeys = () => reclaimKeys(rootPath),
  }: {
    preserveRootProject?: boolean;
    preserveAllProjects?: boolean;
    removedBy?: 'worktree-remove' | 'gc' | 'maintenance';
    lockWait?: IdleWorkspaceWait;
    operation?: StimContext;
    readKeys?: () => string[];
  } = {},
): Promise<ReclaimAllResult> {
  const dereferenced: string[] = [];
  const killedPids: number[] = [];
  const deletedDevices: string[] = [];
  const parkedDevices: ParkedDevice[] = [];
  const evictedDevices: ParkedDevice[] = [];
  const poolNotes: string[] = [];
  const skippedDevices: SkippedDevice[] = [];
  const keptEntries: string[] = [];
  const retainedResources: RetainedResource[] = [];
  const stoppedSessions: string[] = [];
  const stoppedTunnels: string[] = [];
  const releasedLeases: ReleasedLease[] = [];
  const removedWorkspaceDirs: string[] = [];
  const failedWorkspaceDirs: string[] = [];
  operation?.signal.throwIfAborted();
  const pressure = diskPressure(
    operation ? await measureDiskAsync(operation) : measureDisk(),
    diskThresholds(loadConfig(), operation?.env).thresholds,
  ).level;
  for (const key of keys) {
    operation?.signal.throwIfAborted();
    let r: ReclaimResult;
    try {
      r = await reclaimProject(key, {
        archive: removedBy ? { removedBy } : undefined,
        deleteOwnedDevices: true,
        parkOwnedDevices: pressure !== 'critical',
        preserveProjectRecord: preserveAllProjects || (preserveRootProject && key === rootPath),
        stopRequester: { by: 'stim worktree remove' },
        ...(lockWait ? { lockWait } : {}),
        operation,
      });
    } catch (error) {
      if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
        throw error;
      operation?.signal.throwIfAborted();
      keptEntries.push(key);
      retainedResources.push({
        name: 'ownership state',
        reason: String((error as Error)?.message || error),
        project: key,
      });
      continue;
    }
    dereferenced.push(...r.dereferenced);
    if (r.killedPid) killedPids.push(r.killedPid);
    deletedDevices.push(...r.deletedDevices);
    parkedDevices.push(...r.parkedDevices);
    evictedDevices.push(...r.evictedDevices);
    poolNotes.push(...r.poolNotes);
    skippedDevices.push(...r.skippedDevices);
    if (r.stoppedSession) stoppedSessions.push(r.stoppedSession);
    if (r.stoppedTunnel) stoppedTunnels.push(r.stoppedTunnel);
    releasedLeases.push(...r.releasedLeases);
    removedWorkspaceDirs.push(...r.removedWorkspaceDirs);
    failedWorkspaceDirs.push(...r.failedWorkspaceDirs.map(({ dir }) => dir));
    if (r.keptEntry) {
      keptEntries.push(key);
      for (const resource of r.failedDevices) retainedResources.push({ ...resource, project: key });
    }
  }
  if (pressure === 'critical' && deletedDevices.length)
    poolNotes.push(`disk pressure ${pressure}: deleted the owned devices instead of parking them`);
  for (const key of keys) {
    if (keptEntries.includes(key)) continue;
    const managedTunnel = workspaceManagedTunnel(key);
    const remote = readRemoteSession(key);
    if (!managedTunnel && !remote) continue;
    keptEntries.push(key);
    retainedResources.push({
      platform: remote?.platform ?? 'ios',
      name: remote ? `remote session ${remote.sessionId}` : `${managedTunnel?.provider ?? 'managed'} tunnel`,
      reason: 'A remote ownership record appeared during reclaim and is retained for a later cleanup.',
      project: key,
    });
  }
  for (const key of readKeys()) {
    if (keys.includes(key) || keptEntries.includes(key)) continue;
    keptEntries.push(key);
    retainedResources.push({
      name: 'new project ownership state',
      reason:
        'The project was registered after removal acquired its locks. Retry removal after the other command finishes.',
      project: key,
    });
  }
  return {
    dereferenced,
    killedPids,
    deletedDevices,
    parkedDevices,
    evictedDevices,
    poolNotes,
    parkedMax: {
      ios: parkedMaxSetting('ios').max,
      android: parkedMaxSetting('android').max,
    },
    skippedDevices,
    keptEntries,
    retainedResources,
    reclaimedKeys: [...keys],
    stoppedSessions,
    stoppedTunnels,
    releasedLeases,
    removedWorkspaceDirs,
    failedWorkspaceDirs,
  };
}

function poolLines(result: ReclaimAllResult): string[] {
  const lines: string[] = [];
  for (const device of result.parkedDevices) {
    lines.push(
      chalk.dim(
        phaseLine(
          'device',
          `parked ${device.name}${device.platform === 'android' ? '' : ` (${shortUdid(device.udid)})`}`,
        ),
      ),
    );
  }
  for (const device of result.evictedDevices) {
    lines.push(
      chalk.dim(
        phaseLine('device', `deleted ${device.name} (pool over ${result.parkedMax[device.platform ?? 'ios']})`),
      ),
    );
  }
  for (const note of result.poolNotes) lines.push(chalk.yellow(phaseLine('device', note)));
  return lines;
}

function reportRetainedResources(root: string, result: ReclaimAllResult, output: RemovalOutput): void {
  output.error(chalk.red(`Refusing to remove ${root}: Stim could not release owned resources.`));
  for (const resource of result.retainedResources) {
    output.error(chalk.yellow(`  - Stim still tracks ${describeKeptDevice(resource)} for ${resource.project}`));
    output.error(chalk.dim(`    ${resource.reason}`));
  }
  for (const kept of result.keptEntries) {
    if (result.retainedResources.some((resource) => resource.project === kept)) continue;
    output.error(chalk.yellow(`  - retained Stim ownership state for ${kept}`));
  }
  output.error(
    chalk.dim(
      result.retainedResources.some((resource) => resource.reason)
        ? 'Fix the reported cause, then run `stim worktree remove` again.'
        : 'Run `stim worktree remove` again; if it refuses again, run `stim doctor`.',
    ),
  );
  output.fail();
}

function hasRegisteredProjectUnder(rootPath: string): boolean {
  const cfg = loadConfig();
  return Object.keys(cfg?.projects ?? {}).some((key) => isPathPrefix(rootPath, key));
}

// The registered project at or above `path`, nearest first, never above `root`.
function projectAtOrAbove(root: string, path: string): string | null {
  const here = nativeCanonicalPath(path);
  const keys = Object.keys(loadConfig()?.projects ?? {}).filter(
    (key) =>
      isPathPrefix(nativeCanonicalPath(root), nativeCanonicalPath(key)) && isPathPrefix(nativeCanonicalPath(key), here),
  );
  return keys.toSorted((a, b) => b.length - a.length)[0] ?? null;
}

async function reclaimEnvironment(
  root: string,
  why: string,
  output: RemovalOutput,
  lockWait: IdleWorkspaceWait | undefined,
  operation?: StimContext,
  beforeRemove?: (workspace: string) => void,
  {
    preserveRootProject = false,
    excludedRoots = [],
  }: {
    preserveRootProject?: boolean;
    excludedRoots?: readonly string[];
  } = {},
): Promise<boolean> {
  const readKeys = () => {
    const keys = reclaimKeys(root);
    if (!excludedRoots.length) return keys;
    return keys.filter((key) => {
      const path = nativeCanonicalPath(key);
      return !excludedRoots.some((excluded) => isPathPrefix(excluded, key) || isPathPrefix(excluded, path));
    });
  };
  let buildAreas: BuildAreaRecord[] = [];
  let reclaimed = false;
  await withManagedRemoteWorktreeRemovalLock(
    root,
    () =>
      withReclaimLocks(
        readKeys,
        async (lockedKeys) => {
          const recorded = lockedKeys.flatMap((key) => readBuildAreas(readWorkspaceState(key)));
          const result = await reclaimAll(root, lockedKeys, {
            preserveRootProject,
            removedBy: 'worktree-remove',
            lockWait,
            operation,
            readKeys,
          });
          for (const line of poolLines(result)) output.error(line);
          for (const device of result.deletedDevices) {
            output.error(chalk.dim(phaseLine('device', `deleted ${device}`)));
          }
          for (const session of result.stoppedSessions) {
            output.error(chalk.dim(phaseLine('device', `stopped remote session ${session}`)));
          }
          for (const tunnel of result.stoppedTunnels) {
            output.error(chalk.dim(phaseLine('lan', `stopped the ${tunnel} tunnel`)));
          }
          for (const lease of result.releasedLeases) {
            output.error(chalk.dim(phaseLine('lease', releasedLeaseFact(lease))));
          }
          for (const pid of result.killedPids) output.error(chalk.dim(phaseLine('metro', `killed pid ${pid}`)));
          for (const dir of result.removedWorkspaceDirs) {
            output.error(chalk.dim(phaseLine('workspace', `removed ${dir}`)));
          }
          for (const dir of result.failedWorkspaceDirs) {
            output.error(chalk.yellow(phaseLine('workspace', `could not remove ${dir}`)));
          }
          if (result.dereferenced.length) {
            output.error(chalk.dim(phaseLine('workspace', `no longer referenced: ${result.dereferenced.join(', ')}`)));
          }
          if (result.keptEntries.length) {
            reportRetainedResources(root, result, output);
            return;
          }
          buildAreas = recorded;
          for (const s of result.skippedDevices) {
            output.error(chalk.yellow(phaseLine('device', `kept ${describeKeptDevice(s)} (${s.reason})`)));
          }
          reclaimed = true;
          output.error(
            chalk.green(
              existsSync(root)
                ? `Reclaimed the environment; the working tree stays (${why}).`
                : `Reclaimed the environment of the deleted folder (${why}).`,
            ),
          );
        },
        operation,
        beforeRemove,
      ),
    { signal: operation?.signal, declareSpawnsFor: operation },
  );
  await dropRemovedBuildAreas(buildAreas, output, operation);
  return reclaimed;
}

async function reclaimDeletedWorktree(
  path: string,
  record: ProjectRecord | null,
  output: RemovalOutput,
  lockWait: IdleWorkspaceWait | undefined,
  opts: RemoveOptions,
  options: AsyncReadOptions,
): Promise<void> {
  const reclaimed = await reclaimEnvironment(
    path,
    'its folder is already gone',
    output,
    lockWait,
    opts.operation,
    opts.beforeRemove,
  );
  if (!reclaimed) return;
  for (const line of (await pruneDeletedWorktree(record, path, options)).lines) output.error(chalk.dim(line));
}

export interface DeletedWorktreeOutcome {
  lines: string[];
  kept: string | null;
  error: string | null;
}

export async function pruneDeletedWorktree(
  record: ProjectRecord | null | undefined,
  path: string,
  options: AsyncReadOptions,
): Promise<DeletedWorktreeOutcome> {
  if (!record || (!record.worktreeRoot && !record.worktreeMainRoot && !record.worktreeBranch))
    return { lines: [], kept: null, error: null };
  const mainRoot = record.worktreeMainRoot;
  const sourceReady = mainRoot
    ? await answered(mainRoot, () => statAsync(mainRoot), READ_TIMEOUT_MS, options.signal).then(
        (info) => info.isDirectory(),
        () => {
          options.signal?.throwIfAborted();
          return false;
        },
      )
    : false;
  if (!mainRoot || !sourceReady) {
    return {
      lines: [`git still lists ${path}; run \`git worktree remove ${shellQuoted(path)}\` in its source checkout`],
      kept: 'its source checkout is unavailable',
      error: null,
    };
  }
  const branch = record.worktreeBranchOwned === true ? (record.worktreeBranch ?? null) : null;
  try {
    const { entryKept, deleted, kept } = await pruneDeletedWorktreeAsync(mainRoot, path, branch, options);
    const lines: string[] = [];
    if (entryKept) lines.push(phaseLine('worktree', `kept the git entry of ${path} (${entryKept})`));
    if (deleted) lines.push(phaseLine('branch', `deleted ${deleted}`));
    else if (kept) lines.push(phaseLine('branch', `kept ${branch} (${kept})`));
    return { lines, kept: entryKept ?? (kept ? `kept ${branch} (${kept})` : null), error: null };
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    options.signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    return {
      lines: [`Could not prune the git entry of ${path}: ${message}`],
      kept: null,
      error: message,
    };
  }
}

async function dropRemovedBuildAreas(
  areas: readonly BuildAreaRecord[],
  output: RemovalOutput,
  operation?: StimContext,
): Promise<void> {
  if (!areas.length) return;
  const { dropBuildAreas } = await import('../offload/build-areas.ts');
  for (const drop of await dropBuildAreas(areas, operation?.signal)) {
    const kind = drop.kind ?? 'build';
    if ('dropped' in drop) output.error(chalk.dim(phaseLine('worker', `dropped its ${kind} area on ${drop.machine}`)));
    else if ('kept' in drop)
      output.error(chalk.dim(phaseLine('worker', `${drop.machine} kept its ${kind} area (${drop.kept})`)));
  }
}

interface RemovalOutput {
  error: (line: string) => void;
  fail: () => void;
}

const REMOVAL_LOCK_WAIT_MS = 60_000;

function removalLockWait(output: RemovalOutput, enabled = true): IdleWorkspaceWait | undefined {
  if (!enabled) return undefined;
  const notice = nativeRunWaitNotice({ write: (line) => output.error(chalk.dim(phaseLine('lock', line))) });
  let deadline: number | undefined;
  const remainingMs = (): number =>
    deadline === undefined ? REMOVAL_LOCK_WAIT_MS : Math.max(0, deadline - Date.now());
  return {
    remainingMs,
    onWait: (holder) => {
      deadline ??= Date.now() + REMOVAL_LOCK_WAIT_MS;
      if (remainingMs() > 0) notice(holder);
    },
  };
}

const REMOVAL_OUTPUT: RemovalOutput = {
  error: (line) => console.error(line),
  fail: () => {
    process.exitCode = 1;
  },
};

interface RemoveOptions {
  beforeRemove?: (workspace: string) => void;
  output?: RemovalOutput;
  operation?: StimContext;
  removedBy?: 'worktree-remove' | 'gc' | 'maintenance';
  force?: boolean;
  /** Wait for a background pass that holds a workspace's native-run lock before keeping the workspace; true by default. */
  backgroundLockWait?: boolean;
  linkedOnly?: boolean;
  /** A modification to a tracked file is dirty work even in the files `pod install` rewrites, as in a checkout Stim never ran in. */
  podChurnIsDirty?: boolean;
  guard?: (lockedKeys: readonly string[]) => string[] | Promise<string[]>;
  /** A HEAD whose change gc proved is on the default branch; its local-only commits do not block removal. */
  mergedHead?: string;
  /** The HEAD the caller approved for removal; the worktree is kept when HEAD is anything else under the locks. */
  expectedHead?: string;
  /**
   * Archive uncommitted and untracked files under `$STIM_HOME/archive/worktrees` instead of refusing them; the worktree
   * is kept when the archive cannot be written or verified, or the files change before git removes it.
   */
  archiveDirty?: {
    pullRequest: { number: number; url: string; state: string } | null;
    onArchived: (archive: WorktreeArchive) => void;
  };
}

function blockersOf(inspection: RemovalInspection, opts: RemoveOptions): string[] {
  return opts.archiveDirty ? inspection.blockers.filter((blocker) => blocker !== DIRTY_BLOCKER) : inspection.blockers;
}

interface RemovalInspection {
  dirtyLines: string[];
  podChurn: string[];
  cookies: string[];
  unpushed: string[] | null;
  blockers: string[];
  timedOut?: boolean;
}

function removalMarkRoots(path: string, keys: readonly string[]): Set<string> {
  const roots = new Set<string>();
  try {
    const nativeRoot = realpathSync.native(path);
    for (const key of new Set(keys)) {
      try {
        if (realpathSync.native(key) !== nativeRoot) continue;
        const mark = readGcMark(realpathSync(key));
        if (mark) roots.add(mark.root);
      } catch {}
    }
  } catch {}
  return roots;
}

export function removalPath(target: string | undefined, cwd: string = process.cwd()): string {
  return canonicalExistingPath(target ?? cwd);
}

// The registry keys a worktree by the path git reports, which is the real
// path. Canonicalize from the deepest ancestor that exists so a symlinked or
// not-yet-created directory yields the same key git will.
function canonicalExistingPath(target: string): string {
  const resolved = resolve(target);
  let existing = resolved;
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return resolved;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return resolve(realpathSync(existing), ...missing);
}

async function inspectRemoval(
  path: string,
  mergedHead?: string,
  operation?: StimContext,
  podChurnIsDirty = false,
): Promise<RemovalInspection> {
  try {
    return await inspectGit(path, mergedHead, operation, podChurnIsDirty);
  } catch (error) {
    if (!isTimeoutError(error)) throw error;
    return timedOutInspection(error);
  }
}

function timedOutInspection(error: unknown): RemovalInspection {
  const blocker = `a git safety check timed out: ${error instanceof Error ? error.message : String(error)}`;
  return {
    dirtyLines: [],
    podChurn: [],
    cookies: [],
    unpushed: null,
    blockers: [blocker],
    timedOut: true,
  };
}

async function inspectGit(
  path: string,
  mergedHead?: string,
  operation?: StimContext,
  podChurnIsDirty = false,
): Promise<RemovalInspection> {
  const options = {
    removal: true,
    env: operation?.env,
    signal: operation?.signal,
    declareFor: operation,
  };
  const gitAnswered = await hasUncommittedWorkAsync(path, options);
  const allDirty = gitAnswered ? await dirtyPathsAsync(path, { limit: Infinity }, options) : [];
  const { lines: withoutCookies, cookies } = excludeWatchmanCookies(allDirty ?? []);
  const { lines: dirtyLines, restore: podChurn } = podChurnIsDirty
    ? { lines: withoutCookies, restore: [] }
    : excludePodChurn(withoutCookies, provenPodChurn(path, withoutCookies, customIosDirs(path)));
  const dirty = gitAnswered === null || allDirty === null ? null : dirtyLines.length > 0;
  const unpushed = await unpushedCommitsAsync(path, options);
  const merged = Boolean(mergedHead) && (await resolveFullRefAsync(path, 'HEAD', options)) === mergedHead;
  const blockers = removalBlockers({
    dirty,
    unpushed: merged && unpushed ? [] : unpushed,
  });
  const submodules = await hasPopulatedSubmodulesAsync(path, options);
  if (submodules === null) blockers.push('could not check for initialized submodules; re-run with --force to override');
  else if (submodules) blockers.push('initialized submodules, which git removes only with --force');
  const hidden = await hiddenEditHold(path, operation?.signal);
  if (hidden) blockers.push(`${hidden}; re-run with --force to override`);
  return { dirtyLines, podChurn, cookies, unpushed, blockers };
}

async function printRemovalRefusal(
  path: string,
  inspection: RemovalInspection,
  output: RemovalOutput,
  operation?: StimContext,
): Promise<void> {
  const { blockers, dirtyLines, unpushed } = inspection;
  output.error(chalk.red(`Refusing to remove ${path}:`));
  for (const blocker of blockers) output.error(chalk.red(`  - ${blocker}`));
  if (inspection.timedOut) {
    output.error(chalk.dim('Git did not answer in time, so Stim cannot tell whether the worktree holds unsaved work.'));
    output.error(chalk.dim(`Retry once git responds; check with: git -C ${shellQuoted(path)} status`));
    output.fail();
    return;
  }
  if (
    unpushed &&
    unpushed.length &&
    !(await hasRemoteAsync(path, {
      env: operation?.env,
      signal: operation?.signal,
    }))
  ) {
    output.error(
      chalk.dim(
        '  (no remote is configured for this worktree, so every commit no other local branch reaches counts as unpushed)',
      ),
    );
  }
  for (const line of dirtyLines.slice(0, 10)) output.error(chalk.dim(`      ${line}`));
  if (dirtyLines.length) output.error(chalk.dim(`  (git -C ${shellQuoted(path)} status -s for the full list)`));
  output.error(chalk.dim('First: commit or push the branch (only commits found nowhere else are counted,'));
  output.error(chalk.dim("so pushing publishes nothing but this worktree's own work)."));
  const status = await branchStatusAsync(path, { env: operation?.env, signal: operation?.signal });
  if (unpushed?.length && status?.branch === null && status.head) {
    output.error(chalk.dim(`HEAD is detached at ${status.head}. Keep its commits before removal:`));
    output.error(chalk.dim(`  git -C ${shellQuoted(path)} branch <name> ${status.head}`));
  }
  for (const line of removalRemedy(dirtyLines, { worktree: path })) output.error(chalk.dim(line));
  output.error(
    chalk.dim('--force is a last resort -- it discards uncommitted changes and untracked files permanently.'),
  );
  if (status?.branch) output.error(chalk.dim('Committed work stays on the branch.'));
  output.fail();
}

function reportIgnoredFiles(ignored: string[], output: RemovalOutput): void {
  if (!ignored.length) return;
  output.error(
    chalk.dim(
      `ignored files here differ from the source checkout and are gone with the worktree: ${ignored.slice(0, 5).join(', ')}${ignored.length > 5 ? ` (+${ignored.length - 5} more)` : ''}`,
    ),
  );
}

async function differingIgnoredFiles(path: string, main: string, operation?: StimContext): Promise<string[]> {
  const listed = await listGitignoredEntries(path, {
    env: operation?.env,
    signal: operation?.signal,
    declareFor: operation,
    timeoutMs: 30_000,
  }).catch(() => {
    operation?.signal.throwIfAborted();
    return [];
  });
  const different: string[] = [];
  for (const rel of listed.slice(0, 200)) {
    try {
      const mine = await lstat(join(path, rel));
      if (!mine.isFile() || mine.size > 64 * 1024) continue;
      const theirs = await lstat(join(main, rel)).catch(() => null);
      if (
        !theirs ||
        !theirs.isFile() ||
        mine.size !== theirs.size ||
        !(await readFile(join(path, rel))).equals(await readFile(join(main, rel)))
      )
        different.push(rel);
    } catch {
      operation?.signal.throwIfAborted();
    }
  }
  return different;
}

function deleteWatchmanCookies(path: string, cookies: string[]): void {
  for (const cookie of cookies) rmSync(join(path, cookie), { force: true });
}

async function restorePodChurn(
  path: string,
  files: string[],
  output: RemovalOutput,
  operation?: StimContext,
): Promise<void> {
  for (const file of files) {
    if (
      await restoreFileAsync(path, file, {
        env: operation?.env,
        signal: operation?.signal,
        declareFor: operation,
      })
    ) {
      output.error(chalk.dim(`  restored ${file} (pod install churn; the worktree is being removed)`));
    } else {
      output.error(chalk.yellow(`  could not restore ${file}; git may refuse to remove the worktree`));
    }
  }
}

function printRemovalCleanup(result: ReclaimAllResult, failed: boolean, output: RemovalOutput): void {
  for (const line of poolLines(result)) output.error(line);
  for (const device of result.deletedDevices) {
    output.error(chalk.dim(phaseLine('device', `deleted ${device}`)));
  }
  for (const session of result.stoppedSessions) {
    output.error(chalk.dim(phaseLine('device', `stopped remote session ${session}`)));
  }
  for (const tunnel of result.stoppedTunnels) {
    output.error(chalk.dim(phaseLine('lan', `stopped the ${tunnel} tunnel`)));
  }
  for (const lease of result.releasedLeases) {
    output.error(chalk.dim(phaseLine('lease', releasedLeaseFact(lease))));
  }
  for (const pid of result.killedPids) output.error(chalk.dim(phaseLine('metro', `killed pid ${pid}`)));
  if (!failed) {
    for (const dir of result.removedWorkspaceDirs) output.error(chalk.dim(phaseLine('workspace', `removed ${dir}`)));
  }
  if (result.dereferenced.length) {
    output.error(chalk.dim(phaseLine('workspace', `no longer referenced: ${result.dereferenced.join(', ')}`)));
  }
  for (const skipped of result.skippedDevices) {
    output.error(
      (failed ? chalk.dim : chalk.yellow)(
        phaseLine('device', `kept ${describeKeptDevice(skipped)} (${skipped.reason})`),
      ),
    );
  }
}

async function archiveBeforeRemoval(
  path: string,
  repository: string,
  branch: string | null,
  head: string | null,
  opts: RemoveOptions,
  output: RemovalOutput,
): Promise<WorktreeArchive | null> {
  try {
    if (!head) throw new Error('its HEAD could not be read');
    return await archiveWorktreeChanges({
      path,
      repository,
      branch,
      head,
      pullRequest: opts.archiveDirty?.pullRequest ?? null,
      operation: opts.operation,
    });
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    opts.operation?.signal.throwIfAborted();
    output.error(
      chalk.red(
        `Refusing to remove ${path}: could not archive its uncommitted changes: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`,
      ),
    );
    output.fail();
    return null;
  }
}

// Claude Code's worktree tool locks the worktree its session or subagent works in with the reason
// `claude session|agent <id> (pid <pid>[ start <time>])`, and blocks `git -C <shared checkout>` from that session.
const CLAUDE_CODE_LOCK = /^claude (session|agent) (.+) \(pid (\d+)(?: start .+)?\)$/;

function inWorktreeRepository(root: string, cwd: string): boolean {
  const top = nativeCanonicalPath(root);
  let dir = nativeCanonicalPath(cwd);
  if (!isPathPrefix(top, dir)) return false;
  for (; dir !== top && dirname(dir) !== dir; dir = dirname(dir)) if (existsSync(join(dir, '.git'))) return false;
  return true;
}

function refuseLockedWorktree(
  path: string,
  reason: string | undefined,
  source: string,
  operation: StimContext | undefined,
  output: RemovalOutput,
): void {
  const fromInside = inWorktreeRepository(path, operation?.cwd ?? process.cwd())
    ? `git worktree unlock ${shellQuoted(path)}`
    : null;
  const fromSource = `git -C ${shellQuoted(source)} worktree unlock ${shellQuoted(path)}`;
  const claude = reason === undefined ? null : CLAUDE_CODE_LOCK.exec(reason);
  if (claude) {
    output.error(
      chalk.red(
        `Refusing to remove ${path}: Claude Code ${claude[1]} ${claude[2]} (pid ${claude[3]}) has it locked while it works there.`,
      ),
    );
    output.error(
      chalk.dim(
        fromInside
          ? `If this is that ${claude[1]}, unlock it, then retry: ${fromInside}`
          : `From that ${claude[1]}, run git worktree unlock ${shellQuoted(path)} in the worktree, then retry. Once it has ended, unlock it from here, then retry: ${fromSource}`,
      ),
    );
  } else {
    output.error(
      chalk.red(`Refusing to remove ${path}: git has it locked${reason === undefined ? '' : ` (${reason})`}.`),
    );
    output.error(chalk.dim(`Unlock it, then retry: ${fromInside ?? fromSource}`));
  }
  output.fail();
}

export async function removeWorktreeTarget(target: string | undefined, opts: RemoveOptions = {}): Promise<boolean> {
  let removed = false;
  await runRemove(target, opts, () => {
    removed = true;
  });
  return removed;
}

async function runRemove(target: string | undefined, opts: RemoveOptions, onRemoved: () => void): Promise<void> {
  const output = opts.output ?? REMOVAL_OUTPUT;
  try {
    await removeOrRefuse(target, opts, onRemoved, output);
  } catch (error) {
    if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
      throw error;
    opts.operation?.signal.throwIfAborted();
    if (!isTimeoutError(error)) throw error;
    await printRemovalRefusal(
      removalPath(target, opts.operation?.cwd),
      timedOutInspection(error),
      output,
      opts.operation,
    );
  }
}

function recordedSpelling(canonical: string, target: string | undefined, operation?: StimContext): string {
  const literal = resolve(target ?? operation?.cwd ?? process.cwd());
  return !hasRegisteredProjectUnder(canonical) && hasRegisteredProjectUnder(literal) ? literal : canonical;
}

function refusedLocation(worktrees: readonly WorktreeEntry[], path: string, output: RemovalOutput): boolean {
  const nested = nestedWorktrees(worktrees, path);
  if (nested.length) {
    output.error(chalk.red(`Refusing to remove ${path}: it contains the worktree ${nested.join(', ')}.`));
    output.error(chalk.dim('Remove the nested worktree first, then retry.'));
    output.fail();
    return true;
  }
  if (process.platform !== 'win32' || !isPathPrefix(nativeCanonicalPath(path), nativeCanonicalPath(process.cwd())))
    return false;
  output.error(
    chalk.red(
      `Refusing to remove ${path}: Windows cannot delete a folder that is a working directory, and this command runs inside it.`,
    ),
  );
  output.error(
    chalk.dim(
      `Run it from outside the worktree with its path, in PowerShell: Set-Location -LiteralPath ${powershellQuoted(dirname(path))}; stim worktree remove ${powershellQuoted(path)}`,
    ),
  );
  output.fail();
  return true;
}

async function removeOrRefuse(
  target: string | undefined,
  opts: RemoveOptions,
  onRemoved: () => void,
  output: RemovalOutput,
): Promise<void> {
  const options = {
    removal: true,
    env: opts.operation?.env,
    signal: opts.operation?.signal,
    declareFor: opts.operation,
  };
  const lockWait = removalLockWait(output, opts.backgroundLockWait);
  options.signal?.throwIfAborted();
  const poolError = parkedMaxSetting('ios').error || parkedMaxSetting('android').error;
  if (poolError) {
    output.error(chalk.red(poolError));
    output.error(chalk.dim(POOL_SETTING_REMEDY));
    output.fail();
    return;
  }
  let path = removalPath(target, opts.operation?.cwd);
  const removalSpelling = path;
  if (!existsSync(path)) {
    path = recordedSpelling(path, target, opts.operation);
    opts.beforeRemove?.(path);
    const pending = getProject(path);
    if (
      pending?.worktreeRemovalComplete === true &&
      pending.worktreeBranchOwned === true &&
      pending.worktreeBranch &&
      pending.worktreeMainRoot &&
      pending.worktreePendingBranchSha
    ) {
      const branch = pending.worktreeBranch;
      const mainRoot = pending.worktreeMainRoot;
      if (!existsSync(mainRoot)) {
        output.error(chalk.red(`Cannot finish branch cleanup for ${path}: source checkout ${mainRoot} is missing.`));
        output.error(chalk.dim(`Delete ${branch} from the repository, then run \`stim gc\`.`));
        output.fail();
        return;
      }
      opts.beforeRemove?.(removalPath(mainRoot));
      if (!(await branchExistsAsync(mainRoot, branch, options))) {
        await withConfigLockAsync(() => removeProject(path));
        output.error(chalk.dim(phaseLine('branch', `${branch} is already absent; cleared its pending cleanup record`)));
        return;
      }
      const checkedOutAt = (await listWorktreesAsync(mainRoot, options)).find(
        (candidate) => candidate.branch === branch && resolve(candidate.path) !== resolve(path),
      )?.path;
      if (checkedOutAt) {
        output.error(chalk.red(`Refusing pending cleanup for ${branch}: it is checked out at ${checkedOutAt}.`));
        output.error(chalk.dim('Switch that worktree to another branch, then retry this command.'));
        output.fail();
        return;
      }
      const currentSha = await resolveFullRefAsync(mainRoot, `refs/heads/${branch}`, options);
      if (currentSha !== pending.worktreePendingBranchSha) {
        output.error(
          chalk.red(
            `Refusing pending cleanup for ${branch}: its tip changed from ${pending.worktreePendingBranchSha} to ${currentSha || 'an unknown commit'}.`,
          ),
        );
        output.error(chalk.dim('The branch can contain new work. Inspect it and delete it manually if appropriate.'));
        output.fail();
        return;
      }
      try {
        await deleteBranchAsync(mainRoot, branch, pending.worktreePendingBranchSha, options);
        await withConfigLockAsync(() => removeProject(path));
        output.error(chalk.dim(phaseLine('branch', `deleted ${branch}; cleared its pending cleanup record`)));
      } catch (error) {
        if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
          throw error;
        output.error(chalk.red(`Could not delete branch ${branch}: ${String((error as Error)?.message || error)}`));
        output.error(chalk.dim(`Retry with: stim worktree remove ${shellQuoted(path)}`));
        output.fail();
      }
      return;
    }
    const registered = Object.fromEntries(
      Object.entries(loadConfig()?.projects ?? {}).filter(([key]) => isPathPrefix(path, key)),
    );
    const { deadProjects, skipped } = opts.linkedOnly
      ? { deadProjects: [], skipped: [] }
      : classifyProjectEntries(registered, listMountedVolumes());
    if (skipped.length) {
      for (const kept of skipped) output.error(chalk.red(`Refusing to remove ${kept.dir}: ${kept.reason}.`));
      output.error(chalk.dim('Its absence cannot be confirmed, so its record is kept.'));
      output.fail();
      return;
    }
    if (deadProjects.length) {
      await reclaimDeletedWorktree(path, pending, output, lockWait, opts, options);
      return;
    }
    output.error(chalk.red(`No such worktree: ${path}`));
    output.fail();
    return;
  }

  const worktrees = await listWorktreesAsync(path, options);
  const entry = matchWorktreeEntry(worktrees, path);
  if (!entry) {
    if (!opts.linkedOnly && (await gitCommonDirAsync(path, options)) === null && hasRegisteredProjectUnder(path)) {
      await reclaimEnvironment(path, 'it is not a git repository', output, lockWait, opts.operation, opts.beforeRemove);
      return;
    }
    output.error(chalk.red(`Refusing to remove ${path}: it is not inside any worktree known to git.`));
    output.error(
      chalk.dim(
        '  Run it from inside the worktree, or pass the worktree root path, e.g. as printed by `git worktree list`.',
      ),
    );
    output.fail();
    return;
  }
  if (entry.bare) {
    output.error(chalk.red(`Refusing to remove ${path}: ${entry.path} is the bare repository, not a worktree.`));
    output.error(chalk.dim('  Pass a worktree path, e.g. as printed by `git worktree list`.'));
    output.fail();
    return;
  }
  const source = sourceCheckoutOf(worktrees);
  if ('refusal' in source) {
    output.error(chalk.red(`Refusing to remove ${path}: ${source.refusal}`));
    output.fail();
    return;
  }
  if (entry.path === source.path && opts.linkedOnly) {
    output.error(chalk.red(`Refusing to remove ${path}: ${entry.path} is the source checkout.`));
    output.fail();
    return;
  }
  const isSource = entry.path === source.path;
  const entryRoot = nativeCanonicalPath(entry.path);
  const reclaimExclusions = () =>
    worktrees.flatMap((candidate) => {
      if (!existsSync(join(candidate.path, '.git'))) return [];
      const root = nativeCanonicalPath(candidate.path);
      return isPathPrefix(root, entryRoot) ? [] : [root];
    });
  if (entryRoot !== nativeCanonicalPath(path)) {
    const kind = isSource ? 'source checkout' : 'worktree';
    const wholeHint = isSource
      ? `Run it from ${entry.path} to reclaim all projects in that checkout.`
      : `Pass ${entry.path} to remove the whole worktree.`;
    const project = projectAtOrAbove(entry.path, path);
    if (!project) {
      output.error(chalk.red(`Refusing to reclaim from ${path}: no Stim project is registered at or above it.`));
      output.error(chalk.dim(`  Run it from the project folder. ${wholeHint}`));
      output.fail();
      return;
    }
    output.error(
      chalk.dim(`${path} is inside the ${kind} ${entry.path}; reclaiming only the project ${project}. ${wholeHint}`),
    );
    await reclaimEnvironment(
      project,
      isSource ? 'it is the source checkout' : 'it was run from a subfolder of the worktree',
      output,
      lockWait,
      opts.operation,
      opts.beforeRemove,
      {
        preserveRootProject: !isSource && nativeCanonicalPath(project) === entryRoot,
        excludedRoots: reclaimExclusions(),
      },
    );
    return;
  }
  if (isSource) {
    await reclaimEnvironment(
      entry.path,
      'it is the source checkout',
      output,
      lockWait,
      opts.operation,
      opts.beforeRemove,
      { excludedRoots: reclaimExclusions() },
    );
    return;
  }
  path = entry.path;
  if (entry.locked) {
    refuseLockedWorktree(path, entry.lockedReason, source.path, opts.operation, output);
    return;
  }
  if (refusedLocation(worktrees, path, output)) return;

  const service = serviceRunningFrom(path, nativeCanonicalPath);
  if (service) {
    output.error(
      chalk.red(
        service.argument
          ? `Refusing to remove ${path}: it runs the stim service ${service.label} (${service.argument}). ${SERVICE_IN_USE.code}`
          : `Refusing to remove ${path}: could not read ${service.plist} to check whether the stim service ${service.label} runs from it. ${SERVICE_IN_USE.code}`,
      ),
    );
    output.error(
      chalk.dim(
        `\`--force\` does not override this. Reinstall the service from another build with \`stim service install --label ${service.label}\`, or remove it with \`stim service uninstall --label ${service.label}\`, then retry.`,
      ),
    );
    output.fail();
    return;
  }
  const cli = stimCliUseOf(path, nativeCanonicalPath, stimCliEntries(opts.operation?.env));
  if (cli.length) {
    output.error(chalk.red(`Refusing to remove ${path}: ${cli.join('; ')}.`));
    output.error(chalk.dim('Run stim from another checkout or install, or point PATH elsewhere, then retry.'));
    output.fail();
    return;
  }

  const project = getProject(path);
  const branch = entry.branch;
  const ownsBranch = Boolean(branch && project?.worktreeBranchOwned === true && project.worktreeBranch === branch);
  const approvedBranchSha = ownsBranch ? await resolveFullRefAsync(path, 'HEAD', options) : null;
  let mergedHead = opts.mergedHead;
  let inspection = await inspectRemoval(path, mergedHead, opts.operation, opts.podChurnIsDirty);
  if (
    inspection.blockers.length &&
    !opts.force &&
    !mergedHead &&
    inspection.unpushed?.length &&
    !inspection.dirtyLines.length
  ) {
    const head = await resolveFullRefAsync(path, 'HEAD', options);
    const [lookup] = head
      ? await refreshPullRequests({ maxAgeMs: 0, operation: opts.operation })(path, [
          { path, cwd: path, branch: branch ?? null, head },
        ])
      : [];
    const pr = endedPullRequest(lookup);
    if (head && pr?.state === 'merged') {
      mergedHead = head;
      inspection = await inspectRemoval(path, mergedHead, opts.operation, opts.podChurnIsDirty);
      output.error(
        chalk.dim(`HEAD is in the merged PR #${pr.number} (${pr.url}); its local-only commits stay on GitHub.`),
      );
    }
  }
  if (blockersOf(inspection, opts).length && !opts.force) {
    await printRemovalRefusal(path, inspection, output, opts.operation);
    return;
  }

  const deleteOwnedBranch = Boolean(ownsBranch && approvedBranchSha && inspection.unpushed?.length === 0);
  const retainedBranchReason = !branch
    ? null
    : !ownsBranch
      ? 'Stim did not create it'
      : inspection.unpushed === null
        ? 'Stim could not verify whether it has unique commits'
        : inspection.unpushed.length > 0
          ? `it has ${plural(inspection.unpushed.length, 'unique commit')}`
          : null;
  const branchDeleteCwd = source.path;

  let archive: WorktreeArchive | null = null;
  let gitRemoving = false;
  let buildAreas: BuildAreaRecord[] = [];
  await withManagedRemoteWorktreeRemovalLock(
    path,
    () =>
      withReclaimLocks(
        () => reclaimKeys(path),
        async (lockedKeys) => {
          options.signal?.throwIfAborted();
          if ((await opts.guard?.(lockedKeys))?.length) return;
          options.signal?.throwIfAborted();
          const inspectedHead = await resolveFullRefAsync(path, 'HEAD', options);
          if (opts.expectedHead && inspectedHead !== opts.expectedHead) {
            output.error(chalk.red(`Refusing to remove ${path}: its HEAD moved since it was checked.`));
            output.fail();
            return;
          }
          const current = await inspectRemoval(path, mergedHead, opts.operation, opts.podChurnIsDirty);
          if (blockersOf(current, opts).length && !opts.force) {
            await printRemovalRefusal(path, current, output, opts.operation);
            return;
          }
          if (opts.archiveDirty && !opts.force && current.dirtyLines.length) {
            const saved = await archiveBeforeRemoval(path, source.path, branch ?? null, inspectedHead, opts, output);
            if (!saved) return;
            archive = saved;
          }
          const discardArchive = async (): Promise<void> => {
            if (archive) await discardWorktreeArchive(archive);
          };
          // @ref LLP 0027#removal-tears-services-down -- the data goes first, so a failure refuses with nothing touched
          const keptBack = await teardownReclaimed(lockedKeys, opts.force === true, output.error, opts.operation);
          if (keptBack) {
            await discardArchive();
            output.error(chalk.red(`Refusing to remove ${path}: ${keptBack}`));
            output.error(chalk.dim(`The directory and Stim ownership record for ${path} were kept.`));
            output.fail();
            return;
          }
          const recorded = lockedKeys.flatMap((key) => readBuildAreas(readWorkspaceState(key)));
          const result = await reclaimAll(path, lockedKeys, {
            preserveAllProjects: true,
            removedBy: opts.removedBy ?? 'worktree-remove',
            lockWait,
            operation: opts.operation,
          });
          if (result.keptEntries.length) {
            await discardArchive();
            reportRetainedResources(path, result, output);
            return;
          }
          let headMoved = false;
          if (!opts.force) {
            try {
              headMoved = (await resolveFullRefAsync(path, 'HEAD', options)) !== inspectedHead;
            } catch (error) {
              if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
                throw error;
              opts.operation?.signal.throwIfAborted();
              if (!isTimeoutError(error)) throw error;
              await discardArchive();
              await printRemovalRefusal(path, timedOutInspection(error), output, opts.operation);
              output.error(chalk.dim(`The directory and Stim ownership record for ${path} were kept.`));
              printRemovalCleanup(result, true, output);
              return;
            }
          }
          if (headMoved) {
            await discardArchive();
            output.error(chalk.red(`Refusing to remove ${path}: its HEAD moved while its environment was reclaimed.`));
            output.error(chalk.dim(`The directory and Stim ownership record for ${path} were kept.`));
            printRemovalCleanup(result, true, output);
            output.fail();
            return;
          }
          await restorePodChurn(path, current.podChurn, output, opts.operation);
          options.signal?.throwIfAborted();
          deleteWatchmanCookies(path, current.cookies);
          const ignored = await differingIgnoredFiles(path, source.path, opts.operation);
          const trash = await moveIgnoredTreesToTrash(path, {
            env: options.env,
            signal: options.signal,
            declareFor: opts.operation,
          });
          const stale = await archiveRefusal(path, archive, opts.operation);
          if (stale) {
            const unrestored = trash ? await restoreTrashedTrees(trash) : [];
            if (trash && unrestored.length) {
              output.error(
                chalk.yellow(
                  `Could not move ${unrestored.join(', ')} back into ${path}; ${unrestored.length === 1 ? 'it stays' : 'they stay'} in ${trash.dir}, which stim gc keeps while ${path} exists.`,
                ),
              );
            }
            await discardArchive();
            output.error(chalk.red(`Refusing to remove ${path}: ${stale}.`));
            output.error(chalk.dim(`The directory and Stim ownership record for ${path} were kept.`));
            printRemovalCleanup(result, true, output);
            output.fail();
            return;
          }
          const obsoleteMarks = removalMarkRoots(path, [removalSpelling, ...lockedKeys]);
          gitRemoving = true;
          try {
            await removeWorktreeAsync(path, {
              from: source.path,
              force: opts.force || archive !== null,
              env: options.env,
              signal: options.signal,
              declareFor: opts.operation,
            });
          } catch (error) {
            const unrestored = trash ? await restoreTrashedTrees(trash) : [];
            if (trash && unrestored.length) {
              output.error(
                chalk.yellow(
                  `Could not move ${unrestored.join(', ')} back into ${path}; ${unrestored.length === 1 ? 'it stays' : 'they stay'} in ${trash.dir}, which stim gc keeps while ${path} exists.`,
                ),
              );
            }
            if (error instanceof WorkspaceProcessCleanupError || (error instanceof Error && 'reportCleanup' in error))
              throw error;
            const message = String((error as Error)?.message || error);
            output.error(chalk.red(`git worktree remove failed: ${message}`));
            if (process.platform === 'win32' && /Permission denied/i.test(message)) {
              output.error(
                chalk.dim(
                  'Another process holds a file or directory inside the worktree. A shell or other process whose working directory is inside it keeps the folder; so does an adb server or emulator started from it, which `adb kill-server` releases. Sysinternals handle.exe lists other holders.',
                ),
              );
            }
            output.error(chalk.dim(`The directory and Stim ownership record for ${path} were kept.`));
            if (archive) output.error(chalk.dim(`Its uncommitted changes stay archived in ${archive.dir}.`));
            printRemovalCleanup(result, true, output);
            output.fail();
            return;
          }
          reportIgnoredFiles(ignored, output);
          // @ref LLP 0001#the-lane-marks-what-each-checkout-could-free -- an in-flight writer may republish this rebuildable record
          for (const root of obsoleteMarks) {
            try {
              rmSync(gcMarkFile(root), { force: true });
            } catch (error) {
              output.error(chalk.yellow(`Could not retire the cleanup mark of ${root}: ${String(error)}`));
            }
          }
          if (archive) {
            opts.archiveDirty?.onArchived(archive);
            output.error(
              chalk.dim(
                phaseLine(
                  'archive',
                  `saved ${plural(archive.tracked.length + archive.untracked.length, 'uncommitted file')} to ${archive.dir}; restore: ${archive.restore.join(' && ')}`,
                ),
              ),
            );
          }
          onRemoved();
          buildAreas = recorded;
          try {
            for (const key of result.reclaimedKeys) {
              if (key === path) continue;
              try {
                await withConfigLockAsync(() => removeProject(key));
              } catch (error) {
                output.error(chalk.yellow(`Could not remove the project record of ${key}: ${String(error)}`));
                output.fail();
              }
            }
            forgetStatusMeasures(path, result.reclaimedKeys);
            const finish = (): void => {
              printRemovalCleanup(result, false, output);
              output.error(chalk.dim(phaseLine('removed', path)));
            };
            if (deleteOwnedBranch && branch) {
              if (!approvedBranchSha) {
                output.error(
                  chalk.yellow(phaseLine('branch', `kept ${branch} (Stim could not record its commit before removal)`)),
                );
                output.fail();
                finish();
                return;
              }
              await withConfigLockAsync(() =>
                upsertProject(path, {
                  worktreeRemovalComplete: true,
                  worktreePendingBranchSha: approvedBranchSha,
                }),
              );
              let checkedOutAt: string | undefined;
              try {
                checkedOutAt = (await listWorktreesAsync(branchDeleteCwd, options)).find(
                  (candidate) => candidate.branch === branch && resolve(candidate.path) !== resolve(path),
                )?.path;
              } catch (error) {
                if (
                  error instanceof WorkspaceProcessCleanupError ||
                  (error instanceof Error && 'reportCleanup' in error)
                )
                  throw error;
                opts.operation?.signal.throwIfAborted();
                if (!isTimeoutError(error)) throw error;
                output.error(
                  chalk.yellow(
                    phaseLine('branch', `kept ${branch} (git did not list the worktrees in time to check it)`),
                  ),
                );
                output.error(chalk.dim(`  Retry: stim worktree remove ${shellQuoted(path)}`));
                output.fail();
                finish();
                return;
              }
              if (checkedOutAt) {
                output.error(
                  chalk.yellow(phaseLine('branch', `kept ${branch} (it is checked out at ${checkedOutAt})`)),
                );
                output.error(
                  chalk.dim(
                    `  Switch that worktree to another branch, then retry: stim worktree remove ${shellQuoted(path)}`,
                  ),
                );
                output.fail();
                finish();
                return;
              }
              try {
                await deleteBranchAsync(branchDeleteCwd, branch, approvedBranchSha, options);
                output.error(chalk.dim(phaseLine('branch', `deleted ${branch}`)));
              } catch (error) {
                if (
                  error instanceof WorkspaceProcessCleanupError ||
                  (error instanceof Error && 'reportCleanup' in error)
                )
                  throw error;
                output.error(
                  chalk.yellow(phaseLine('branch', `kept ${branch} (${String((error as Error)?.message || error)})`)),
                );
                output.error(
                  chalk.dim(`  Retry with: git -C ${shellQuoted(branchDeleteCwd)} branch -D -- ${shellQuoted(branch)}`),
                );
                output.fail();
                finish();
                return;
              }
            } else if (branch && retainedBranchReason) {
              output.error(chalk.dim(phaseLine('branch', `kept ${branch} (${retainedBranchReason})`)));
            }
            await withConfigLockAsync(() => removeProject(path));
            finish();
          } finally {
            if (trash) {
              const moved = plural(trash.moved.length, 'ignored directory', 'ignored directories');
              const disposed = await disposeTrash(trash, opts.operation);
              output.error(
                chalk.dim(
                  phaseLine(
                    'trash',
                    disposed === 'background'
                      ? `deleting ${moved} in the background from ${trash.dir}`
                      : disposed === 'deleted'
                        ? `deleted ${moved}`
                        : `left ${moved} in ${trash.dir}; stim gc deletes them`,
                  ),
                ),
              );
            }
          }
        },
        opts.operation,
        opts.beforeRemove,
      ),
    { signal: opts.operation?.signal, declareSpawnsFor: opts.operation },
  )
    .catch(async (error: unknown) => {
      if (archive && !gitRemoving) await discardWorktreeArchive(archive);
      throw error;
    })
    .finally(() => {
      if (archive) releaseWorktreeArchive(archive);
    });
  await dropRemovedBuildAreas(buildAreas, output, opts.operation);
}

export const removeOp: Op = defineOp({
  name: 'remove',
  arguments: '[target]',
  description:
    'Remove a worktree, its unused Stim-created branch, build artifacts, owned devices, and Metro port. Defaults to the current workspace. On the source checkout it reclaims the environment only and leaves the tree in place. From a subfolder, in the source checkout or in a linked worktree, it reclaims only the project at or above that folder, with the projects nested under it, and leaves the tree; pass the root of a linked worktree to remove it.',
  options: {
    force: {
      flags: '--force',
      description: 'remove even when the worktree holds uncommitted or unpushed work or initialized submodules',
    },
  },
  run: async ({ args: [target], options: opts }) => {
    await removeWorktreeTarget(target, { force: opts.force });
  },
});

export const addOp: Op = defineOp({
  name: 'add',
  arguments: '<path> [commit-ish]',
  description:
    'Create a linked worktree as git worktree add does, already warmed: where the file system clones, it is cloned from the source checkout, tracked and ignored files together, and anywhere else git creates it and the warm copies into it.',
  options: {
    branch: {
      flags: '-b, --branch <branch>',
      description: 'create this branch at the commit-ish and check it out in the new worktree',
    },
    refresh: {
      flags: '--refresh',
      description:
        'Before adding, fast-forward the source checkout to its upstream and install what the new commits moved, as worktree warm --refresh does. With no commit-ish, the worktree starts from the refreshed source HEAD.',
    },
  },
  run: async ({ args: [path, commitish], options: opts }) => {
    const { value, interrupted } = await runProcessOperation(process.cwd(), async (operation) => {
      try {
        return await addWorktreeTarget({
          cwd: operation.cwd,
          path,
          branch: opts.branch,
          commitish,
          refresh: opts.refresh,
          operation,
        });
      } catch (error) {
        if (!operation.signal.aborted || error instanceof WorkspaceProcessCleanupError) {
          const failure = error instanceof Error ? error : new Error(String(error));
          const code = 'code' in failure ? failure.code : undefined;
          console.error(chalk.red(`Could not add the worktree: ${failure.message}`));
          const claim = claimFailure(error, `stim worktree add${opts.refresh ? ' --refresh' : ''}`);
          if (claim) console.error(chalk.dim(claim.remedy));
          if (typeof code === 'string' && code.startsWith('STIM_')) console.error(chalk.red(`failed: ${code}`));
        }
        return { exitCode: 1 };
      }
    });
    if (interrupted !== null) process.exitCode = interrupted;
    else if (value.exitCode) process.exitCode = 1;
  },
});

const worktree: Op = defineOp({
  name: 'worktree',
  description: 'Add, warm, remove and list Git worktrees',
  commands: [addOp, warmOp, removeOp, listOp, claudeHooksOp],
});

export default worktree;
