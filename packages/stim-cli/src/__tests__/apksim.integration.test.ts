import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apkSimDirectory, apkSimSocket, apkSimState } from '../apksim/state.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { teardownApkSim } from '../devices/teardown.ts';
import { captureProcessIdentity } from '../process-identity.ts';
import { upsertProject } from '../workspace/config.ts';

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
    upsertProject(home, { apksim: record });
    const closed = once(child, 'exit');
    process.kill(-pid, 'SIGKILL');
    await closed;
    expect(existsSync(socket)).toBe(true);
    expect(apkSimState(record)).toBe('stopped');
    expect(await teardownApkSim(home, false)).toBe(false);
    expect(existsSync(socket)).toBe(false);
    expect(existsSync(directory)).toBe(true);
  },
);
