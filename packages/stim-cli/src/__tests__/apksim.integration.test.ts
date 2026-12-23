import { onTestFinished as afterCase } from 'vitest';
import { runAndroidOperation } from '../commands/android.ts';
import { testContext } from './_context.ts';
import { workspaceInUse } from '../workspace/in-use.ts';
import { focusedSlots } from '../daemon/measure.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { apkSimControl } from '../apksim/control.ts';
import { collectOwnedDeviceActivityAsync } from '../commands/gc/idle.ts';
import { ownedHere } from '../daemon/idle.ts';
import { runReload } from '../commands/reload.ts';
import { spawn, spawnSync } from 'node:child_process';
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
import { fileURLToPath } from 'node:url';
import { launchApkSim, runApkSimStartup } from '../apksim/runtime.ts';
import { apkSimDirectory, apkSimSocket, apkSimState } from '../apksim/state.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { teardownApkSim } from '../devices/teardown.ts';
import { captureProcessIdentity } from '../process-identity.ts';
import { ensureConfig, getProject, loadConfig, saveConfig, upsertProject } from '../workspace/config.ts';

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

test.skipIf(process.platform === 'win32').each([
  { library: 'libjnidispatch.so', resumed: false },
  { library: 'libjnidispatch.so', resumed: true },
  { library: 'libother.so', resumed: false },
])('APKSim launch reports the missing native library $library (resumed: $resumed)', async ({ library, resumed }) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'apk-')));
  const root = join(home, 'app');
  vi.stubEnv('HOME', home);
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  const preflight = vi.spyOn(await import('../apksim/runtime.ts'), 'apkSimPreflight').mockReturnValue(null);
  afterCase(() => {
    preflight.mockRestore();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'android', 'app'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"dependencies":{"react-native":"0.81.0"}}');
  writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android { namespace "dev.fixture" }');
  writeFileSync(join(root, '.stim.json'), '{"android":{"runtime":"apksim"}}');
  const name = 'stim-012345abcdef';
  const appId = 'dev.fixture';
  const directory = apkSimDirectory(name);
  const app = join(directory, 'data', 'app', appId + '-installed');
  mkdirSync(join(app, 'lib', 'arm64'), { recursive: true });
  writeFileSync(join(app, 'base.apk'), '');
  writeFileSync(join(app, 'lib', 'arm64', library), '');
  recordCreatedDevice('apksim', directory);
  saveConfig({ ...ensureConfig(), androidEmulatorApp: 'emulator' });
  upsertProject(root, { apksim: { owned: true, name, directory, inode: lstatSync(directory).ino, appId } });
  writeFileSync(
    join(home, 'android'),
    `#!/bin/sh
echo run >> "$HOME/attempts"
if [ "${resumed}" = true ]; then
  touch control.sock
  echo "DROIDSIM-RUN bound pkg=${appId} pid=$$"
  echo "DROIDSIM-RUN resumed component=${appId}/.Main"
  for i in 1 2 3 4 5 6 7 8 9 10; do [ -f "$HOME/verify" ] && break; sleep 0.1; done
elif [ "${library}" = libjnidispatch.so ]; then
  echo "DROIDSIM-RUN crash signal=11"
fi
echo "java.lang.UnsatisfiedLinkError: Native library (com/sun/jna/darwin-arm64/${library}) not found in resource path" >&2
exit 1
`,
    { mode: 0o755 },
  );
  const context = testContext({
    cwd: root,
    projectRoot: root,
    output: (_, line) => {
      if (line.includes('capturing APKSim output')) writeFileSync(join(home, 'verify'), '');
    },
  });
  const result = await runAndroidOperation(context, root, {
    expectedDevice: 'apksim:' + name,
    installedApp: { appId, kind: 'embedded-js' },
  });
  expect(existsSync(join(home, 'verify'))).toBe(resumed);
  const jna = library === 'libjnidispatch.so';
  expect(result.error).toMatchObject({
    code: 'STIM_LAUNCH_FAILED',
    message: expect.stringMatching(jna ? /JNA.*UniFFI.*APKSim/ : /APKSim crashed during startup/),
    remedy: expect.stringContaining(
      jna
        ? 'stim settings set android.runtime emulator --scope workspace'
        : 'stim settings set androidEmulatorApp stim-desktop',
    ),
  });
  expect(readFileSync(join(home, 'attempts'), 'utf8')).toBe('run\n');
});

