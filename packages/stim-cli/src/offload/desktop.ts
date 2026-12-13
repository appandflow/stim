import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { machineCapacity, type LinuxBuild, type WindowsBuild } from '@stim-cli/core/state';
import { namedBuildMachine, OffloadRefusal } from '../build-placement.ts';
import { desktopToolchain } from '../engine/toolchain.ts';
import type { BuildProgress } from '../engine/build-progress.ts';
import type { LinuxAppPlan } from '../integrations/linux-project.ts';
import type { WindowsAppPlan } from '../integrations/windows-project.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import {
  buildPlacementCandidates,
  chooseBuildMachine,
  closeOffload,
  offloadBuild,
  offloadPlacement,
  remotePhaseText,
} from '../offload/client.ts';

export async function offloadDesktop(
  platform: 'linux' | 'windows',
  root: string,
  plan: WindowsAppPlan | LinuxAppPlan,
  appDir: string,
  build: WindowsBuild | LinuxBuild,
  writer: NdjsonWriter,
  progress: BuildProgress,
  note: (line: string) => void,
  signal: AbortSignal,
): Promise<string | null> {
  const label = platform === 'linux' ? 'Linux' : 'Windows';
  const local = process.platform === (platform === 'linux' ? 'linux' : 'win32');
  const selected = build.buildMachine ?? 'auto';
  const here = machineCapacity();
  const { machines, localEnabled } = buildPlacementCandidates(selected, local);
  const placement = offloadPlacement({
    selected,
    machines: machines.length,
    here,
    localEnabled,
    unsupported: null,
    ...(local ? {} : { localDisabled: `${label} builds require ${label}` }),
  });
  if (!placement.offload) return null;
  note(`Looking for an approved ${label} build worker`);
  const choice = await chooseBuildMachine({
    projectRoot: root,
    target: { platform, local: desktopToolchain() },
    machines,
    selected,
    here,
    localEnabled,
    note,
  });
  const fallback = (reason: string) => {
    signal.throwIfAborted();
    if (!localEnabled || namedBuildMachine(selected) || !local) throw new OffloadRefusal(selected, reason);
    build.offloadFallback = reason;
    note(`${reason}. Building locally.`);
    return null;
  };
  if (typeof choice === 'string') return fallback(choice);
  const executable = basename(plan.executable);
  let staging: string | undefined;
  try {
    mkdirSync(dirname(appDir), { recursive: true });
    staging = mkdtempSync(join(dirname(appDir), 'fetch-'));
    const options = {
      product: plan.product,
      ...(plan.kind === 'custom'
        ? { buildCommand: plan.customCommand, executable: relative(root, plan.executable).split(sep).join('/') }
        : {}),
    };
    const outcome = await offloadBuild({
      choice,
      request:
        platform === 'windows'
          ? { platform, configuration: plan.configuration, windows: options, executable }
          : { platform, configuration: plan.configuration, linux: options, executable },
      stagingDir: join(staging, 'download'),
      note,
      onPhase: (phase, line) => note(remotePhaseText(phase, line, choice.machine)),
      onRecord: (entry) => writer.write({ ...entry, platform, offloadedTo: choice.machine }),
      onEnter: (phase) => {
        progress.place({ host: choice.machine, phase });
        progress.step(phase === 'fetch' ? 'install' : 'compile');
      },
    });
    signal.throwIfAborted();
    if (!outcome.ok) return fallback(outcome.reason);
    build.offloadedTo = outcome.machine;
    build.builtOn = outcome.machine;
    rmSync(appDir, { recursive: true, force: true });
    renameSync(outcome.artifactPath, appDir);
    return join(appDir, executable);
  } finally {
    closeOffload(choice);
    progress.place(null);
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
