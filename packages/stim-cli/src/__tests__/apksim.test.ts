import { runCli } from '../cli/define-op.ts';
import statusOp from '../commands/status.ts';
import { setExecutor, resetExecutor } from '../exec.ts';
import { makeExecutor } from './_factories.ts';
import * as control from '../apksim/control.ts';
import { apkSimViewer } from '../apksim/viewer.ts';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runApkSimStartup } from '../apksim/runtime.ts';
import { apkSimDirectory, apkSimHomeProblem } from '../apksim/state.ts';
import { pruneDeadProjects } from '../commands/gc/records.ts';
import { createGcResults, GC_OUTPUT } from '../commands/gc/results.ts';
import { recordCreatedDevice, readCreatedDevices } from '../devices/created-devices.ts';
import { teardownApkSim } from '../devices/teardown.ts';
import { captureProcessToken } from '../process-identity.ts';
import { getProject, upsertProject } from '../workspace/config.ts';

test('Desktop APKSim fixture matches the selected runtime in status JSON', async ({ onTestFinished }) => {
  const home = mkdtempSync(join(tmpdir(), 'stim-apksim-'));
  vi.stubEnv('STIM_HOME', home);
  setExecutor(makeExecutor());
  onTestFinished(() => {
    resetExecutor();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const processToken = captureProcessToken(process.pid);
  if (!processToken) throw new Error('Cannot identify the test process.');
  const engine = { pid: process.pid, processToken };
  upsertProject(home, {
    settings: { android: { runtime: 'apksim' } },
    apksim: {
      owned: true,
      name: 'stim-012345abcdef',
      directory: '/sandbox',
      inode: 1,
      appId: 'dev.fixture',
      supervisor: engine,
      engine,
    },
  });
  const url = new URL('../../../../apps/desktop/Tests/StimKitTests/Fixtures/apksim-status.json', import.meta.url);
  const fixture = JSON.parse(readFileSync(url, 'utf8'));
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => {
    output.mockRestore();
  });
  await runCli(statusOp, ['--json'], { version: '9.9.9' });
  const payload = JSON.parse(String(output.mock.calls[0]?.[0]));
  expect(payload.environments[0].apksim).toEqual({ ...fixture.environments[0].apksim, enginePid: process.pid });
});

test('stop keeps the APKSim sandbox, GC requires its ledger entry and original directory, and a dead agent daemon blocks neither', async ({
  onTestFinished,
}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-apksim-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const project = join(home, 'deleted');
  const name = 'stim-012345abcdef';
  const directory = apkSimDirectory(name);
  expect(directory.startsWith(home)).toBe(true);
  mkdirSync(directory, { recursive: true });
  upsertProject(project, {
    apksim: { name, directory, appId: 'dev.fixture', owned: true, inode: lstatSync(directory).ino },
  });
  await expect(teardownApkSim(project, true)).rejects.toThrow('ownership');
  recordCreatedDevice('apksim', directory);
  recordCreatedDevice('android', 'stim-other');
  setExecutor(makeExecutor({ findExecutable: () => null }));
  onTestFinished(resetExecutor);
  mkdirSync(join(directory, 'agent-device'));
  writeFileSync(
    join(directory, 'agent-device', 'daemon.json'),
    JSON.stringify({ pid: 2147483646, processStartTime: 'unknown' }),
  );
  await teardownApkSim(project, false);
  expect(existsSync(directory)).toBe(true);
  const original = join(home, 'original');
  renameSync(directory, original);
  mkdirSync(directory);
  await expect(teardownApkSim(project, true)).rejects.toThrow('ownership');
  expect(existsSync(directory)).toBe(true);
  expect(getProject(project)?.apksim).toBeDefined();
  rmSync(directory, { recursive: true });
  renameSync(original, directory);
  const results = createGcResults();
  expect(await pruneDeadProjects([project], { ...GC_OUTPUT, record: results.record })).toBe(0);
  expect(results.take()).toContainEqual(expect.objectContaining({ kind: 'project', status: 'done', label: project }));
  expect(existsSync(directory)).toBe(false);
  expect(getProject(project)?.apksim).toBeUndefined();
  expect(readCreatedDevices().apksim.size).toBe(0);
  expect(readCreatedDevices().android.has('stim-other')).toBe(true);
});

test('a missing instance can be forgotten only when the parent is present', async ({ onTestFinished }) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-apksim-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const name = 'stim-abcdef123456';
  const directory = apkSimDirectory(name);
  recordCreatedDevice('apksim', directory);
  upsertProject(home, { apksim: { owned: true, name, directory, appId: 'dev.test', inode: 1 } });
  await expect(teardownApkSim(home, false)).rejects.toThrow('mkdir -p ~/.apksim/run');
  expect(readCreatedDevices().apksim.has(directory)).toBe(true);
  mkdirSync(join(home, '.apksim', 'run'), { recursive: true });
  expect(await teardownApkSim(home, false)).toBe(false);
  expect(getProject(home)?.apksim).toBeUndefined();
  expect(readCreatedDevices().apksim.has(directory)).toBe(false);
});

test.skipIf(process.platform === 'win32')(
  'APKSim refuses a linked home or pack directory before creating run',
  ({ onTestFinished }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-apksim-')));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    const link = join(home, '.apksim');
    symlinkSync(home, link);
    for (const path of [home, link]) {
      vi.stubEnv('HOME', path);
      expect(apkSimHomeProblem()).toContain('symlink');
    }
    expect(existsSync(join(home, 'run'))).toBe(false);
  },
);

