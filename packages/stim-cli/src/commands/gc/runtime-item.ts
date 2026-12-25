import { realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { isClaimUnavailable } from '@stim-cli/core/ownership-claim';
import { androidHome, androidToolPath, listInstalledSystemImages } from '../../devices/android.ts';
import { listAllIosSimsAsync } from '../../devices/ios.ts';
import { runOperationFile } from '../../engine/operation-exec.ts';
import { WorkspaceProcessCleanupError } from '../../engine/workspace-process-lock.ts';
import { getExecutor } from '../../exec.ts';
import { measuredDirectorySizeAsync } from '../../fs-util.ts';
import { machineCleanupRefusal } from '../../stimd/passes/unowned.ts';
import { DEVICE_LIST_TIMEOUT_MS } from './devices.ts';
import { describeError } from './eas-sessions.ts';
import { listAvdRecords, parseSimRuntimeList, type SimRuntimeRecord } from './inventory.ts';
import type { GcOutput } from './results.ts';
import { deleteRuntimeFiles } from './runtime-files.ts';

const SIMCTL_TIMEOUT_MS = 60_000;
export const RUNTIME_ITEM_TIMEOUT_MS: number = 10 * 60_000;

interface RuntimeItemOutcome {
  failures: number;
  refusal?: { code: string; message: string; remedy: string };
}

function childEnvOf(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function runtimeLabel(runtime: SimRuntimeRecord): string {
  return `iOS ${runtime.version ?? '?'} simulator runtime (${runtime.identifier})`;
}

function isFatalError(error: unknown): boolean {
  return (
    isClaimUnavailable(error) ||
    error instanceof WorkspaceProcessCleanupError ||
    (error instanceof Error && 'reportCleanup' in error)
  );
}

/**
 * Deletes one unused iOS Simulator runtime after re-checking live `simctl` listings so a runtime with any
 * available or unavailable simulator attached is always refused.
 */
export async function deleteRuntimeItem(
  id: string,
  output: GcOutput,
  operation?: StimContext,
): Promise<RuntimeItemOutcome> {
  const env = operation?.env ?? process.env;
  const signal = operation?.signal;
  if (process.platform !== 'darwin')
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: 'iOS simulator runtimes can only be deleted on macOS.',
        remedy: 'Run this cleanup on the Mac that holds the simulator runtime.',
      },
    };
  // @ref LLP 0002#machine-wide-deletion-refuses-in-a-scoped-home -- runtimes are machine-wide
  const guarded = machineCleanupRefusal(env);
  if (guarded)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: guarded,
        remedy: 'Run cleanup from the default Stim home without STIM_HOME set.',
      },
    };
  const childEnv = childEnvOf(env);
  let sims: Awaited<ReturnType<typeof listAllIosSimsAsync>>;
  let runtimes: SimRuntimeRecord[];
  try {
    sims = await listAllIosSimsAsync({ includeUnavailable: true, operation, signal });
    const listing = await runOperationFile(operation, getExecutor(), 'xcrun', ['simctl', 'runtime', 'list', '-j'], {
      timeoutMs: SIMCTL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env: childEnv,
      cwd: operation?.cwd,
    });
    runtimes = parseSimRuntimeList(listing);
  } catch (error) {
    if (isFatalError(error)) throw error;
    signal?.throwIfAborted();
    return {
      failures: 0,
      refusal: {
        code: 'STIM_GC_FAILED',
        message: `Could not verify simulator runtimes before deleting ${id}: ${describeError(error)}`,
        remedy: 'Check that Xcode and simctl work (`xcrun simctl list`), then try again.',
      },
    };
  }
  const runtime = runtimes.find((entry) => entry.identifier === id);
  if (!runtime)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `iOS simulator runtime ${id} is not a registered runtime image.`,
        remedy: 'Refresh Storage to see the currently installed runtimes.',
      },
    };
  const label = runtimeLabel(runtime);
  if (!runtime.deletable)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `${label} cannot be deleted by simctl.`,
        remedy: 'Remove it from Xcode Settings > Components if needed.',
      },
    };
  if (!runtime.runtimeIdentifier)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `simctl reports no runtime identifier for ${label}, so Stim cannot verify whether any simulator uses it.`,
        remedy: `Run \`xcrun simctl runtime delete ${runtime.identifier}\` yourself after verifying no simulator uses it.`,
      },
    };
  const users = sims.filter((sim) => sim.runtime === runtime.runtimeIdentifier).length;
  if (users > 0)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `${label} is in use by ${users} ${users === 1 ? 'simulator' : 'simulators'}.`,
        remedy: 'Delete the simulators using this runtime first, then try again.',
      },
    };
  let freed: Awaited<ReturnType<typeof deleteRuntimeFiles>>;
  try {
    const remove = () =>
      runOperationFile(operation, getExecutor(), 'xcrun', ['simctl', 'runtime', 'delete', runtime.identifier], {
        timeoutMs: RUNTIME_ITEM_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        env: childEnv,
        cwd: operation?.cwd,
      });
    freed = await deleteRuntimeFiles(runtime, label, remove, signal);
  } catch (error) {
    if (isFatalError(error)) throw error;
    signal?.throwIfAborted();
    output.record('runtime', 'failed', label, {
      id: runtime.identifier,
      bytes: null,
      detail: describeError(error),
    });
    output.fail();
    return { failures: 1 };
  }
  output.record('runtime', 'done', label, {
    id: runtime.identifier,
    ...freed,
  });
  return { failures: 0 };
}

