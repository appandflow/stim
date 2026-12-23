import { workspaceInUse } from '../workspace/in-use.ts';
import { focusedSlots } from '../daemon/measure.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { apkSimControl } from '../apksim/control.ts';
import { collectOwnedDeviceActivityAsync } from '../commands/gc/idle.ts';
import { ownedHere } from '../daemon/idle.ts';
import { runReload } from '../commands/reload.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { launchApkSim, runApkSimStartup } from '../apksim/runtime.ts';
import { apkSimDirectory, apkSimSocket, apkSimState } from '../apksim/state.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { teardownApkSim } from '../devices/teardown.ts';
import { captureProcessIdentity } from '../process-identity.ts';
import { ensureConfig, loadConfig, saveConfig, upsertProject } from '../workspace/config.ts';

test.skipIf(process.platform === 'win32')(
  'a killed APKSim group leaves an unused socket and releases its slot',
  async ({ onTestFinished }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'apk-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('STIM_HOME', join(home, 'stim'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    const name = 'stim-012345abcdef';
    const directory = apkSimDirectory(name);
    const socket = apkSimSocket(name);
    mkdirSync(directory, { recursive: true });
    recordCreatedDevice('apksim', directory);
    const child = spawn(
      process.execPath,
      [
        '-e',
        "require('node:net').createServer(s => s.once('data', () => s.end('OK 4\\npong'))).listen(process.argv[1], () => console.log('ready'))",
        socket,
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    await once(child.stdout, 'data');
    const pid = child.pid;
    if (!pid) throw new Error('Socket process did not start.');
    const id = captureProcessIdentity(pid);
    if (!id.ok) throw new Error(id.reason);
    const owner = { pid, processToken: id.token };
    const record = {
      owned: true as const,
      directory,
      name,
      inode: lstatSync(directory).ino,
      appId: 'dev.fixture',
      supervisor: owner,
      engine: owner,
    };
    upsertProject(home, { apksim: { ...record, resumed: true }, metroPort: 8082 });
    const [live] = await collectOwnedDeviceActivityAsync(
      loadConfig(),
      [],
      Date.now(),
      undefined,
      undefined,
      undefined,
      [],
    );
    if (!live) throw new Error('Missing live APKSim');
    expect(ownedHere(live)).toBe(true);
    expect(live.activity.basis).not.toContain('instrumentation');
    const focus = { platform: 'android' as const, enginePid: pid, idleMs: 0 };
    expect(focusedSlots(focus, loadConfig(), [live])).toEqual([{ root: home, key: 'android', id: live.id }]);
    expect(focusedSlots({ ...focus, enginePid: process.pid }, loadConfig(), [live])).toEqual([]);
    expect(workspaceInUse(home)).toContain('its APKSim engine may still be running');
    expect(workspaceInUse(home, { apksim: false })).not.toContain('its APKSim engine may still be running');
    const lsof = vi.spyOn(getExecutor(), 'runFileQuietAsync').mockResolvedValueOnce(String(pid));
    try {
      await expect(apkSimControl(home, record, 'ping')).resolves.toEqual(Buffer.from('pong'));
    } finally {
      lsof.mockRestore();
    }
    const reload = (afterBroadcast = async () => {}) =>
      runReload({
        root: home,
        platform: 'android',
        deps: {
          readLaunches: () => ({
            android: {
              appId: record.appId,
              deviceId: 'apksim:' + name,
              metroPort: 8082,
              release: false,
              launchedAt: new Date().toISOString(),
            },
          }),
          resolveMetro: async () => ({ metro: { pid: 1, leader: 1, cwd: home } }),
          sleep: async () => {},
          reloadMetro: async () => {
            await afterBroadcast();
            return { ok: true, peers: 1, targets: 1 };
          },
          androidProcess: async () => {
            throw new Error('Unexpected adb process probe');
          },
          ensureReverse: async () => {
            throw new Error('Unexpected adb reverse');
          },
        },
      });
    await expect(reload()).resolves.toMatchObject({ ok: true, facts: { reverseRestored: [] } });
    await expect(apkSimControl(join(home, 'foreign'), record, 'ping')).rejects.toThrow('Cannot verify');

    const closed = once(child, 'exit');
    await expect(
      reload(async () => {
        process.kill(-pid, 'SIGKILL');
        await closed;
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'STIM_RELOAD_STOPPED', remedy: expect.stringContaining('stim revive') },
    });
    expect(focusedSlots(focus, loadConfig(), [live])).toEqual([]);
    expect(existsSync(socket)).toBe(true);
    expect(apkSimState(record)).toBe('stopped');
    await expect(reload()).resolves.toMatchObject({ ok: false, error: { code: 'STIM_RELOAD_STOPPED' } });
    expect(await collectOwnedDeviceActivityAsync(loadConfig(), [])).toEqual([]);
    expect(await teardownApkSim(home, false)).toBe(false);
    expect(existsSync(socket)).toBe(false);
    expect(existsSync(directory)).toBe(true);
  },
);

test('a relaunch waits for a supervisor that takes over a second to exit after a failed am command', async ({
  onTestFinished,
}) => {
  const directory = mkdtempSync(join(tmpdir(), 'apk-'));
  const exitFile = join(directory, 'exit.json');
  const exit = { code: 1, signal: null, engineSignal: 11 };
  const child = spawn(
    process.execPath,
    [
      '-e',
      "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], process.argv[2]), 1200); console.log('ready')",
      exitFile,
      JSON.stringify(exit),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  onTestFinished(() => {
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  });
  await once(child.stdout, 'data');
  const pid = child.pid;
  if (!pid) throw new Error('Supervisor process did not start.');
  const id = captureProcessIdentity(pid);
  if (!id.ok) throw new Error(id.reason);
  const events: string[] = [];
  await runApkSimStartup({
    windowed: false,
    start: async () => {
      events.push('start');
      if (events.length === 1) throw new Error('am start failed');
    },
    read: () => ({
      supervisor: { pid, processToken: id.token },
      exit: existsSync(exitFile) ? JSON.parse(readFileSync(exitFile, 'utf8')) : undefined,
    }),
    stop: async () => {
      events.push('stop');
      return false;
    },
    retry: () => {
      events.push('retry');
    },
  });
  expect(events).toEqual(['start', 'stop', 'retry', 'start']);
});

test.skipIf(process.platform === 'win32')(
  'an APKSim launch leaves native libraries unwritable after extraction, for an older instance and after an update',
  async ({ onTestFinished }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'apk-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('STIM_HOME', join(home, 'stim'));
    onTestFinished(() => {
      resetExecutor();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    const real = getExecutor();
    const appId = 'dev.fixture';
    const name = 'stim-012345abcdef';
    const apps = join(apkSimDirectory(name), 'data', 'app');
    const buildApk = async (content: string) => {
      const source = join(home, 'source');
      mkdirSync(join(source, 'lib', 'arm64-v8a'), { recursive: true });
      writeFileSync(join(source, 'lib', 'arm64-v8a', 'libapp.so'), content, { mode: 0o644 });
      const apk = join(home, content + '.apk');
      await real.runFileAsync('/usr/bin/zip', ['-qr', apk, 'lib'], { cwd: source, timeoutMs: 15000 });
      return apk;
    };
    let installs = 0;
    setExecutor({
      ...real,
      runFileAsync: async (file: string, args: string[], options) => {
        if (file !== 'android') return real.runFileAsync(file, args, options);
        if (!args.includes('install')) throw new Error('Stop before the engine starts.');
        rmSync(apps, { recursive: true, force: true });
        const app = join(apps, appId + '-' + ++installs);
        mkdirSync(join(app, 'lib', 'arm64'), { recursive: true });
        copyFileSync(args.at(-1) ?? '', join(app, 'base.apk'));
        return '';
      },
    });
    saveConfig({ ...ensureConfig(), androidEmulatorApp: 'stim-desktop' });
    const launch = async (apk: string | null) => {
      await expect(
        launchApkSim({
          root: home,
          name,
          appId,
          apk,
          port: null,
          operation: {
            home,
            projectRoot: home,
            cwd: home,
            buildCache: null,
            env: process.env,
            runId: 'apksim-libraries',
            signal: new AbortController().signal,
            output: () => {},
          },
          wait: {},
          retry: () => {},
          out: () => {},
        }),
      ).rejects.toThrow('phone profile');
      const [app = ''] = readdirSync(apps);
      const library = join(apps, app, 'lib', 'arm64', 'libapp.so');
      return { library, content: readFileSync(library, 'utf8'), writable: (statSync(library).mode & 0o222) !== 0 };
    };

    const first = await launch(await buildApk('first'));
    expect(first).toMatchObject({ content: 'first', writable: false });
    chmodSync(first.library, 0o644);
    symlinkSync(join(home, 'missing'), join(dirname(first.library), 'libdangling.so'));
    expect(await launch(null)).toEqual(first);
    expect(await launch(await buildApk('second'))).toMatchObject({ content: 'second', writable: false });
    await teardownApkSim(home, true);
    expect(existsSync(apkSimDirectory(name))).toBe(false);
  },
);
