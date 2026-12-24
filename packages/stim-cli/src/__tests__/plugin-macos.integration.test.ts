import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMacosRecord } from '@stim-cli/core/state';
import macosCommand, { runMacos } from '../commands/macos.ts';
import { runCli } from '../cli/define-op.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { pluginMacosProject } from '../integrations/plugin-macos.ts';
import { macosDir, macosLogFile } from '../macos/state.ts';
import { stopMacosApp } from '../macos/stop.ts';
import { createNdjsonWriter, readNdjsonGenerations } from '../ndjson.ts';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { spawnEntry } from '../spawn-entry.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { testContext } from './_context.ts';

const supervisorBuild = new URL('../../dist/macos-run.mjs', import.meta.url).pathname;

const EXPORT = `import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [root, app] = process.argv.slice(2);
const modeFile = new URL('mode', import.meta.url);
const mode = existsSync(modeFile) ? readFileSync(modeFile, 'utf8') : '';
const victim = join(root, '..', 'victim.app');
console.log('fixture export of ' + root);
if (mode === 'slow') {
  appendFileSync(join(root, '..', 'exports.log'), 'start\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  appendFileSync(join(root, '..', 'exports.log'), 'end\\n');
}
const executable = mode === 'traversal' ? '../../x' : 'Fixture Game';
const keys = (mode === 'missing' ? '' : '<key>CFBundleExecutable</key><string>' + executable + '</string>') + '<key>CFBundleIdentifier</key><string>dev.stim.fixturegame</string><key>CFBundlePackageType</key><string>APPL</string><key>BuildDate</key><date>2026-12-01T00:00:00Z</date><key>Blob</key><data>AAEC</data>';
if (mode === 'symlinked-output') symlinkSync(victim, app);
else if (mode === 'symlinked-contents') {
  mkdirSync(app);
  symlinkSync(join(victim, 'Contents'), join(app, 'Contents'));
} else {
  const macos = join(app, 'Contents', 'MacOS');
  mkdirSync(macos, { recursive: true });
  writeFileSync(join(app, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\\n<plist version="1.0"><dict>' + keys + '</dict></plist>\\n');
  const file = join(macos, executable);
  const outside = join(root, '..', 'outside');
  if (mode === 'symlinked-resources') {
    mkdirSync(outside);
    symlinkSync(outside, join(app, 'Contents', 'Resources'));
  }
  if (mode === 'symlinked-signature') {
    mkdirSync(outside);
    writeFileSync(join(outside, 'sentinel'), 'kept');
    symlinkSync(outside, join(app, 'Contents', '_CodeSignature'));
  }
  if (mode === 'dangling') symlinkSync(join(outside, 'missing'), join(app, 'Contents', 'Resources'));
  if (mode === '') {
    mkdirSync(join(app, 'Contents', 'Resources', 'v1'), { recursive: true });
    writeFileSync(join(app, 'Contents', 'Resources', 'v1', 'data'), 'data');
    symlinkSync('v1', join(app, 'Contents', 'Resources', 'Current'));
    symlinkSync('.', join(app, 'Contents', 'Resources', 'loop'));
  }
  if (mode === 'resource-exists') {
    mkdirSync(join(app, 'Contents', 'Resources'));
    writeFileSync(join(app, 'Contents', 'Resources', 'stim.cfg'), 'shipped');
  }
  if (mode === 'sandboxed') copyFileSync('/usr/bin/true', file);
  else writeFileSync(file, '#!/bin/sh\\necho "FIXTURE ready"\\ntrap "exit 0" TERM\\nwhile :; do sleep 1; done\\n');
  chmodSync(file, 0o755);
  if (mode === 'sandboxed') {
    const entitlements = join(app, '..', 'entitlements.plist');
    writeFileSync(entitlements, '<?xml version="1.0" encoding="UTF-8"?>\\n<plist version="1.0"><dict><key>com.apple.security.app-sandbox</key><true/></dict></plist>\\n');
    execFileSync('codesign', ['--force', '--sign', '-', '--entitlements', entitlements, app]);
  }
}
writeFileSync(join(app, '..', 'game.command'), '');
`;

