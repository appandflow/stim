import type { StimContext } from '@stim-cli/core';
import type { NdjsonWriter } from '../ndjson.ts';
import type { chooseBuildMachine, offloadBuild } from '../offload/client.ts';
import type { SettingsObject } from '../workspace/settings.ts';
import type { MacosArtifactCache } from '../macos/artifact-cache.ts';

export interface MacosArtifactRecipe {
  outputPath?: string;
  /** The bundle's executable name. A recipe whose build decides it sets it in `compile`; read it again after the build. */
  product: string;
  arguments: string[];
  /** The bundle id before Stim re-identifies the app. A recipe whose build decides it sets it in `compile`. */
  bundleId: string;
  cache?: MacosArtifactCache;
  compile(context: {
    scratch: string;
    writer: NdjsonWriter;
    note: (line: string) => void;
  }): Promise<{ bin: string; prefixMapped?: boolean }>;
  stage(bin: string, bundle: string, bundleId: string, displayName?: string): Promise<void>;
  validateFetched(bundle: string, bundleId: string, displayName?: string): Promise<void>;
  /** How a build goes to a build machine, or why every build of this project runs here. */
  offload:
    | {
        target(
          runsOnWorker?: boolean,
        ):
          | Parameters<typeof chooseBuildMachine>[0]['target']
          | Promise<Parameters<typeof chooseBuildMachine>[0]['target']>;
        request(bundleId: string): Extract<Parameters<typeof offloadBuild>[0]['request'], { platform: 'macos' }>;
      }
    | { unsupported: string };
}

/** The workspace's bundle id and app name for the app `recipe` built, read once its build has set them. */
export type MacosAppIdentity = (recipe: MacosArtifactRecipe) => { bundleId: string; displayName?: string };

export interface MacosProject {
  prepare(context: StimContext, settings: SettingsObject): Promise<MacosArtifactRecipe>;
}
