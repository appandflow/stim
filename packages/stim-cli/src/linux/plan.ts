import type { StimContext } from '@stim-cli/core';
import { realpathSync } from 'node:fs';
import type { LinuxBuildPlanPayload } from '@stim-cli/core/state';
import { namedBuildMachine, OffloadRefusal, requireLocalBuild, resolveBuildPlacement } from '../build-placement.ts';
import {
  crossesGitBoundary,
  linuxConfigurationLabel,
  resolveLinuxAppPlan,
  resolveLinuxConfiguration,
} from '../integrations/linux-project.ts';
import { NO_PROJECT_REFUSAL } from '../workspace/project.ts';
import {
  resolveProjectSettingsAsync,
  settingShapeErrors,
  settingValueAt,
  SETTING_SHAPE_REMEDY,
} from '../workspace/settings.ts';

const LINUX_PHASE1_BUILD_REASON = 'remote Linux build offload is not yet enabled on this CLI';
const LINUX_PHASE1_BUILD_REMEDY = 'Run with --remote-build local or --remote-build auto on a Linux host.';

export function refuseLinuxDeviceBackend(value: string | undefined): void {
  if (!value) return;
  const lower = value.toLowerCase();
  if (lower === 'eas' || lower === 'proxy') {
    throw Object.assign(new Error(`stim linux has no ${value} backend. Use local or a remote Linux machine.`), {
      code: 'STIM_BAD_ARG',
      remedy: 'Pass --remote local or a paired Linux machine name.',
    });
  }
}

export function enforcePhase1LinuxBuildPlacement(selected: string): void {
  requireLocalBuild(selected, LINUX_PHASE1_BUILD_REASON, LINUX_PHASE1_BUILD_REMEDY);
  if (namedBuildMachine(selected)) {
    throw new OffloadRefusal(selected, LINUX_PHASE1_BUILD_REASON, LINUX_PHASE1_BUILD_REMEDY);
  }
}

export async function planLinux(
  context: StimContext,
  root: string,
  remoteFlag?: string,
  buildMachineFlag?: string,
  configurationFlag?: string,
): Promise<LinuxBuildPlanPayload> {
  refuseLinuxDeviceBackend(remoteFlag);
  const configuration = resolveLinuxConfiguration(configurationFlag);
  root = realpathSync(root);
  if (context.cwd && crossesGitBoundary(root, context.cwd)) {
    throw Object.assign(new Error(NO_PROJECT_REFUSAL.message), NO_PROJECT_REFUSAL);
  }
  const { settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: context.signal,
  });
  const [shape] = settingShapeErrors(settings);
  if (shape) throw new Error(`${shape} ${SETTING_SHAPE_REMEDY}`);
  const selected = resolveBuildPlacement(buildMachineFlag);
  if (selected.failure) throw Object.assign(new Error(selected.failure.message), selected.failure);
  enforcePhase1LinuxBuildPlacement(selected.selected);
  const configuredRemote = settingValueAt(settings, 'linux.remote');
  const remote = remoteFlag ?? (typeof configuredRemote === 'string' ? configuredRemote : null);
  refuseLinuxDeviceBackend(remote ?? undefined);
  const plan = resolveLinuxAppPlan(root, settings, configuration, context.env);
  return {
    platform: 'linux',
    product: plan.product,
    configuration: linuxConfigurationLabel(configuration),
    buildMachine: selected.selected,
    buildCommand: plan.buildCommand,
    executable: plan.executable,
    arguments: plan.arguments,
    remote,
  };
}