let dir: string;
let root: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-macos-')));
  root = join(dir, 'game');
  const plugin = join(dir, 'plugin');
  mkdirSync(root);
  mkdirSync(plugin);
  writeFileSync(join(root, 'game.project'), '');
  writeFileSync(join(plugin, 'export.mjs'), EXPORT);
  writeFileSync(
    join(plugin, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-fixture-game',
      stimPlugin: {
        kinds: { project: 2 },
        project: {
          id: 'fixture-game',
          name: 'Fixture Game',
          markers: ['game.project'],
          targets: {
            macos: {
              build: { debug: [process.execPath, join(plugin, 'export.mjs'), '{root}', '{output}'], output: 'app' },
              resources: { 'stim.cfg': 'bundle={bundleId}\n' },
            },
          },
        },
      },
    }),
  );
  process.env.STIM_HOME = join(dir, 'home');
  mkdirSync(process.env.STIM_HOME);
  writeFileSync(join(process.env.STIM_HOME, 'config.json'), JSON.stringify({ plugins: [plugin] }));
});

afterEach(() => {
  resetExecutor();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

test.skipIf(process.platform !== 'darwin')(
  'stim macos runs a plugin export, then re-identifies, re-signs, launches here under --remote auto, logs and stops the app it wrote',
  async () => {
    const real = getExecutor();
    setExecutor({
      ...real,
      // A shell-script app never registers with LaunchServices, which lists only apps that check in with it.
      runFileAsync: (file, args, options) =>
        file === 'lsappinfo' ? Promise.resolve('ASN:0x0-0x1:') : real.runFileAsync(file, args, options),
      spawn: (file, args, options) =>
        real.spawn(file, args[0] === spawnEntry('macos-run') ? [supervisorBuild, ...args.slice(1)] : args, options),
    });
    const record = await runMacos(testContext({ projectRoot: root, cwd: root }), root, () => {}, 'auto', 'local');
    const app = record.app;
    if (!app) throw new Error('The plugin app has no recorded process.');
    try {
      const bundleId = `dev.stim.fixturegame.stim.${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;
      expect(record).toMatchObject({ product: 'Fixture Game', bundleId, build: { state: 'ok' } });
      expect(record.host).toBeUndefined();
      expect(record.bundle).toBe(join(realpathSync(macosDir(root)), 'fixture-game.app'));
      expect(record.executable).toBe(join(record.bundle, 'Contents', 'MacOS', 'Fixture Game'));
      expect(readFileSync(join(record.bundle, 'Contents', 'Info.plist'), 'utf8')).toContain(bundleId);
      expect(readFileSync(join(record.bundle, 'Contents', 'Resources', 'stim.cfg'), 'utf8')).toBe(
        `bundle=${bundleId}\n`,
      );
      await real.runFileAsync('codesign', ['--verify', '--strict', record.bundle], { timeoutMs: 30_000 });
      expect(inspectProcessIdentity(app)).toBe('same');

      await vi.waitFor(
        () =>
          expect(readNdjsonGenerations(macosLogFile(root))).toContainEqual(
            expect.objectContaining({ src: 'client', msg: 'FIXTURE ready' }),
          ),
        { timeout: 10_000 },
      );
      expect(readNdjsonGenerations(macosLogFile(root))).toContainEqual(
        expect.objectContaining({ src: 'build', msg: `fixture export of ${root}` }),
      );
    } finally {
      await stopMacosApp(root);
    }
    expect(await waitForProcessExit(app, 5_000)).toBe(true);
    expect(readMacosRecord(root)?.app).toBeUndefined();
  },
  60_000,
);

test.skipIf(process.platform !== 'darwin')(
  'a plugin app refuses a remote-only build before running the export',
  async () => {
    const context = testContext({ projectRoot: root, cwd: root });
    await expect(runMacos(context, root, () => {}, undefined, 'remote-only')).rejects.toMatchObject({
      message: expect.stringContaining('remote-only never builds here'),
    });
    expect(existsSync(join(workspaceDir(root), 'plugin-build'))).toBe(false);
  },
);

describe.skipIf(process.platform !== 'darwin')('a plugin export that is not a well-formed app bundle', () => {
  const victim = () => join(dir, 'victim.app');
  const snapshot = () => ({
    plist: readFileSync(join(victim(), 'Contents', 'Info.plist')),
    executable: readFileSync(join(victim(), 'Contents', 'MacOS', 'Fixture Game')),
    signed: existsSync(join(victim(), 'Contents', '_CodeSignature')),
  });

  test.each([
    [
      'names a CFBundleExecutable that leaves Contents/MacOS',
      'traversal',
      /CFBundleExecutable that is a file in Contents\/MacOS/,
    ],
    [
      'names no CFBundleExecutable',
      'missing',
      /CFBundleExecutable that is a file in Contents\/MacOS: .*CFBundleExecutable/,
    ],
    ['is a symbolic link to another app', 'symlinked-output', /wrote a symbolic link at /],
    [
      'links its Contents to another app',
      'symlinked-contents',
      /holds Contents, a symbolic link that resolves outside/,
    ],
    ['already holds a resource the plugin writes', 'resource-exists', /already holds Contents\/Resources\/stim\.cfg/],
    [
      'links its Contents/Resources to a folder outside it',
      'symlinked-resources',
      /holds Contents\/Resources, a symbolic link/,
    ],
    [
      'links its _CodeSignature to a folder outside it',
      'symlinked-signature',
      /holds Contents\/_CodeSignature, a symbolic link/,
    ],
    [
      'holds a symbolic link to nothing',
      'dangling',
      /holds Contents\/Resources, a symbolic link that resolves outside the bundle or nowhere/,
    ],
  ])(
    'refuses an export that %s, and leaves every file outside the workspace state as it was',
    async (_, mode, message) => {
      execFileSync(process.execPath, [join(dir, 'plugin', 'export.mjs'), root, victim()]);
      const before = snapshot();
      writeFileSync(join(dir, 'plugin', 'mode'), mode);
      await expect(
        runMacos(testContext({ projectRoot: root, cwd: root }), root, () => {}, undefined, 'local'),
      ).rejects.toMatchObject({ code: 'STIM_BUILD_FAILED', message: expect.stringMatching(message) });
      expect(snapshot()).toEqual(before);
      expect(before.signed).toBe(false);
      const outside = join(dir, 'outside');
      expect(existsSync(outside) ? readdirSync(outside) : []).toEqual(
        mode === 'symlinked-signature' ? ['sentinel'] : [],
      );
    },
  );
});

test.skipIf(process.platform !== 'darwin')(
  'staging a plugin app signed with the App Sandbox entitlement keeps it, and refuses when re-signing loses it',
  async () => {
    writeFileSync(join(dir, 'plugin', 'mode'), 'sandboxed');
    const context = testContext({ projectRoot: root, cwd: root });
    const plugin = {
      id: 'fixture-game',
      name: 'Fixture Game',
      package: 'stim-plugin-fixture-game',
      dir: join(dir, 'plugin'),
    };
    const target = {
      build: {
        debug: [process.execPath, join(dir, 'plugin', 'export.mjs'), '{root}', '{output}'] as const,
        output: 'app' as const,
      },
    };
    const writer = createNdjsonWriter(join(dir, 'build.ndjson'));
    const stage = async (bundle: string) => {
      const recipe = await pluginMacosProject(root, plugin, target).prepare(context, {});
      const { bin } = await recipe.compile({ scratch: join(dir, 'scratch'), writer, note: () => {} });
      await recipe.stage(bin, bundle, 'dev.stim.fixturegame.stim.test', 'Fixture Game (test)');
    };
    const entitlements = (bundle: string) =>
      execFileSync('codesign', ['-d', '--entitlements', '-', '--xml', bundle], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });

    const kept = join(dir, 'kept.app');
    await stage(kept);
    expect(entitlements(kept)).toContain('<key>com.apple.security.app-sandbox</key><true/>');
    await getExecutor().runFileAsync('codesign', ['--verify', '--strict', kept], { timeoutMs: 30_000 });

    const real = getExecutor();
    let reads = 0;
    setExecutor({
      ...real,
      runFileAsync: (file, args, options) =>
        file === 'codesign' && args[0] === '-d' && ++reads === 2
          ? Promise.resolve('')
          : real.runFileAsync(file, args, options),
    });
    await expect(stage(join(dir, 'lost.app'))).rejects.toMatchObject({
      code: 'STIM_BUILD_FAILED',
      message: expect.stringContaining('did not keep them'),
    });
  },
  60_000,
);

test.skipIf(process.platform !== 'darwin')(
  'two plugin macOS exports on one Mac run one after the other',
  async () => {
    writeFileSync(join(dir, 'plugin', 'mode'), 'slow');
    const other = join(dir, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'game.project'), '');
    const plugin = {
      id: 'fixture-game',
      name: 'Fixture Game',
      package: 'stim-plugin-fixture-game',
      dir: join(dir, 'plugin'),
    };
    const target = {
      build: {
        debug: [process.execPath, join(dir, 'plugin', 'export.mjs'), '{root}', '{output}'] as const,
        output: 'app' as const,
      },
    };
    const notes: string[] = [];
    const exportIn = async (folder: string) => {
      const context = testContext({ projectRoot: folder, cwd: folder });
      const recipe = await pluginMacosProject(folder, plugin, target).prepare(context, {});
      await recipe.compile({
        scratch: join(folder, 'scratch'),
        writer: createNdjsonWriter(join(folder, 'build.ndjson')),
        note: (line) => notes.push(line),
      });
    };

    await Promise.all([exportIn(root), exportIn(other)]);
    expect(readFileSync(join(dir, 'exports.log'), 'utf8')).toBe('start\nend\nstart\nend\n');
    expect(notes.filter((line) => line.includes('waiting for another plugin macOS export'))).toHaveLength(1);
  },
  60_000,
);

test('stim macos in a folder of a known plugin that is not installed prints the command that installs it', async () => {
  writeFileSync(join(root, 'project.godot'), '');
  writeFileSync(join(dir, 'home', 'config.json'), JSON.stringify({}));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const exitCode = process.exitCode;
  try {
    await runCli(macosCommand, ['--plan', '--json'], { version: '0.0.0' });
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
      code: 'STIM_NO_PROJECT',
      message: expect.stringContaining('the plugin @stim-cli/plugin-godot serves'),
      remedy: expect.stringContaining('stim plugin add @stim-cli/plugin-godot'),
    });
  } finally {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  }
});

test('plugin macOS target rejects Release because plugin targets build only Debug in stim macos', async () => {
  const plugin = { id: 'demo', name: 'Demo', package: 'stim-plugin-demo', dir: join(dir, 'plugin') };
  const target = {
    build: {
      debug: [process.execPath, '-e', 'process.exit(0)'] as const,
      release: [process.execPath, '-e', 'process.exit(0)'] as const,
      output: 'app' as const,
    },
  };
  const context = testContext({ projectRoot: root, cwd: root });
  await expect(
    pluginMacosProject(root, plugin, target).prepare(context, {}, { configuration: 'release' }),
  ).rejects.toMatchObject({
    code: 'STIM_BAD_ARG',
    message: expect.stringContaining('builds only Debug in stim macos'),
  });
});

test.skipIf(process.platform !== 'darwin')(
  'a plugin export on another volume is staged by a copy that keeps its links',
  async () => {
    const plugin = { id: 'demo', name: 'Demo', package: 'stim-plugin-demo', dir: join(dir, 'plugin') };
    const build = { debug: [process.execPath, '-e', ''] as const, output: 'app' as const };
    const recipe = await pluginMacosProject(root, plugin, { build }).prepare(
      testContext({ projectRoot: root, cwd: root }),
      {},
    );
    recipe.product = 'Demo';
    const exported = join(dir, 'export', 'Demo.app');
    const resources = join('Contents', 'Resources');
    mkdirSync(join(exported, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(exported, resources, 'v1'), { recursive: true });
    symlinkSync('v1', join(exported, resources, 'current'));
    copyFileSync('/usr/bin/true', join(exported, 'Contents', 'MacOS', 'Demo'));
    writeFileSync(
      join(exported, 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Demo</string><key>CFBundleIdentifier</key><string>dev.demo</string></dict></plist>',
    );
    const rename = vi
      .spyOn(promises, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' }));
    const staged = join(dir, 'staged.app');
    try {
      await recipe.stage(exported, staged, 'dev.demo.stim', 'Demo');
    } finally {
      rename.mockRestore();
    }
    expect(readlinkSync(join(staged, resources, 'current'))).toBe('v1');
    expect(statSync(join(staged, 'Contents', 'MacOS', 'Demo')).mode & 0o111).not.toBe(0);
    expect(existsSync(exported)).toBe(false);
  },
);
