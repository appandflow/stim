import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../../../', import.meta.url));
const pluginFolders = readdirSync(packages).filter((folder) => folder.startsWith('plugin-'));

test.each(pluginFolders)(
  'packages/%s packs exactly its package.json and the files it lists, its built module and every module it built among them',
  (folder) => {
    const dir = join(packages, folder);
    const manifest: { files: string[]; stimPlugin: { project: { module?: string } } } = JSON.parse(
      readFileSync(join(dir, 'package.json'), 'utf8'),
    );
    const packed: { files: Array<{ path: string }> } = JSON.parse(
      execFileSync('pnpm', ['pack', '--dry-run', '--json'], { cwd: dir, encoding: 'utf8' }),
    );
    const paths = packed.files.map((file) => file.path.replaceAll('\\', '/')).toSorted();
    expect(paths).toEqual(['package.json', ...manifest.files].toSorted());
    const { module } = manifest.stimPlugin.project;
    const built = existsSync(join(dir, 'dist')) ? readdirSync(join(dir, 'dist')).map((name) => `dist/${name}`) : [];
    expect(built.every((path) => path.endsWith('.mjs'))).toBe(true);
    expect(paths).toEqual(expect.arrayContaining([...built, ...(module === undefined ? [] : [module])]));
  },
  60_000,
);