test.skipIf(process.platform !== 'darwin').each([
  { name: 'Back at the root screen', back: ['back component=dev.fixture/.Main root=true'], closed: true },
  { name: 'a clean exit after Back on another screen', back: ['back component=dev.fixture/.Details root=false'] },
  {
    name: 'a clean exit after another activity resumed',
    back: ['back component=dev.fixture/.Main root=true', 'resumed component=dev.fixture/.Other'],
  },
])('stim agent-device back reports $name', { timeout: 30000 }, async ({ back, closed = false }) => {
  const home = mkdtempSync('/private/tmp/apk-');
  const root = join(home, 'app');
  vi.stubEnv('HOME', home);
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  vi.stubEnv('STIM_DAEMON', 'off');
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  const preflight = vi.spyOn(await import('../apksim/runtime.ts'), 'apkSimPreflight').mockReturnValue(null);
  afterCase(async () => {
    writeFileSync(join(home, 'back'), '');
    await teardownApkSim(root, false);
    preflight.mockRestore();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'android', 'app'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"dependencies":{"react-native":"0.81.0"}}');
  writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android { namespace "dev.fixture" }');
  writeFileSync(join(root, '.stim.json'), '{"android":{"runtime":"apksim"}}');
  const name = 'stim-012345abcdef';
  const appId = 'dev.fixture';
  const directory = apkSimDirectory(name);
  const app = join(directory, 'data', 'app', appId + '-installed');
  mkdirSync(join(app, 'lib', 'arm64'), { recursive: true });
  writeFileSync(join(app, 'base.apk'), '');
  writeFileSync(join(app, 'lib', 'arm64', 'libapp.so'), '');
  recordCreatedDevice('apksim', directory);
  saveConfig({ ...ensureConfig(), androidEmulatorApp: 'emulator' });
  upsertProject(root, { apksim: { owned: true, name, directory, inode: lstatSync(directory).ino, appId } });
  writeFileSync(
    join(home, 'android'),
    `#!${process.execPath}
const fs = require('node:fs');
const back = process.env.HOME + '/back';
const say = (line) => console.log('DROIDSIM-RUN ' + line);
require('node:net').createServer().listen(process.cwd() + '/control.sock', () => {
  say('bound pkg=${appId} pid=' + process.pid);
  say('resumed component=${appId}/.Main');
});
setInterval(() => {
  if (!fs.existsSync(back)) return;
  for (const line of ${JSON.stringify(back)}) say(line);
  process.exitCode = 0;
  process.stdout.write('', () => process.exit());
}, 20);
`,
    { mode: 0o755 },
  );
  const agentDevice = join(home, 'agent-device', 'bin', 'agent-device.mjs');
  mkdirSync(dirname(agentDevice), { recursive: true });
  writeFileSync(join(home, 'agent-device', 'package.json'), '{"version":"0.21.47"}');
  writeFileSync(
    agentDevice,
    `import { writeFileSync } from 'node:fs';
if (process.argv.includes('--help')) console.log('a plain open attaches without a restart');
else {
  writeFileSync(process.env.HOME + '/back', '');
  console.log('{"success":true}');
}
`,
  );
  const launched = await runAndroidOperation(testContext({ cwd: root, projectRoot: root }), root, {
    expectedDevice: 'apksim:' + name,
    installedApp: { appId, kind: 'embedded-js' },
  });
  expect(launched).toMatchObject({ ok: true });
  const stim = (...args: string[]) =>
    spawnSync(process.execPath, [fileURLToPath(new URL('../../bin/cli.ts', import.meta.url)), ...args], {
      cwd: root,
      env: { ...process.env, STIM_AGENT_DEVICE_BIN: agentDevice },
      encoding: 'utf8',
      timeout: 20000,
    });
  const notice = /Back closed the app.*stim revive/;
  const result = stim('agent-device', 'back', '--platform', 'android', '--json');
  expect(result).toMatchObject({ status: 0, stdout: '{"success":true}\n' });
  expect(notice.test(result.stderr)).toBe(closed);
  await vi.waitFor(() => expect(getProject(root)?.apksim?.exit?.code).toBe(0), { timeout: 5000 });
  const next = JSON.parse(stim('agent-device', 'snapshot', '--platform', 'android', '--json').stdout);
  expect(notice.test(next.message + next.remedy)).toBe(closed);
  expect(next.remedy.includes('stim android')).toBe(!closed);
  const key = JSON.parse(stim('device', 'key', 'tab', '--json').stdout);
  expect(notice.test(key.message + key.remedy)).toBe(closed);
  const reload = JSON.parse(stim('reload', 'android', '--json').stdout);
  expect(notice.test(JSON.stringify(reload))).toBe(closed);
});

test.skipIf(process.platform === 'win32').each([
  {
    viewer: 'stim-desktop',
    relaunches: 4,
    remedy: /^Run `stim revive` again\..*`stim settings set android\.runtime emulator --scope workspace`/,
  },
  { viewer: 'emulator', relaunches: 2, remedy: /^Run `stim revive` again\..*androidEmulatorApp stim-desktop/ },
  { viewer: 'emulator', relaunches: 0, remedy: /stim logs --errors/ },
])(
  'stim revive with $viewer makes $relaunches retries across first and second activity crashes',
  { timeout: 30000 },
  async ({ viewer, relaunches, remedy }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'apk-')));
    const root = join(home, 'app');
    vi.stubEnv('HOME', home);
    vi.stubEnv('STIM_HOME', join(home, 'stim'));
    vi.stubEnv('PATH', home + ':' + process.env.PATH);
    const preflight = vi.spyOn(await import('../apksim/runtime.ts'), 'apkSimPreflight').mockReturnValue(null);
    afterCase(() => {
      preflight.mockRestore();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"dependencies":{"react-native":"0.81.0"}}');
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android { namespace "dev.fixture" }');
    writeFileSync(join(root, '.stim.json'), '{"android":{"runtime":"apksim"}}');
    const name = 'stim-012345abcdef';
    const appId = 'dev.fixture';
    const directory = apkSimDirectory(name);
    const app = join(directory, 'data', 'app', appId + '-installed');
    mkdirSync(join(app, 'lib', 'arm64'), { recursive: true });
    writeFileSync(join(app, 'base.apk'), '');
    writeFileSync(join(app, 'lib', 'arm64', 'libapp.so'), '');
    recordCreatedDevice('apksim', directory);
    saveConfig({ ...ensureConfig(), androidEmulatorApp: viewer });
    upsertProject(root, { apksim: { owned: true, name, directory, inode: lstatSync(directory).ino, appId } });
    writeFileSync(
      join(home, 'android'),
      `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('profiles')) {
  console.log('{}');
  process.exit(0);
}
const attempts = process.env.HOME + '/attempts';
const first = !fs.existsSync(attempts);
fs.appendFileSync(attempts, 'run\\n');
const say = line => console.log('DROIDSIM-RUN ' + line);
const crash = () => {
  say('crash signal=11');
  process.stdout.write('', () => process.exit(1));
};
if (!first) crash();
else require('node:net').createServer().listen(process.cwd() + '/control.sock', () => {
  say('bound pkg=${appId} pid=' + process.pid);
  say('launched component=${appId}/.Main');
  say('resumed component=${appId}/.Main');
  const timer = setInterval(() => {
    if (fs.existsSync(process.env.STIM_HOME + '/device-boots')) return;
    clearInterval(timer);
    say('launched component=${appId}/.Main');
    if (${relaunches === 0}) say('resumed component=${appId}/.Main');
    crash();
  }, 20);
});
`,
      { mode: 0o755 },
    );
    const lines: string[] = [];
    const context = testContext({ cwd: root, projectRoot: root, output: (_, line) => lines.push(line) });
    const result = await runAndroidOperation(context, root, {
      expectedDevice: 'apksim:' + name,
      installedApp: { appId, kind: 'embedded-js' },
    });
    expect(result.error).toMatchObject({ code: 'STIM_LAUNCH_FAILED', remedy: expect.stringMatching(remedy) });
    expect(readFileSync(join(home, 'attempts'), 'utf8')).toBe('run\n'.repeat(relaunches + 1));
    expect(lines.join('').match(/Relaunch \d of \d/g) ?? []).toEqual(
      Array.from({ length: relaunches }, (_, index) => `Relaunch ${index + 1} of ${relaunches}`),
    );
  },
);
