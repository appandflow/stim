import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMacosRecord } from '@stim-cli/core/state';
import macosCommand, { runMacos } from '../commands/macos.ts';
import { runCli } from '../cli/define-op.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { macosDir, macosLogFile } from '../macos/state.ts';
import { stopMacosApp } from '../macos/stop.ts';
import { readNdjsonGenerations } from '../ndjson.ts';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { spawnEntry } from '../spawn-entry.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { testContext } from './_context.ts';

const supervisorBuild = new URL('../../dist/macos-run.mjs', import.meta.url).pathname;

const EXPORT = `import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [root, app] = process.argv.slice(2);
console.log('fixture export of ' + root);
const macos = join(app, 'Contents', 'MacOS');
mkdirSync(macos, { recursive: true });
writeFileSync(join(app, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture Game</string><key>CFBundleIdentifier</key><string>dev.stim.fixturegame</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>\\n');
writeFileSync(join(macos, 'Fixture Game'), '#!/bin/sh\\necho "FIXTURE ready"\\ntrap "exit 0" TERM\\nwhile :; do sleep 1; done\\n');
chmodSync(join(macos, 'Fixture Game'), 0o755);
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
    const notes: string[] = [];
    const record = await runMacos(
      testContext({ projectRoot: root, cwd: root }),
      root,
      (line) => notes.push(line),
      'auto',
      'local',
    );
    const app = record.app;
    if (!app) throw new Error('The plugin app has no recorded process.');
    try {
      const bundleId = `dev.stim.fixturegame.stim.${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;
      expect(record).toMatchObject({ product: 'Fixture Game', bundleId, build: { state: 'ok' } });
      expect(record.host).toBeUndefined();
      expect(notes).toContainEqual(expect.stringContaining('builds this Fixture Game project with its own command'));
      expect(record.bundle).toBe(join(realpathSync(macosDir(root)), 'fixture-game.app'));
      expect(record.executable).toBe(join(record.bundle, 'Contents', 'MacOS', 'Fixture Game'));
      expect(readFileSync(join(record.bundle, 'Contents', 'Info.plist'), 'utf8')).toContain(bundleId);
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
  'a plugin app refuses a launch on a named Mac or remote-only, and a remote-only build, before running the export',
  async () => {
    const context = testContext({ projectRoot: root, cwd: root });
    await expect(runMacos(context, root, () => {}, 'mini', 'local')).rejects.toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('--remote mini cannot place this app'),
    });
    await expect(runMacos(context, root, () => {}, 'remote-only', 'local')).rejects.toMatchObject({
      code: 'STIM_BAD_ARG',
    });
    await expect(runMacos(context, root, () => {}, undefined, 'remote-only')).rejects.toMatchObject({
      message: expect.stringContaining('remote-only never builds here'),
    });
    expect(existsSync(join(workspaceDir(root), 'plugin-build'))).toBe(false);
  },
);

test('stim macos in a folder of a shipped plugin that is off prints the command that turns it on', async () => {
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
      message: expect.stringContaining('the plugin @stim-cli/plugin-godot shipped with Stim serves'),
      remedy: expect.stringContaining('stim settings set plugins'),
    });
  } finally {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  }
});