test('a failed launch whose supervisor never exits stops it after 5 seconds and does not relaunch', async () => {
  const processToken = captureProcessToken(process.pid);
  if (!processToken) throw new Error('Cannot identify the test process.');
  const stop = vi.fn<() => Promise<boolean>>(async () => true);
  const retry = vi.fn<(attempt: number) => void>();
  const run = runApkSimStartup({
    windowed: false,
    start: async () => {
      throw new Error('am start failed');
    },
    read: () => ({ supervisor: { pid: process.pid, processToken } }),
    stop,
    retry,
  }).catch((error: Error) => error);
  await vi.advanceTimersByTimeAsync(4900);
  expect(stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(await run).toMatchObject({ message: 'am start failed' });
  expect(stop).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});

test.each([
  ['SIGSEGV before resume', false, 11, 3],
  ['SIGSEGV after resume', true, 11, 1],
  ['Java or JavaScript exception', false, undefined, 1],
  ['SIGABRT', false, 6, 1],
  ['killed', false, 9, 1],
] as const)('APKSim preserves the final crash for %s', async (_, resumed, engineSignal, attempts) => {
  const events: string[] = [];
  const run = runApkSimStartup({
    windowed: true,
    start: async () => {
      events.push('start');
      throw new Error('am failed');
    },
    read: () => ({ resumed, exit: { code: 1, signal: null, engineSignal } }),
    stop: async () => {
      events.push('stop');
      return false;
    },
    retry: () => {
      events.push('retry');
    },
  }).catch((error: Error) => error);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await run).toMatchObject({ message: expect.stringContaining('crashed'), windowed: true });
  expect(events).toEqual(attempts === 3 ? ['start', 'stop', 'retry', 'start', 'stop', 'retry', 'start'] : ['start']);
});

test('a crash before resume and a crash in verification consume the same windowed retry budget', async () => {
  const retry = vi.fn<(attempt: number, limit: number) => void>();
  const start = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('am failed')).mockResolvedValue(undefined);
  const run = runApkSimStartup({
    windowed: true,
    start,
    verify: async (checkCrash) => checkCrash(),
    read: () => ({ resumed: false, exit: { code: 1, signal: null, engineSignal: 11 } }),
    stop: async () => false,
    retry,
  }).catch((error: Error) => error);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await run).toMatchObject({ relaunchesExhausted: true });
  expect(retry.mock.calls).toEqual([
    [1, 2],
    [2, 2],
  ]);
  expect(start).toHaveBeenCalledTimes(3);
});

test('cancellation never relaunches APKSim', async () => {
  const controller = new AbortController();
  const retry = vi.fn<(attempt: number) => void>();
  await expect(
    runApkSimStartup({
      signal: controller.signal,
      windowed: false,
      retry,
      start: async () => {
        controller.abort();
        throw new Error('cancelled');
      },
      read: () => ({ exit: { code: 1, signal: null, engineSignal: 11 } }),
      stop: async () => false,
    }),
  ).rejects.toThrow('cancelled');
  expect(retry).not.toHaveBeenCalled();
});

test('APKSim quotes text as one IME request and refuses unhandled input', async ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'apk-input-')));
  vi.stubEnv('STIM_HOME', join(root, 'stim'));
  const send = vi.spyOn(control, 'apkSimControl');
  onTestFinished(() => {
    send.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const instance = { owned: true as const, name: 'stim-012345abcdef', inode: 1, directory: root, appId: 'dev.example' };
  const text = 'line one\nquit "quoted"';
  send
    .mockResolvedValueOnce(Buffer.from('{"editorInputType":"0x1"}'))
    .mockResolvedValueOnce(Buffer.from('commitText ok'));
  await apkSimViewer(root, root, instance, { tool: 'type', text });
  expect(send.mock.calls[1]?.[2]).toBe('input text "line one\\nquit \\"quoted\\""');
  send.mockResolvedValueOnce(Buffer.from('{"editorInputType":"0x0"}'));
  await expect(apkSimViewer(root, root, instance, { tool: 'type', text })).rejects.toThrow('editable field');
  send
    .mockResolvedValueOnce(Buffer.from('{"stackingOrder":[{"id":1,"focused":true,"handled":15}]}'))
    .mockResolvedValueOnce(Buffer.from('key ESCAPE -> Window{1 app} finished handled=15/18'));
  await expect(apkSimViewer(root, root, instance, { tool: 'key', key: 'escape', modifiers: [] })).rejects.toThrow(
    'did not handle',
  );

  const click = { tool: 'click', x: 1, y: 1, button: 'left', double: false } as const;
  function popupTap(focused: number, popup: number, after: number) {
    send
      .mockResolvedValueOnce(Buffer.from('{"width":100,"height":100}'))
      .mockResolvedValueOnce(
        Buffer.from(
          JSON.stringify({
            stackingOrder: [
              { id: 1, focused: true, handled: focused },
              { id: 2, focused: false, handled: popup },
            ],
          }),
        ),
      )
      .mockResolvedValueOnce(
        Buffer.from('tap (1,1) -> Window{2 PopupWindow} at (1,1) finished handled=' + after + '/52'),
      );
    return apkSimViewer(root, root, instance, click);
  }
  await expect(popupTap(50, 0, 2)).resolves.toMatchObject({ tool: 'click' });
  await expect(popupTap(0, 50, 50)).rejects.toThrow('did not handle');
  send
    .mockResolvedValueOnce(Buffer.from('{"width":100,"height":100,"densityDpi":420}'))
    .mockResolvedValueOnce(Buffer.from('{"stackingOrder":[{"id":1,"finished":50,"handled":50}]}'))
    .mockResolvedValueOnce(Buffer.from('scroll -> Window{1 app} finished handled=50/51'));
  await expect(
    apkSimViewer(root, root, instance, { tool: 'scroll', x: 1, y: 1, deltaX: 0, deltaY: 100 }),
  ).resolves.toMatchObject({ tool: 'scroll' });
});
