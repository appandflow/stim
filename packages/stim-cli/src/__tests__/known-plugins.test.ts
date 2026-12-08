import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginShortName } from '@stim-cli/core/state';
import { KNOWN_PLUGINS } from '../integrations/known-plugins.ts';

test('the table holds every published packages/plugin-* package, and only those, with what its manifest declares', () => {
  const packages = fileURLToPath(new URL('../../../', import.meta.url));
  const declared = readdirSync(packages)
    .filter((folder) => folder.startsWith('plugin-'))
    .map((folder) => JSON.parse(readFileSync(join(packages, folder, 'package.json'), 'utf8')))
    .filter((manifest) => manifest.private !== true)
    .map((manifest) => {
      const { project } = manifest.stimPlugin;
      return {
        package: manifest.name,
        name: pluginShortName(manifest.name),
        id: project.id,
        title: project.name,
        markers: project.markers,
        packageDependencies: project.packageDependencies,
        ownedDirs: project.ownedDirs,
        keepWhole: project.outputs ?? [],
      };
    });

  expect(declared.length).toBeGreaterThan(0);
  const byPackage = (a: { package: string }, b: { package: string }) => a.package.localeCompare(b.package);
  expect(KNOWN_PLUGINS.toSorted(byPackage)).toEqual(declared.toSorted(byPackage));
});
