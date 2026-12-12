import type { StimContext } from '@stim-cli/core';
import { realpathSync } from 'node:fs';
import type { WindowsBuildPlanPayload } from '@stim-cli/core/state';
import { namedBuildMachine, OffloadRefusal, requireLocalBuild, resolveBuildPlacement } from '../build-placement.ts';
import {
  resolveWindowsAppPlan,
  resolveWindowsConfiguration,
  windowsConfigurationLabel,
} from '../integrations/windows-project.ts';
import {
  resolveProjectSettingsAsync,
  settingShapeErrors,
  settingValueAt,
  SETTING_SHAPE_REMEDY,
} from '../workspace/settings.ts';

const WINDOWS_PHASE1_BUILD_REASON = 'remote Windows build offload is not yet enabled on this CLI';
const WINDOWS_PHASE1_BUILD_REMEDY = 'Run with --remote-build local or --remote-build auto on a Windows host.';

export function refuseWindowsDeviceBackend(value: string | undefined): void {
  if (!value) return;
  const lower = value.toLowerCase();
  if (lower === 'eas' || lower === 'proxy') {
    throw Object.assign(new Error(`stim windows has no ${value} backend. Use local or a remote Windows machine.`), {
      code: 'STIM_BAD_ARG',
      remedy: 'Pass --remote local or a paired Windows machine name.',
    });
  }
}

export function enforcePhase1WindowsBuildPlacement(selected: string): void {
  requireLocalBuild(selected, WINDOWS_PHASE1_BUILD_REASON, WINDOWS_PHASE1_BUILD_REMEDY);
  if (namedBuildMachine(selected)) {
    throw new OffloadRefusal(selected, WINDOWS_PHASE1_BUILD_REASON, WINDOWS_PHASE1_BUILD_REMEDY);
  }
}

export async function planWindows(
  context: StimContext,
  root: string,
  remoteFlag?: string,
  buildMachineFlag?: string,
  configurationFlag?: string,
): Promise<WindowsBuildPlanPayload> {
  refuseWindowsDeviceBackend(remoteFlag);
  const configuration = resolveWindowsConfiguration(configurationFlag);
  root = realpathSync(root);
  const { settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: context.signal,
  });
  const [shape] = settingShapeErrors(settings);
  if (shape) throw new Error(`${shape} ${SETTING_SHAPE_REMEDY}`);
  const selected = resolveBuildPlacement(buildMachineFlag);
  if (selected.failure) throw Object.assign(new Error(selected.failure.message), selected.failure);
  enforcePhase1WindowsBuildPlacement(selected.selected);
  const configuredRemote = settingValueAt(settings, 'windows.remote');
  const remote = remoteFlag ?? (typeof configuredRemote === 'string' ? configuredRemote : null);
  refuseWindowsDeviceBackend(remote ?? undefined);
  const plan = resolveWindowsAppPlan(root, settings, configuration);
  return {
    platform: 'windows',
    product: plan.product,
    configuration: windowsConfigurationLabel(configuration),
    buildMachine: selected.selected,
    buildCommand: plan.buildCommand,
    executable: plan.executable,
    arguments: plan.arguments,
    remote,
  };
}
