import { workspaceInUse } from '../workspace/in-use.ts';
import { focusedSlots } from '../daemon/measure.ts';
import { getExecutor } from '../exec.ts';
import { apkSimControl } from '../apksim/control.ts';
import { collectOwnedDeviceActivityAsync } from '../commands/gc/idle.ts';
import { ownedHere } from '../daemon/idle.ts';
import { runReload } from '../commands/reload.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runApkSimStartup } from '../apksim/runtime.ts';
import { apkSimDirectory, apkSimSocket, apkSimState } from '../apksim/state.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { teardownApkSim } from '../devices/teardown.ts';
import { captureProcessIdentity } from '../process-identity.ts';
import { loadConfig, upsertProject } from '../workspace/config.ts';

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
