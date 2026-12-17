import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import * as gcDevices from '../commands/gc/devices.ts';
import { processContext } from '../cli-operation.ts';
import { collectTempLeftovers, deleteTempLeftovers, tempLeftoverSection } from '../commands/gc/temp-leftovers.ts';
import { takeGcResults } from '../commands/gc/results.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { executeAction } from '../stimd/passes/act.ts';
import { planRung6 } from '../stimd/passes/sweep.ts';
import { resolveMaintenanceSettings } from '../stimd/passes/settings.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';
import * as claims from '@stim-cli/core/ownership-claim';
import { liveClaimOwner, plantClaim } from './_factories.ts';
import { writeEndedOwnerRecord } from './_parity-fixture.ts';

const deletionIo = vi.hoisted((): { beforeRemove?: (path: unknown) => Promise<void> } => ({}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    rm: async (...args: Parameters<typeof fs.rm>) => {
      await deletionIo.beforeRemove?.(args[0]);
      return fs.rm(...args);
    },
  };
});

const DAY_MS = 24 * 60 * 60 * 1000;
const POSIX = process.platform !== 'win32';

let home: string;
let fakeTmp: string;
let outside: string;
let processes: string;
const TMP_KEYS = ['TMPDIR', 'TEMP', 'TMP'] as const;
const realTmp = Object.fromEntries(TMP_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-test-')));
  fakeTmp = join(home, 'tmp');
  outside = join(home, 'outside');
  mkdirSync(fakeTmp);
  mkdirSync(outside);
  process.env.STIM_HOME = join(home, 'stim');
  for (const key of TMP_KEYS) process.env[key] = fakeTmp;
  saveConfig({ version: 2, projects: {}, repos: {} });
  processes = '/sbin/launchd\n/usr/bin/node\n';
  const executor = getExecutor();
  setExecutor({
    ...executor,
    runFileAsync: async (file: string, args: string[], options: Parameters<typeof executor.runFileAsync>[2]) => {
      if (file === 'ps') return processes;
      if (file === 'git') return executor.runFileAsync(file, args, options);
      throw new Error(`unexpected ${file}`);
    },
  });
  vi.spyOn(gcDevices, 'deviceSweepIsScoped').mockReturnValue(false);
});

