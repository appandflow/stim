import type { StimContext } from '@stim-cli/core';
import { realpathSync } from 'node:fs';
import type { WindowsBuildPlanPayload } from '@stim-cli/core/state';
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

export async function planWindows(
  context: StimContext,
  root: string,
  remoteFlag?: string,
  buildMachineFlag?: string,
  configurationFlag?: string,
): Promise<WindowsBuildPlanPayload> {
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
  const remote = remoteFlag ?? (typeof configuredRemote === 'string' ? configuredRemote : null);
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
