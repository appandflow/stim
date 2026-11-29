import { exactLocalToolProblems } from './exact-offload.ts';
import { EXACT_PLUGIN } from './ios-plugins.ts';
import type { IosProject } from './ios-project.ts';
import { pluginIosDoctor, pluginIosProject } from './plugin-ios.ts';
import type { ProjectDoctor } from './project-doctor.ts';

export function exactIosProject(root: string): Promise<IosProject> {
  return pluginIosProject(root, EXACT_PLUGIN);
}

export function exactDoctor(): ProjectDoctor {
  return pluginIosDoctor(EXACT_PLUGIN, ({ root, options }) =>
    ((options.host ?? process.platform) === 'darwin'
      ? exactLocalToolProblems(root, options.operation?.env ?? options.remoteEnv ?? {})
      : []
    ).map(({ reason, commands }) => ({
      code: 'exact-tools',
      level: 'cost' as const,
      title: "This Mac lacks part of Exact's toolchain",
      detail: `${reason}. ./exact.mjs ios needs it to build this app.`,
      fix: commands.join(' && '),
    })),
  );
}
