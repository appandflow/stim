import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../../../', import.meta.url));
const pluginFolders = readdirSync(packages).filter((folder) => folder.startsWith('plugin-'));

test.each(pluginFolders)(
  'packages/%s packs exactly its package.json and the files it lists, its module and every module it can import among them',
  (folder) => {
    const dir = join(packages, folder);
    const manifest: { files: string[]; stimPlugin: { project: { module?: string } } } = JSON.parse(
      readFileSync(join(dir, 'package.json'), 'utf8'),
    );
    const packed: { files: Array<{ path: string }> } = JSON.parse(
      execFileSync('pnpm', ['pack', '--dry-run', '--json'], { cwd: dir, encoding: 'utf8' }),
    );
    const paths = packed.files.map((file) => file.path).toSorted();
    expect(paths).toEqual(['package.json', ...manifest.files].toSorted());
    const { module } = manifest.stimPlugin.project;
    const modules = readdirSync(dir).filter((name) => name.endsWith('.mjs'));
    expect(paths).toEqual(expect.arrayContaining([...modules, ...(module === undefined ? [] : [module])]));
  },
  60_000,
);