/**
 * Deletes one unused Android system image via `sdkmanager --uninstall` after re-checking every installed AVD
 * so an image referenced by any AVD, or when any AVD cannot be read, is refused.
 */
export async function deleteSystemImageItem(
  pkg: string,
  output: GcOutput,
  operation?: StimContext,
): Promise<RuntimeItemOutcome> {
  const env = operation?.env ?? process.env;
  const signal = operation?.signal;
  // @ref LLP 0002#machine-wide-deletion-refuses-in-a-scoped-home -- system images are machine-wide
  const scoped = machineCleanupRefusal(env);
  if (scoped)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: scoped,
        remedy: 'Run cleanup from the default Stim home without STIM_HOME set.',
      },
    };
  const sdk = androidHome(env);
  const scanNotices: string[] = [];
  const installed = listInstalledSystemImages((error) => scanNotices.push(describeError(error)), env, {
    includePartial: true,
  });
  if (scanNotices.length > 0)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_GC_FAILED',
        message: `Could not list Android system images before deleting ${pkg}: ${scanNotices.join('; ')}`,
        remedy: 'Check Android SDK directory permissions, then try again.',
      },
    };
  const image = installed.find((entry) => entry.pkg === pkg);
  if (!image)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `Android system image ${pkg} is not installed.`,
        remedy: 'Refresh Storage to see the currently installed system images.',
      },
    };
  const directory = join(sdk, 'system-images', `android-${image.api}`, image.tag, image.arch);
  let canonicalDirectory = directory;
  try {
    canonicalDirectory = realpathSync(directory);
  } catch {}
  // @ref LLP 0002#machine-wide-deletion-refuses-in-a-scoped-home -- system images are machine-wide
  const guarded = machineCleanupRefusal(env, [canonicalDirectory]);
  if (guarded)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: guarded,
        remedy: 'Run cleanup from the default Stim home without STIM_HOME set.',
      },
    };
  const avdNotices: string[] = [];
  const avds = listAvdRecords(avdNotices, env);
  if (avdNotices.length > 0)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_GC_FAILED',
        message: `Could not read every AVD to verify ${pkg} is unused: ${avdNotices.join('; ')}`,
        remedy: 'Fix the unreadable AVD files or permissions, then try again.',
      },
    };
  const unknownAvd = avds.find((avd) => avd.systemImage === null);
  if (unknownAvd)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_GC_FAILED',
        message: `Could not determine the system image of AVD ${unknownAvd.name}, so Stim cannot verify ${pkg} is unused.`,
        remedy: 'Check the AVD config.ini or uninstall the system image manually with sdkmanager.',
      },
    };
  const users = avds.filter((avd) => avd.systemImage === pkg).length;
  if (users > 0)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `Android system image ${pkg} is in use by ${users} ${users === 1 ? 'AVD' : 'AVDs'}.`,
        remedy: 'Delete the AVDs using this system image first, then try again.',
      },
    };
  const tool = androidToolPath('sdkmanager', process.platform, env);
  if (!isAbsolute(tool) && getExecutor().findExecutable(tool, { env }) === null)
    return {
      failures: 0,
      refusal: {
        code: 'STIM_BAD_ARG',
        message: `sdkmanager was not found in ${sdk} or on PATH, so Stim cannot uninstall ${pkg}.`,
        remedy: 'Install "Android SDK Command-line Tools (latest)" in Android Studio, then try again.',
      },
    };
  const label = `Android system image ${pkg}`;
  const bytes = await measuredDirectorySizeAsync(directory, { timeoutMs: DEVICE_LIST_TIMEOUT_MS, signal });
  try {
    await runOperationFile(operation, getExecutor(), tool, [`--sdk_root=${sdk}`, '--uninstall', pkg], {
      timeoutMs: RUNTIME_ITEM_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env: childEnvOf(env),
      cwd: operation?.cwd,
    });
  } catch (error) {
    if (isFatalError(error)) throw error;
    signal?.throwIfAborted();
    output.record('runtime', 'failed', label, {
      id: pkg,
      bytes: null,
      detail: describeError(error),
    });
    output.fail();
    return { failures: 1 };
  }
  output.record('runtime', 'done', label, {
    id: pkg,
    bytes,
    detail: `uninstalled ${pkg}`,
  });
  return { failures: 0 };
}
