import type { StimContext } from '@stim-cli/core';
import { realpathSync } from 'node:fs';
import { placementWord, type WindowsBuildPlanPayload } from '@stim-cli/core/state';
import { resolveBuildPlacement } from '../build-placement.ts';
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

export function refuseWindowsDeviceBackend(value: string | undefined): void {
  if (!value) return;
  const lower = value.trim().toLowerCase();
  if (lower === 'eas' || lower === 'proxy' || lower === 'devicerouter') {
    throw Object.assign(new Error(`stim windows has no ${value} backend. Use local or a remote Windows machine.`), {
      code: 'STIM_BAD_ARG',
      remedy: 'Pass --remote local or a paired Windows machine name.',
    });
  }
}

export function windowsRemote(requested: unknown, buildFlag: string | undefined, selected: string): string | undefined {
  if (typeof requested === 'string') {
    refuseWindowsDeviceBackend(requested);
    return placementWord(requested) ?? requested.trim();
  }
  return process.platform !== 'win32' && buildFlag && selected !== 'local' ? 'auto' : undefined;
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
  const configuredRemote = settingValueAt(settings, 'windows.remote');
  const remote = windowsRemote(remoteFlag ?? configuredRemote, buildMachineFlag, selected.selected) ?? null;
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
