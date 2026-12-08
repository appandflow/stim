import type { ProjectPluginOutput } from '../project-plugin.ts';

/** A plugin from this repository, `packages/plugin-<name>`, as Stim knows it before `stim plugin add` installs it. */
export interface KnownPlugin {
  /** The npm package `stim plugin add` installs. */
  package: string;
  /** The short name a `plugins` entry may give it: the package name without `@stim-cli/plugin-`. */
  name: string;
  /** The project type it provides, `stimPlugin.project.id`, which a `plugins` entry naming it holds installed or not. */
  id: string;
  /** The project type as messages print it, `stimPlugin.project.name`. */
  title: string;
  /** The files that together mark a project root of its type, `stimPlugin.project.markers`. */
  markers: readonly string[];
  /** The packages one of which the root's package.json must declare, `stimPlugin.project.packageDependencies`. */
  packageDependencies?: readonly string[];
  /** The root folders its manifest declares as the project's, `stimPlugin.project.ownedDirs`, such as `ios`. */
  ownedDirs?: readonly string[];
  /** The build-output folders its manifest declares, `stimPlugin.project.outputs`, which Stim keeps whole without it. */
  keepWhole: readonly ProjectPluginOutput[];
}

// @ref LLP 0023#plugins-installed-from-npm -- what Stim knows of its own plugins while they are not installed
export const KNOWN_PLUGINS: readonly KnownPlugin[] = [
  {
    package: '@stim-cli/plugin-exact',
    name: 'exact',
    id: 'exact',
    title: 'Exact',
    markers: ['exact.mjs', 'app.json'],
    keepWhole: [
      {
        dir: 'target',
        beside: ['exact.mjs'],
        deletedWhole: true,
        notCopied:
          "Exact refuses a Cargo target/ built in another checkout, so this worktree's first build compiles its own",
        ownedEntries: [
          '.exact-sweep.json',
          '.exact-sweep.json.lock',
          'web-receipts',
          'native-receipts',
          'receipts',
          'traces',
        ],
        keptFiles: ['.exact-sweep.json.lock'],
        unenteredDirs: ['.apple-cargo-locks'],
        notProfiles: ['.exact-swept'],
        useRecord: '.exact-sweep.json',
      },
    ],
  },
  {
    package: '@stim-cli/plugin-godot',
    name: 'godot',
    id: 'godot',
    title: 'Godot',
    markers: ['project.godot'],
    keepWhole: [{ dir: '.godot', beside: ['project.godot'], deletedWhole: true }],
  },
  {
    package: '@stim-cli/plugin-nitro-ui',
    name: 'nitro-ui',
    id: 'nitro-ui',
    title: 'NitroUI',
    markers: ['app.json'],
    packageDependencies: ['nitro-ui-core'],
    ownedDirs: ['ios', 'android'],
    keepWhole: [
      {
        dir: '.nitro',
        beside: ['app.json', 'package.json'],
        notCopied:
          "NitroUI's .nitro holds absolute paths of the checkout that wrote it; nitro-ui prepare writes this worktree's own",
      },
    ],
  },
];

/** The package of the known plugin whose short name is `name`, or null when Stim knows none by it. */
export function knownPluginPackage(name: string): string | null {
  return KNOWN_PLUGINS.find((known) => known.name === name)?.package ?? null;
}
