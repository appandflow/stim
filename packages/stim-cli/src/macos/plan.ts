import type { StimContext } from '@stim-cli/core';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { MacosBuildPlanPayload } from '@stim-cli/core/state';
import { resolveBuildPlacement } from '../build-placement.ts';
import { macosConfigurationLabel, resolveMacosConfiguration } from '../integrations/macos-project.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { resolveProjectSettingsAsync, settingShapeErrors, SETTING_SHAPE_REMEDY } from '../workspace/settings.ts';

export async function planMacos(
  context: StimContext,
  root: string,
  buildMachineFlag?: string,
  configurationFlag?: string,
): Promise<MacosBuildPlanPayload> {
  const configuration = resolveMacosConfiguration(configurationFlag);
  if (process.platform !== 'darwin') throw new Error('stim macos requires a Mac with Swift installed.');
  root = realpathSync(root);
  const swiftPackage = existsSync(join(root, 'Package.swift'));
  const plugin = swiftPackage ? null : projectRegistry.selectMacos(root);
  if (plugin && 'problem' in plugin)
    throw Object.assign(new Error(plugin.problem.message), { code: 'STIM_NO_PROJECT', remedy: plugin.problem.remedy });
  const { settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: context.signal,
  });
  const [shape] = settingShapeErrors(settings);
  if (shape) throw new Error(`${shape} ${SETTING_SHAPE_REMEDY}`);
  const selected = resolveBuildPlacement(buildMachineFlag);
  if (selected.failure) throw Object.assign(new Error(selected.failure.message), selected.failure);
  if (plugin) {
    const recipe = await (await plugin.load()).prepare(context, settings, { configuration });
    return {
      platform: 'macos',
      product: recipe.product,
      configuration: macosConfigurationLabel(configuration),
      buildMachine: selected.selected,
      fingerprint: null,
      cacheKey: null,
      cacheHit: false,
      provider: null,
      cacheSkipped: true,
      prebuild: null,
      outcome: null,
      expectedMs: null,
      basis: 0,
    };
  }
  const macos = settings.macos as
    | { product?: string; infoPlist?: string; resources?: unknown; assetCatalog?: unknown }
    | undefined;
  if (!macos?.product || !macos.infoPlist)
    throw Object.assign(
      new Error('Set macos.product and macos.infoPlist explicitly in .stim.json. See stim guide macos.'),
      { code: 'STIM_BAD_ARG' },
    );
  const { swiftpmMacosProject } = await import('../integrations/swiftpm-macos.ts');
  const recipe = await swiftpmMacosProject(root).prepare(context, settings, { configuration });
  let identity: { hash: string; key: string } | null = null;
  let cacheHit = false;
  if (recipe.cache) {
    try {
      identity = await recipe.cache.identity('plan');
      cacheHit = await recipe.cache.has(identity.key);
    } catch (error) {
      if (error instanceof Error && 'reportCleanup' in error) throw error;
      context.signal.throwIfAborted();
    }
  }
  return {
    platform: 'macos',
    product: macos.product,
    configuration: macosConfigurationLabel(configuration),
    buildMachine: selected.selected,
    fingerprint: identity?.hash ?? null,
    cacheKey: identity?.key ?? null,
    cacheHit,
    provider: null,
    cacheSkipped: identity === null,
    prebuild: null,
    outcome: null,
    expectedMs: null,
    basis: 0,
  };
}