afterEach(() => {
  deletionIo.beforeRemove = undefined;
  vi.restoreAllMocks();
  resetExecutor();
  takeGcResults();
  for (const key of TMP_KEYS) {
    const value = realTmp[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete process.env.STIM_HOME;
  rmSync(home, { recursive: true, force: true });
});

function age(path: string, ms: number) {
  const when = new Date(Date.now() - ms);
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) age(join(path, name), ms);
  lutimesSync(path, when, when);
}

function oldDir(name: string, files: Record<string, string> = {}): string {
  const dir = join(fakeTmp, name);
  mkdirSync(dir);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  age(dir, 2 * DAY_MS);
  return dir;
}

async function leftovers() {
  return (await collectTempLeftovers())?.entries ?? [];
}

async function kept(path: string) {
  return (await leftovers()).find((entry) => entry.path === path)?.kept;
}

test('only recognized Stim temp directories and xctrace recordings idle for a day are deleted', async () => {
  const idle = oldDir('stim-claim-AbC123', { 'note.txt': 'x' });
  const recent = oldDir('stim-ws-recent');
  writeFileSync(join(recent, 'package.json'), '{}');
  const trace = join(fakeTmp, 'instruments5D1A.ktrace');
  writeFileSync(trace, 'trace');
  age(trace, 2 * DAY_MS);
  const unrelated = oldDir('stim-s3-test-abc123');
  const other = oldDir('metro-cache', { 'notes.txt': 'x' });

  expect((await collectTempLeftovers())?.root).toBe(realpathSync.native(fakeTmp));
  expect((await leftovers()).map((entry) => [entry.path, entry.willDelete])).toEqual([
    [trace, true],
    [idle, true],
    [recent, false],
  ]);
  expect(await kept(recent)).toMatch(/24h/);

  expect(await deleteTempLeftovers()).toEqual({ count: 2, bytes: expect.any(Number), failures: 0 });
  expect([existsSync(idle), existsSync(trace)]).toEqual([false, false]);
  expect([existsSync(recent), existsSync(unrelated), existsSync(other)]).toEqual([true, true, true]);
});

test('a dead-owner parity directory is removed with its worktree registration', async () => {
  const repo = join(home, 'parity-repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git('add', '.');
  git('commit', '-qm', 'init');
  const base = join(fakeTmp, 'stim-parity-Dead01');
  mkdirSync(base);
  git('worktree', 'add', '-q', '--detach', join(base, 'head'), 'HEAD');
  await writeEndedOwnerRecord(base, repo);
  age(base, 2 * DAY_MS);

  expect(await kept(base)).toBeNull();
  expect(await deleteTempLeftovers()).toEqual({ count: 1, bytes: expect.any(Number), failures: 0 });

  expect(existsSync(base)).toBe(false);
  expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
});

test("a parity directory without Stim's record is kept however old it is", async () => {
  const unmarked = oldDir('stim-parity-OldRun1', { head: 'x' });

  expect(await kept(unmarked)).toMatch(/no Stim record/);
  expect(await deleteTempLeftovers()).toEqual({ count: 0, bytes: 0, failures: 0 });
  expect(existsSync(unmarked)).toBe(true);
});

test("SwiftPM scratch paths and Metro's default cache are deleted once idle, recognized by their content", async () => {
  const signature = 'Signature: 8a477f597d28d172789f06886806bc55\n';
  const swiftpmTag = `${signature}# This file is a cache directory tag created by (Swift Package Manager).\n`;
  const scratch = oldDir('tmp.Ab12Cd', { 'CACHEDIR.TAG': swiftpmTag, 'manifest.pif': '{}' });
  const recent = oldDir('tmp.Ef34Gh', { 'CACHEDIR.TAG': swiftpmTag });
  writeFileSync(join(recent, 'manifest.pif'), '{}');
  const untagged = oldDir('tmp.Xy', { 'manifest.pif': '{}' });
  const gradle = oldDir('tmp.Gr56Ij', {
    'CACHEDIR.TAG': `${signature}# This file is a cache directory tag created by Gradle.\n`,
  });
  const metro = join(fakeTmp, 'metro-cache');
  mkdirSync(join(metro, '0a'), { recursive: true });
  writeFileSync(join(metro, '0a', 'b1c2.mp'), 'x');
  age(metro, 2 * DAY_MS);

  expect((await leftovers()).map((entry) => [entry.kind, entry.path, entry.willDelete])).toEqual([
    ['metro', metro, true],
    ['swiftpm', scratch, true],
    ['swiftpm', recent, false],
  ]);
  expect(await deleteTempLeftovers()).toEqual({ count: 2, bytes: expect.any(Number), failures: 0 });
  expect([metro, scratch, recent, untagged, gradle].map((path) => existsSync(path))).toEqual([
    false,
    false,
    true,
    true,
    true,
  ]);
});

test('SwiftPM TemporaryDirectory.* directories are listed and deleted once idle and no swift process runs', async () => {
  const idle = oldDir('TemporaryDirectory.0Hkz40', { '.keep-directory': '', 'inputs-1.LinkFileList': 'x' });
  const recent = oldDir('TemporaryDirectory.2kjCOS');
  writeFileSync(join(recent, 'inputs-1.LinkFileList'), 'x');
  const lookalike = oldDir('TemporaryDirectory.toolong1');
  const lock = join(fakeTmp, '_Users_me_.swiftpm.lock');
  writeFileSync(lock, '');
  age(lock, 2 * DAY_MS);

  expect((await leftovers()).map((entry) => [entry.kind, entry.path, entry.willDelete])).toEqual([
    ['swiftpm', idle, true],
    ['swiftpm', recent, false],
  ]);
  expect(await kept(recent)).toMatch(/24h/);

  processes = '/usr/bin/swift\n';
  expect(await kept(idle)).toBe('swift is running');
  processes = '/usr/bin/xcodebuild\n';
  expect(await kept(idle)).toBe('xcodebuild is running');
  setExecutor({
    ...getExecutor(),
    runFileAsync: async () => {
      throw new Error('ps failed');
    },
  });
  expect(await kept(idle)).toBe('the running processes could not be listed');
  expect((await deleteTempLeftovers()).count).toBe(0);
  expect(existsSync(idle)).toBe(true);

  processes = '/sbin/launchd\n';
  setExecutor({ ...getExecutor(), runFileAsync: async () => processes });
  expect(await deleteTempLeftovers()).toEqual({ count: 1, bytes: expect.any(Number), failures: 0 });
  expect([existsSync(idle), existsSync(recent), existsSync(lookalike), existsSync(lock)]).toEqual([
    false,
    true,
    true,
    true,
  ]);
});

test.skipIf(!POSIX)('a symlink is never followed, at the top level or inside a deleted directory', async () => {
  const target = join(outside, 'keep.txt');
  writeFileSync(target, 'keep');
  mkdirSync(join(outside, 'stim-ws-target'));
  symlinkSync(join(outside, 'stim-ws-target'), join(fakeTmp, 'stim-ws-link'));
  const dir = oldDir('stim-fakehome-AbC123');
  symlinkSync(target, join(dir, 'link'));
  symlinkSync(outside, join(dir, 'dirlink'));
  age(dir, 2 * DAY_MS);

  expect((await leftovers()).map((entry) => entry.path)).toEqual([dir]);
  await deleteTempLeftovers();

  expect(existsSync(dir)).toBe(false);
  expect(existsSync(target)).toBe(true);
  expect(existsSync(join(outside, 'stim-ws-target'))).toBe(true);
});

test('a Stim temp directory with a live claim or a registered project inside is kept', async () => {
  const claimed = oldDir('stim-claim-live');
  plantClaim(join(claimed, 'build.lock'), 'exclusive', liveClaimOwner());
  age(claimed, 2 * DAY_MS);
  const registered = oldDir('stim-ws-project');
  upsertProject(join(registered.replace(/^\/private\//, '/'), 'gone-app'), { metroPort: 8100 });
  age(registered, 2 * DAY_MS);

  expect(await kept(claimed)).toMatch(/live ownership claim/);
  expect(await kept(registered)).toMatch(/registered project/);
  expect((await deleteTempLeftovers()).count).toBe(0);
  expect([existsSync(claimed), existsSync(registered)]).toEqual([true, true]);
});

test('a lock directory with no verifiable owner keeps its Stim temp directory', async () => {
  const dir = oldDir('stim-ws-legacy');
  mkdirSync(join(dir, 'build.lock'));
  age(dir, 2 * DAY_MS);

  expect(await kept(dir)).toMatch(/no verifiable owner/);
  const malformed = oldDir('stim-ws-malformed');
  mkdirSync(join(malformed, 'build.claims'));
  writeFileSync(join(malformed, 'build.claims', 'exclusive'), 'not a claim set');
  age(malformed, 2 * DAY_MS);
  expect(await kept(malformed)).toMatch(/cannot be verified|no verifiable owner/);
  expect((await deleteTempLeftovers()).count).toBe(0);
  expect(existsSync(dir)).toBe(true);
});

test('a claim taken after the scan keeps the directory, under its own name', async () => {
  const dir = oldDir('stim-claim-race');
  mkdirSync(join(dir, 'build.lock', 'exclusive'), { recursive: true });
  age(dir, 2 * DAY_MS);
  const held = join(outside, 'held.lock');
  plantClaim(held, 'exclusive', liveClaimOwner());
  const live = claims.readClaimSet(held);
  vi.spyOn(claims, 'readClaimSet')
    .mockReturnValueOnce({ live: [], dead: [], unresolved: [], orphans: [] })
    .mockReturnValue(live);

  expect((await deleteTempLeftovers()).count).toBe(0);
  expect(existsSync(dir)).toBe(true);
  expect(takeGcResults()).toEqual([expect.objectContaining({ status: 'kept', label: dir })]);
});

test('xctrace recordings stay while xctrace or Instruments runs, or when processes cannot be listed', async () => {
  const trace = join(fakeTmp, 'instrumentsAbC.ktrace');
  writeFileSync(trace, 'trace');
  age(trace, 2 * DAY_MS);

  let calls = 0;
  setExecutor({
    ...getExecutor(),
    runFileAsync: async () =>
      calls++ === 0 ? '/usr/bin/node\n' : '/Applications/Xcode.app/Contents/Developer/usr/bin/xctrace\n',
  });
  expect((await deleteTempLeftovers()).count).toBe(0);
  expect(existsSync(trace)).toBe(true);
  setExecutor({ ...getExecutor(), runFileAsync: async () => processes });

  processes = '/Applications/Xcode.app/Contents/Developer/usr/bin/xctrace\n';
  expect(await kept(trace)).toBe('xctrace is running');
  processes = '/Applications/Xcode.app/Contents/Applications/Instruments.app/Contents/MacOS/Instruments\n';
  expect(await kept(trace)).toBe('Instruments is running');
  setExecutor({
    ...getExecutor(),
    runFileAsync: async () => {
      throw new Error('ps failed');
    },
  });
  expect(await kept(trace)).toBe('the running processes could not be listed');
  expect((await deleteTempLeftovers()).count).toBe(0);
  expect(existsSync(trace)).toBe(true);
});

test('a STIM_HOME-scoped run neither reports nor deletes TMPDIR leftovers', async () => {
  vi.mocked(gcDevices.deviceSweepIsScoped).mockReturnValue(true);
  const idle = oldDir('stim-host-871a9a');

  expect(await collectTempLeftovers()).toBeNull();
  expect((await deleteTempLeftovers()).count).toBe(0);
  expect(existsSync(idle)).toBe(true);
});

test('rung 6 deletes leftovers from the operation temp directory', async () => {
  const idle = oldDir('stim-server-AbC123', { 'state.json': '{}' });
  const operation = { ...processContext(home), env: { ...process.env, TMPDIR: fakeTmp } };
  for (const key of TMP_KEYS) process.env[key] = outside;
  const settings = { ...resolveMaintenanceSettings(null, { STIM_DAEMON: 'on' }), removeFinishedWorktrees: false };

  const planned = await planRung6(settings, { operation });
  const action = planned.actions.find((entry) => entry.kind === 'would-delete-temp-leftovers');
  expect(action).toEqual(expect.objectContaining({ target: realpathSync.native(fakeTmp) }));
  if (!action) return;

  const outcome = await executeAction(action, { settings, protectedRoot: '', operation });
  expect(outcome).toEqual(expect.objectContaining({ status: 'done', detail: '1 deleted' }));
  expect(existsSync(idle)).toBe(false);
});

test('cancelling temporary cleanup yields during removal and preserves the next leftover', async () => {
  const first = oldDir('stim-claim-first', { artifact: 'first bytes' });
  const second = oldDir('stim-claim-second', { artifact: 'second bytes' });
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let removing: string | undefined;
  deletionIo.beforeRemove = async (path) => {
    removing = String(path);
    started();
    await gate;
  };
  const pending = deleteTempLeftovers({ signal: controller.signal });
  const outcome = pending.catch((error: unknown) => error);
  try {
    expect(await Promise.race([ready.then(() => 'removing'), pending.then(() => 'finished')])).toBe('removing');
    controller.abort(new Error('cancel temporary cleanup'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const remaining = removing?.endsWith('stim-claim-first') ? second : first;
    expect(existsSync(join(remaining, 'artifact'))).toBe(true);
    release();
    expect(await outcome).toBe(controller.signal.reason);
    expect(existsSync(join(remaining, 'artifact'))).toBe(true);
  } finally {
    release();
    await outcome;
  }
});

function fakeAgentDevice(
  running: (stateDir: string) => boolean = (stateDir) => stateDir.includes('aaaaaaaaaaaaaaaa'),
  onStatus?: (stateDir: string) => void,
): {
  asked: string[];
  launch: (id: string, idle?: boolean) => string;
  flat: () => string;
} {
  const bin = join(home, 'agent-device.mjs');
  writeFileSync(bin, '');
  process.env.STIM_AGENT_DEVICE_BIN = bin;
  onTestFinished(() => {
    delete process.env.STIM_AGENT_DEVICE_BIN;
  });
  const asked: string[] = [];
  const executor = getExecutor();
  setExecutor({
    ...executor,
    runFileQuietAsync: async (
      file: string,
      args: string[],
      options: Parameters<typeof executor.runFileQuietAsync>[2],
    ) => {
      const at = args.indexOf('--state-dir');
      if (!args.includes('daemon') || at < 0) return executor.runFileQuietAsync(file, args, options);
      const stateDir = args[at + 1] ?? '';
      asked.push(stateDir);
      if (!args.includes('status')) throw new Error(`gc ran agent-device ${args.join(' ')}`);
      const state = running(stateDir) ? 'running' : 'stopped';
      onStatus?.(stateDir);
      return JSON.stringify({ success: true, data: { state, stateDir } });
    },
  });
  const root = join(fakeTmp, 'stim-server-agent-device-0123456789abcdef');
  const launch = (id: string, idle = true) => {
    mkdirSync(join(root, id, 'state', 'daemon.lock'), { recursive: true });
    writeFileSync(join(root, id, 'state', 'daemon.log'), 'log');
    if (idle) age(join(root, id), 2 * DAY_MS);
    return join(root, id);
  };
  const flat = () => {
    mkdirSync(join(root, 'daemon.lock'), { recursive: true });
    mkdirSync(join(root, 'sessions', 'default'), { recursive: true });
    writeFileSync(join(root, 'daemon.json'), '{"pid":2}');
    writeFileSync(join(root, 'daemon.log'), 'log');
    writeFileSync(join(root, 'sessions', 'default', 'recording.mp4'), 'video');
    for (const name of ['daemon.lock', 'sessions', 'daemon.json', 'daemon.log']) age(join(root, name), 2 * DAY_MS);
    return root;
  };
  return { asked, launch, flat };
}

test('plans, lists and removes an idle hosted agent-device launch agent-device reports stopped, and never stops one', async () => {
  const { asked, launch } = fakeAgentDevice();
  const running = launch('aaaaaaaaaaaaaaaa');
  const gone = launch('bbbbbbbbbbbbbbbb');
  const recent = launch('cccccccccccccccc', false);
  const settings = { ...resolveMaintenanceSettings(null, { STIM_DAEMON: 'on' }), removeFinishedWorktrees: false };

  const listed = await collectTempLeftovers();
  expect(listed?.entries.map((entry) => [entry.path, entry.willDelete, entry.kept])).toEqual([
    [running, false, 'agent-device reports its daemon running'],
    [gone, true, null],
    [recent, false, 'modified within the last 24h'],
  ]);
  expect(tempLeftoverSection(listed)?.groups).toEqual([
    expect.objectContaining({ kind: 'stim', count: 3, deleteCount: 1 }),
  ]);
  expect(asked).toEqual([join(running, 'state'), join(gone, 'state')]);

  const planned = await planRung6(settings);
  const action = planned.actions.find((entry) => entry.kind === 'would-delete-temp-leftovers');
  expect(action).toEqual(expect.objectContaining({ target: realpathSync.native(fakeTmp) }));
  if (!action) return;
  const outcome = await executeAction(action, { settings, protectedRoot: '' });
  expect(outcome).toEqual(expect.objectContaining({ status: 'done', detail: '1 deleted' }));
  expect([existsSync(running), existsSync(gone), existsSync(recent)]).toEqual([true, false, true]);
  expect(new Set(asked)).toEqual(new Set([join(running, 'state'), join(gone, 'state')]));
});

test('a 2.0.0-rc.3 flat daemon directory goes whole once agent-device reports its daemon stopped', async () => {
  const { asked, flat } = fakeAgentDevice();
  const root = flat();
  age(root, 2 * DAY_MS);

  expect((await leftovers()).map((entry) => [entry.path, entry.willDelete])).toEqual([[root, true]]);
  expect(await deleteTempLeftovers()).toEqual({ count: 1, bytes: expect.any(Number), failures: 0 });
  expect(existsSync(root)).toBe(false);
  expect(new Set(asked)).toEqual(new Set([root]));
});

test('rc.3 daemon state beside launches is removed without the launches, and only once its daemon is stopped', async () => {
  let rootRunning = true;
  const { flat, launch } = fakeAgentDevice(
    (stateDir) =>
      stateDir.includes('aaaaaaaaaaaaaaaa') ||
      (rootRunning && basename(stateDir).startsWith('stim-server-agent-device-')),
  );
  const root = flat();
  const running = launch('aaaaaaaaaaaaaaaa');
  const recent = launch('bbbbbbbbbbbbbbbb', false);

  expect(await kept(root)).toBe('agent-device reports its daemon running');
  expect((await deleteTempLeftovers()).count).toBe(0);
  rootRunning = false;
  expect(await deleteTempLeftovers()).toEqual({ count: 1, bytes: expect.any(Number), failures: 0 });
  expect(readdirSync(root).toSorted()).toEqual(['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb']);
  expect([existsSync(running), existsSync(recent)]).toEqual([true, true]);
});

test('rc.3 sessions and log left beside launches after agent-device removed the daemon record are removed', async () => {
  const { flat, launch } = fakeAgentDevice();
  const root = flat();
  rmSync(join(root, 'daemon.json'));
  rmSync(join(root, 'daemon.lock'), { recursive: true });
  const recent = launch('bbbbbbbbbbbbbbbb', false);

  expect(await kept(root)).toBeNull();
  expect(await deleteTempLeftovers()).toEqual({ count: 1, bytes: expect.any(Number), failures: 0 });
  expect(readdirSync(root)).toEqual(['bbbbbbbbbbbbbbbb']);
  expect(existsSync(recent)).toBe(true);
});

test('a launch created in an rc.3 root while gc removes its daemon state survives', async () => {
  let root = '';
  let checks = 0;
  const { flat } = fakeAgentDevice(
    () => false,
    () => {
      if (checks++ === 1) mkdirSync(join(root, 'cccccccccccccccc', 'state'), { recursive: true });
    },
  );
  root = flat();
  age(root, 2 * DAY_MS);

  expect(await deleteTempLeftovers()).toEqual({ count: 1, bytes: expect.any(Number), failures: 0 });
  expect(readdirSync(root)).toEqual(['cccccccccccccccc']);
});

test('a launch whose daemon agent-device reports running again by the time gc removes it is kept', async () => {
  let checks = 0;
  const { launch } = fakeAgentDevice(() => checks++ > 0);
  const revived = launch('bbbbbbbbbbbbbbbb');

  expect(await kept(revived)).toBeNull();
  checks = 0;
  expect(await deleteTempLeftovers()).toEqual({ count: 0, bytes: 0, failures: 0 });
  expect(existsSync(revived)).toBe(true);
  expect(takeGcResults()).toEqual([
    expect.objectContaining({ status: 'kept', label: revived, detail: 'agent-device reports its daemon running' }),
  ]);
});

test('a launch that cannot be removed is one failure, and the other leftovers are still removed', async () => {
  const { launch } = fakeAgentDevice();
  const blocked = launch('bbbbbbbbbbbbbbbb');
  const gone = launch('dddddddddddddddd');
  const idle = oldDir('stim-claim-AbC123', { 'note.txt': 'x' });
  deletionIo.beforeRemove = async (path) => {
    if (String(path).startsWith(blocked)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  };

  expect(await deleteTempLeftovers()).toEqual({ count: 2, bytes: expect.any(Number), failures: 1 });
  expect([existsSync(blocked), existsSync(gone), existsSync(idle)]).toEqual([true, false, false]);
  expect(takeGcResults()).toEqual(
    expect.arrayContaining([expect.objectContaining({ status: 'failed', label: blocked })]),
  );
});
