import { iosToolchainAsync, type BuildTarget } from '../engine/toolchain.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import { exactLocalToolProblems, exactOffloadPlan, type ExactOffload, type ExactPins } from './exact-offload.ts';
import { exactIosPlugin } from './exact-plugin.ts';
import type { IosCompileResult, IosProject } from './ios-project.ts';
import {
  pluginIosDoctor,
  pluginIosProject,
  runPluginIosBuild,
  type IosPluginOffload,
  type IosPluginSource,
} from './plugin-ios.ts';
import type { ProjectDoctor } from './project-doctor.ts';

const EXACT: IosPluginSource = { id: 'exact', name: 'Exact', ios: exactIosPlugin };

async function exactOffloadTarget(root: string, { exact2, bun, rust, checkout, url }: ExactPins): Promise<BuildTarget> {
  return {
    platform: 'ios',
    local: await iosToolchainAsync(root, null),
    runtime: null,
    cocoapodsPinned: false,
    exact: { exact2, bun, rust, checkout, url },
  };
}

const EXACT_OFFLOAD: IosPluginOffload<ExactOffload> = {
  plan: exactOffloadPlan,
  target: exactOffloadTarget,
  request: (planned) => ({ exact: planned }),
};

/** Runs `./exact.mjs ios --no-install` in `root` and reads the app it built; the caller decides `EXACT_SIM`. */
export function runExactIosBuild({
  release,
  env,
  ...rest
}: {
  root: string;
  release: boolean;
  env: NodeJS.ProcessEnv;
  logWriter: NdjsonWriter;
  onHeartbeat: (line: string) => void;
  estimateMs: number | null;
}): Promise<IosCompileResult> {
  return runPluginIosBuild(EXACT, {
    ...rest,
    configuration: release ? 'Release' : 'Debug',
    simulator: env.EXACT_SIM ?? null,
    env,
  });
}

export function exactIosProject(root: string): IosProject {
  return pluginIosProject(root, EXACT, EXACT_OFFLOAD);
}

export function exactDoctor(): ProjectDoctor {
  return pluginIosDoctor(EXACT, EXACT_OFFLOAD, ({ root, options }) =>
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
