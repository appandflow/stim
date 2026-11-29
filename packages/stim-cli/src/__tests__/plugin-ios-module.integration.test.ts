import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectRegistry } from '../integrations/projects.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-ios-')));
  process.env.STIM_HOME = join(dir, 'home');
  mkdirSync(process.env.STIM_HOME);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.skipIf(process.platform === 'win32')(
  'a refused load ends the program its factory started through host.exec, so no child outlives it',
  async () => {
    const pidFile = join(dir, 'child.pid');
    const plugin = join(dir, 'plugin');
    mkdirSync(plugin);
    writeFileSync(
      join(plugin, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        stimPlugin: {
          kinds: { project: 2 },
          project: {
            id: 'fixture',
            name: 'Fixture',
            markers: ['fixture.marker'],
            module: 'plugin.mjs',
            targets: { ios: {} },
          },
        },
      }),
    );
    writeFileSync(
      join(plugin, 'plugin.mjs'),
      `import { existsSync } from 'node:fs';
export async function createProjectPlugin(host) {
  host.exec('/bin/sh', ['-c', 'echo $$ > ${pidFile}; exec sleep 300'], { timeoutMs: 600000 }).catch(() => {});
  while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((resolve) => setTimeout(resolve, 20));
  throw new Error('gave up');
}
`,
    );
    writeFileSync(join(process.env.STIM_HOME ?? '', 'config.json'), JSON.stringify({ plugins: [plugin] }));
    const own = join(dir, 'project');
    mkdirSync(own);
    writeFileSync(join(own, 'fixture.marker'), '');
    const selected = projectRegistry.selectIos(own);
    if (!('load' in selected)) throw new Error(selected.problem.message);
    await expect(selected.load({})).rejects.toThrow(/createProjectPlugin\(\) failed: gave up/);
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    const deadline = Date.now() + 10_000;
    while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive(pid)).toBe(false);
  },
);
