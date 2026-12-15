import type { StimContext } from '@stim-cli/core';
import { realpathSync } from 'node:fs';
import { placementWord, type LinuxBuildPlanPayload } from '@stim-cli/core/state';
import { resolveBuildPlacement } from '../build-placement.ts';
import {
  crossesGitBoundary,
  linuxConfigurationLabel,
  resolveLinuxAppPlan,
  resolveLinuxConfiguration,
} from '../integrations/linux-project.ts';
import { NO_PROJECT_REFUSAL } from '../workspace/project.ts';
import {
  type SettingsObject,
  resolveProjectSettingsAsync,
  settingShapeErrors,
  settingValueAt,
  SETTING_SHAPE_REMEDY,
} from '../workspace/settings.ts';

export function refuseLinuxDeviceBackend(value: string | undefined): void {
  if (!value) return;
  const lower = value.trim().toLowerCase();
  if (lower === 'eas' || lower === 'proxy' || lower === 'devicerouter') {
    throw Object.assign(new Error(`stim linux has no ${value} backend. Use local or a remote Linux machine.`), {
      code: 'STIM_BAD_ARG',
      remedy: 'Pass --remote local or a paired Linux machine name.',
    });
  }
}

export function linuxPlacement(
  settings: SettingsObject,
  remoteFlag?: string,
  buildFlag?: string,
): { buildMachine: string; remote: string | undefined } {
  const configuredBuild = settingValueAt(settings, 'linux.remoteBuild');
  const selected = resolveBuildPlacement(buildFlag, configuredBuild);
  if (selected.failure) throw Object.assign(new Error(selected.failure.message), selected.failure);
  const requested = remoteFlag ?? settingValueAt(settings, 'linux.remote');
  const buildMachine = selected.selected;
  if (typeof requested === 'string') {
    refuseLinuxDeviceBackend(requested);
    return { buildMachine, remote: placementWord(requested) ?? requested.trim() };
  }
  const autoHost = process.platform !== 'linux' && (buildFlag || configuredBuild) && buildMachine !== 'local';
  return { buildMachine, remote: autoHost ? 'auto' : undefined };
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
  const { buildMachine, remote } = linuxPlacement(settings, remoteFlag, buildMachineFlag);
  const plan = resolveLinuxAppPlan(root, settings, configuration, context.env);
  return {
    platform: 'linux',
    product: plan.product,
    configuration: linuxConfigurationLabel(configuration),
    buildMachine,
    buildCommand: plan.buildCommand,
    executable: plan.executable,
    arguments: plan.arguments,
    remote: remote ?? null,
  };
}
