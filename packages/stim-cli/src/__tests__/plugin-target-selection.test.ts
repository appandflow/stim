import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectRegistry } from '../integrations/projects.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';

const refusal = (text: string) => expect.stringContaining(text);

test.each([
  [
    'an iOS-only plugin',
    'ios',
    {
      android: refusal('The plugin fixture-ios builds the Fixture iOS project'),
      ios: 'fixture-ios',
      platforms: ['ios'],
      imported: true,
    },
  ],
  [
    'a recognition-only plugin',
    'recognition',
    {
      android: refusal('The plugin fixture-recognition recognises'),
      ios: refusal('The plugin fixture-recognition recognises'),
      platforms: [],
      imported: false,
    },
  ],
  [
    'the Godot plugin',
    'godot',
    {
      android: 'plugin-project',
      ios: refusal('The plugin @stim-cli/plugin-godot builds the Godot project'),
      platforms: ['android', 'macos'],
      imported: false,
    },
  ],
] as const)('the first plugin whose markers match, %s, serves every platform', async (_, first, expected) => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-target-selection-')));
  const previousHome = process.env.STIM_HOME;
  process.env.STIM_HOME = fixture;
  try {
    const root = join(fixture, 'game');
    const sentinel = join(fixture, 'imported');
    mkdirSync(root);
    writeFileSync(join(root, 'project.godot'), '');
    const manifest = (id: string, name: string, kind: number, declared: object) => {
      const dir = join(fixture, id);
      mkdirSync(dir);
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: id,
          version: '1.0.0',
          stimPlugin: { kinds: { project: kind }, project: { id, name, markers: ['project.godot'], ...declared } },
        }),
      );
      writeFileSync(
        join(dir, 'plugin.mjs'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'imported');\n`,
      );
      return dir;
    };
    const iosPlugin = manifest('fixture-ios', 'Fixture iOS', 2, { targets: { ios: {} }, module: 'plugin.mjs' });
    const recognition = manifest('fixture-recognition', 'Recognition Only', 1, {});
    installKnownPlugin('godot', fixture);
    const entries = { ios: iosPlugin, recognition, godot: 'godot' };
    const plugins = [entries[first], ...Object.values(entries).filter((entry) => entry !== entries[first])];
    writeFileSync(join(fixture, 'config.json'), JSON.stringify({ plugins }));

    const resolved = { context: { projectPath: root, gitCommonDir: null, repoRoot: null }, settings: {} };
    const android = projectRegistry.selectAndroid(root);
    const ios = projectRegistry.selectIos(root);
    const platforms = projectRegistry.detectProject(root, resolved).platforms;
    for (const doctor of await projectRegistry.selectDoctor(root).load())
      await doctor.inspect({
        root,
        options: {},
        settings: {},
        optimizations: null,
        platforms: [],
        repoRoot: null,
      });
    expect({
      android: 'load' in android ? android.id : android.problem.message,
      ios: 'load' in ios ? ios.iosModulePackage : ios.problem.message,
      platforms,
      imported: existsSync(sentinel),
    }).toEqual(expected);
  } finally {
    if (previousHome === undefined) delete process.env.STIM_HOME;
    else process.env.STIM_HOME = previousHome;
    rmSync(fixture, { recursive: true, force: true });
  }
});
