import { apkSimControl } from '../apksim/control.ts';
import { collectOwnedDeviceActivityAsync } from '../commands/gc/idle.ts';
import { ownedHere } from '../daemon/idle.ts';
import { runReload } from '../commands/reload.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      ['-e', "require('node:net').createServer().listen(process.argv[1], () => console.log('ready'))", socket],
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
    const reload = () =>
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
          reloadMetro: async () => ({ ok: true, peers: 1, targets: 1 }),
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
    process.kill(-pid, 'SIGKILL');
    await closed;
    expect(existsSync(socket)).toBe(true);
    expect(apkSimState(record)).toBe('stopped');
    await expect(reload()).resolves.toMatchObject({ ok: false, error: { code: 'STIM_RELOAD_STOPPED' } });
    expect(await collectOwnedDeviceActivityAsync(loadConfig(), [])).toEqual([]);
    expect(await teardownApkSim(home, false)).toBe(false);
    expect(existsSync(socket)).toBe(false);
    expect(existsSync(directory)).toBe(true);
  },
);
