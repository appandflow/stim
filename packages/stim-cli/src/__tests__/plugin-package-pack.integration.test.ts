import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../../../', import.meta.url));
const pluginFolders = readdirSync(packages).filter((folder) => folder.startsWith('plugin-'));

test.each(pluginFolders)(
  'packages/%s packs exactly its package.json and the files it lists',
  (folder) => {
    const dir = join(packages, folder);
    const { files }: { files: string[] } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const packed: { files: Array<{ path: string }> } = JSON.parse(
      execFileSync('pnpm', ['pack', '--dry-run', '--json'], { cwd: dir, encoding: 'utf8' }),
    );
    expect(packed.files.map((file) => file.path).toSorted()).toEqual(['package.json', ...files].toSorted());
  },
  60_000,
);
