import { mockFixedAgentDeviceMissing } from './_mock-fixed-agent-device-missing.ts';
import { buildMachinesFile, MACHINE_CREDENTIALS_VERSION, readArchives } from '@stim-cli/core/state';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import * as buildMachines from '../offload/build-machines.ts';
import { BuildConnection } from '../offload/client.ts';
import {
  excludePodChurn,
  porcelainPath,
  provenPodChurn,
  removeOp,
  removeWorktreeTarget,
  removalRemedy,
} from '../commands/worktree.ts';
import type { Op } from '../cli/define-op.ts';
import { withManagedRemoteWorktreeLock } from '../engine/tunnel.ts';
import { NATIVE_RUN_LOCK } from '../engine/native-run.ts';
import { withWorkspaceProcessLock } from '../engine/workspace-process-lock.ts';
import { serviceRunningFrom } from '../workspace/service-guard.ts';
import { startOp } from '../commands/start.ts';
import { asProcessExit } from './_factories.ts';
import { getExecutor, setExecutor, resetExecutor } from '../exec.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import { recordLightened } from '../workspace/lightened.ts';
import { upsertProject, getProject } from '../workspace/config.ts';
import { ensureWorkspaceStorage, workspaceDir, workspaceStateFile } from '../workspace/paths.ts';
import { listLeaseFiles, takeLease } from '../engine/device-lease.ts';
import * as measurements from '../stimd/passes/measure.ts';

test('porcelainPath reads the path out of each status form', () => {
  expect(porcelainPath(' M ios/Podfile.lock')).toBe('ios/Podfile.lock');
  expect(porcelainPath('R  old/name.js -> new/name.js')).toBe('new/name.js');
  expect(porcelainPath('?? "we\u00e4rd path"')).toBe('we\u00e4rd path');
  expect(porcelainPath('?? "a\\"q\\\\b"')).toBe('a"q\\b');
  expect(porcelainPath('?? "caf\\303\\251\\r.txt"')).toBe('caf\u00e9\r.txt');
  expect(porcelainPath('?? "untr -> acked"')).toBe('untr -> acked');
  expect(porcelainPath('R  "old name" -> "new name"')).toBe('new name');
  expect(porcelainPath('?? \u00a0x\u00a0')).toBe('\u00a0x\u00a0');
  expect(porcelainPath('   ')).toBe(null);
});

const quoted = (path: string) => (process.platform === 'win32' ? `"${path}"` : `'${path.replaceAll("'", "'\\''")}'`);

test('the remedy carries the paths themselves, capped, quoting what needs it', () => {
  expect(removalRemedy([' M src/app.js', '?? scratch.txt'], { worktree: '/tmp/wt' }).join('\n')).toMatch(
    /checkout -- src\/app\.js/,
  );
  expect(removalRemedy(['?? "we ird.txt"'], { worktree: '/tmp/wt' }).join('\n')).toContain(
    `clean -fd -- ${quoted('we ird.txt')}`,
  );
  expect(removalRemedy([' M app/(tabs)/index.tsx'], { worktree: '/tmp/wt' }).join('\n')).toContain(
    `checkout -- ${quoted('app/(tabs)/index.tsx')}`,
  );
  expect(removalRemedy(['?? -x'], { worktree: '/tmp/wt' }).join('\n')).toContain('clean -fd -- -x');
  const many = removalRemedy([' M a', ' M b', ' M c', ' M d', ' M e', ' M f'], { worktree: '/tmp/wt' }).join('\n');
  expect(many.split('\n')).toEqual([
    expect.stringContaining('restore them and retry'),
    '  git --literal-pathspecs -C /tmp/wt checkout -- a b c d e',
    '  (1 more not listed; git -C /tmp/wt status -s shows them all)',
  ]);
  expect(!many.includes('<path>')).toBeTruthy();
});

function canon(p: string) {
  try {
    return realpathSync.native(resolve(p));
  } catch {
    return resolve(p);
  }
}

function captureAction(op: Op) {
  return (target: string | undefined, opts: Record<string, unknown> = {}) =>
    op.run?.({ args: [target], options: opts, parent: {}, version: '0.0.0' });
}

function captureStartAction(overrides: Parameters<typeof startOp>[0]) {
  const op = startOp(overrides);
  return async (opts: Record<string, unknown>): Promise<void> => {
    await op.run?.({ args: [], options: opts, parent: {}, version: '0.0.0' });
  };
}

interface PorcelainEntry {
  path: string;
  branch?: string;
}

function porcelain(entries: PorcelainEntry[]) {
  return entries
    .map(
      (e) =>
        `worktree ${e.path}\nHEAD 0000000000000000000000000000000000000000\n${e.branch ? `branch refs/heads/${e.branch}` : 'detached'}\n`,
    )
    .join('\n');
}

const TIMED_OUT = 'timed out';

interface MakeExecutorOptions {
  dirty?: string | null;
  unpushed?: string | null;
  remote?: string;
  worktrees?: string | null;
  simctlList?: string;
  occupied?: Record<string, boolean>;
  diffs?: Record<string, string>;
  bare?: { path: string; head: string | null };
  worktreeRemoveError?: string;
  branchDeleteError?: string;
  refSha?: string | null;
  statusAnswers?: (string | null)[];
  staged?: string | null;
  commonDir?: string | null;
}

function makeExecutor({
  dirty = '',
  unpushed = '',
  remote = 'origin',
  worktrees = '',
  simctlList = '{"devices":{}}',
  occupied = {},
  diffs = {},
  bare,
  worktreeRemoveError,
  branchDeleteError,
  refSha = 'abc123',
  statusAnswers = [],
  staged = '',
  commonDir = null,
}: MakeExecutorOptions = {}) {
  const runCalls: string[] = [];
  const runQuietCalls: string[] = [];
  const exec = {
    calls: { run: runCalls, runQuiet: runQuietCalls },
    runFile(file: string, args: string[] = []) {
      const cmd = [file, ...args].join(' ');
      runCalls.push(cmd);
      if (/simctl list devices --json/.test(cmd)) return simctlList;
      if (/simctl delete|delete avd/.test(cmd)) return '';
      if (/worktree remove/.test(cmd)) {
        if (worktreeRemoveError) throw new Error(worktreeRemoveError);
        return '';
      }
      if (/update-ref -d/.test(cmd)) {
        if (branchDeleteError) throw new Error(branchDeleteError);
        return '';
      }
      if (/rev-parse --verify/.test(cmd)) return refSha;
      if (file === 'git') {
        const out = exec.runFileQuiet(file, args);
        if (out === TIMED_OUT)
          throw Object.assign(new Error(`Command timed out after 60000ms: ${cmd}`), { code: 'ETIMEDOUT' });
        if (out === null) throw new Error(`Command failed: ${cmd}`);
        return out;
      }
      throw new Error(`unexpected runFile: ${cmd}`);
    },
    runFileQuiet(file: string, args: string[] = []) {
      const cmd = [file, ...args].join(' ');
      runQuietCalls.push(cmd);
      const spawnMatch = cmd.match(/simctl spawn (\S+) launchctl list/);
      if (spawnMatch) {
        const udid = spawnMatch[1] ?? '';
        return occupied[udid] ? '082a\t0\tUIKitApplication:com.example.MyAppUITests.xctrunner[082a][rb-legacy]' : '';
      }
      if (args.includes('symbolic-ref') && bare && args[args.indexOf('-C') + 1] === bare.path) {
        return bare.head ? `refs/heads/${bare.head}` : null;
      }
      if (/status --porcelain/.test(cmd)) return statusAnswers.length ? (statusAnswers.shift() ?? null) : dirty;
      if (/ls-files --stage/.test(cmd)) return staged;
      if (/ls-files -v -z/.test(cmd)) return '';
      if (/--git-common-dir/.test(cmd)) return commonDir;
      const diffMatch = cmd.match(/ diff -- (.+)$/);
      if (diffMatch) return diffs[diffMatch[1] ?? ''] ?? '';
      if (/ checkout -- /.test(cmd)) return '';
      if (/log --oneline HEAD --not --remotes/.test(cmd)) return unpushed;
      if (/worktree list --porcelain/.test(cmd)) return worktrees;
      if (cmd.endsWith('remote')) return remote;
      return null;
    },
    spawn() {},
  };
  return exec;
}

function simctlJson(sims: unknown[]) {
  return JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-17-0': sims.map((sim) => ({
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15',
        ...(sim as object),
      })),
    },
  });
}

let tmpHome: string, mainDir: string, wtDir: string;
let liveProcesses: ChildProcess[];

function liveUnrelatedProcess(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (!child.pid) throw new Error('test process did not start');
  liveProcesses.push(child);
  return child;
}

function writeManagedTunnel(root: string, pid: number): void {
  ensureWorkspaceStorage(root);
  writeFileSync(
    workspaceStateFile(root),
    JSON.stringify({
      metroTunnel: {
        kind: 'managed',
        provider: 'ngrok',
        pid,
        url: 'https://recorded.ngrok.app',
        port: 8081,
        startedAt: 'T',
        processToken: 'linux:100',
      },
    }),
  );
}

function writeRemoteSession(root: string, sessionId: string): void {
  ensureWorkspaceStorage(root);
  writeFileSync(
    workspaceStateFile(root),
    JSON.stringify({ remoteDevice: { platform: 'ios', sessionId, startedAt: 'T' } }),
  );
}

beforeEach(() => {
  mockFixedAgentDeviceMissing();
  tmpHome = mkdtempSync(join(tmpdir(), 'stim-test-home-'));
  process.env.STIM_HOME = tmpHome;
  vi.stubEnv('HOME', tmpHome);
  for (const udid of ['U1', 'U3', 'U4', 'U5', 'U6', 'U7', 'U8', 'U9', 'UDID-1']) recordCreatedDevice('ios', udid);
  for (const name of [
    'stim-a',
    'stim-b',
    'stim-c',
    'stim-d',
    'stim-held',
    'stim-main',
    'stim-missing',
    'stim-plain',
    'stim-x',
  ])
    recordCreatedDevice('android', name);
  mainDir = canon(mkdtempSync(join(tmpdir(), 'stim-test-main-')));
  wtDir = canon(mkdtempSync(join(tmpdir(), 'stim-test-wt-')));
  liveProcesses = [];
});

afterEach(() => {
  for (const child of liveProcesses) child.kill('SIGKILL');
  resetExecutor();
  process.exitCode = 0;
  rmSync(tmpHome, { recursive: true, force: true });
  rmSync(mainDir, { recursive: true, force: true });
  rmSync(wtDir, { recursive: true, force: true });
  delete process.env.STIM_HOME;
  vi.unstubAllEnvs();
  delete process.env.STIM_ARCHIVE_ENABLED;
});

test('action: on the source checkout, reclaims the environment with the owned device deleted and the tree untouched', async () => {
  process.env.STIM_ARCHIVE_ENABLED = 'true';
  upsertProject(mainDir, {
    metroPort: 8081,
    platforms: { ios: { deviceUdid: 'U9', owned: true, deviceName: 'stim-main' } },
  });
  writeFileSync(join(mainDir, 'keep.txt'), 'source file');
  mkdirSync(join(mainDir, '.stim', 'logs'), { recursive: true });
  writeFileSync(join(mainDir, '.stim', 'state.json'), '{}');
  ensureWorkspaceStorage(mainDir);
  writeFileSync(workspaceStateFile(mainDir), '{"lastUsedAt":"2026-01-01T00:00:00Z"}');
  const exec = makeExecutor({
    worktrees: porcelain([{ path: mainDir, branch: 'main' }]),
    simctlList: simctlJson([{ udid: 'U9', name: 'stim-main', state: 'Shutdown', isAvailable: true }]),
  });
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(mainDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(exec.calls.run.some((c) => /xcrun simctl delete U9/.test(c))).toBeTruthy();
  expect(getProject(mainDir)).toBe(null);
  expect(existsSync(join(mainDir, '.stim'))).toBe(true);
  expect(existsSync(workspaceDir(mainDir))).toBe(false);
  expect(readFileSync(join(mainDir, 'keep.txt'), 'utf-8')).toBe('source file');
  expect(![...exec.calls.run, ...exec.calls.runQuiet].some((c) => /worktree remove/.test(c))).toBeTruthy();
  expect(errs.join('\n')).toMatch(/working tree stays \(it is the source checkout\)/);
  expect(readArchives().find((entry) => entry.projectRoot === mainDir)?.removedBy).toBe('worktree-remove');
});

test('action: a dirty source checkout still reclaims, without a refusal and without mentioning the dirt', async () => {
  upsertProject(mainDir, { metroPort: 8084 });
  writeFileSync(join(mainDir, 'uncommitted.txt'), 'not yet committed');
  const exec = makeExecutor({
    dirty: ' M src/app.js\n?? uncommitted.txt\n',
    worktrees: porcelain([{ path: mainDir, branch: 'main' }]),
  });
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(mainDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(getProject(mainDir)).toBe(null);
  expect(readFileSync(join(mainDir, 'uncommitted.txt'), 'utf-8')).toBe('not yet committed');
  const text = errs.join('\n');
  expect(text).not.toMatch(/Refusing/);
  expect(text).not.toMatch(/uncommitted/);
  expect(!exec.calls.runQuiet.some((c) => /status --porcelain/.test(c))).toBeTruthy();
  expect(text).toMatch(/working tree stays/);
});

test('action: --force changes nothing on the source checkout -- reclaim only, tree stays', async () => {
  upsertProject(mainDir, { metroPort: 8085 });
  writeFileSync(join(mainDir, 'keep.txt'), 'source file');
  const exec = makeExecutor({
    worktrees: porcelain([{ path: mainDir, branch: 'main' }]),
  });
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(mainDir, { force: true });
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(getProject(mainDir)).toBe(null);
  expect(readFileSync(join(mainDir, 'keep.txt'), 'utf-8')).toBe('source file');
  expect(![...exec.calls.run, ...exec.calls.runQuiet].some((c) => /worktree remove/.test(c))).toBeTruthy();
  expect(errs.join('\n')).toMatch(/working tree stays/);
});

test('action: a failed device teardown on the source checkout keeps the record and exits 1', async () => {
  upsertProject(mainDir, {
    metroPort: 8086,
    platforms: { ios: { deviceUdid: 'U7', owned: true, deviceName: 'stim-held' } },
  });
  const exec = makeExecutor({
    worktrees: porcelain([{ path: mainDir, branch: 'main' }]),
    simctlList: simctlJson([{ udid: 'U7', name: 'stim-held', state: 'Shutdown', isAvailable: true }]),
  });
  const originalRunFile = exec.runFile.bind(exec);
  exec.runFile = (file: string, args: string[] = []) => {
    if (args.join(' ') === 'simctl delete U7') throw new Error('Unable to delete');
    return originalRunFile(file, args);
  };
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(mainDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).toBe(1);
  expect(getProject(mainDir)).not.toBe(null);
  expect(errs.join('\n')).toMatch(/still tracks/);
});

test('action: source-checkout artifact deletion blocks a concurrent replacement tunnel start', async () => {
  upsertProject(mainDir, { label: 'main' });
  ensureWorkspaceStorage(mainDir);
  writeFileSync(workspaceStateFile(mainDir), '{}');
  setExecutor(
    makeExecutor({
      worktrees: porcelain([{ path: mainDir, branch: 'main' }]),
    }),
  );
  let competingStart: Promise<'started' | 'refused'> | null = null;
  const original = console.error;
  console.error = (message) => {
    if (/^\s*workspace\s+removed\s/.test(String(message))) {
      competingStart = withManagedRemoteWorktreeLock(mainDir, async () => {
        ensureWorkspaceStorage(mainDir);
        writeFileSync(workspaceStateFile(mainDir), JSON.stringify({ metroTunnel: { pid: 5252 } }));
      }).then(
        () => 'started',
        () => 'refused',
      );
    }
  };
  try {
    const run = captureAction(removeOp);
    await run(mainDir, {});
  } finally {
    console.error = original;
  }

  expect(competingStart).not.toBeNull();
  await expect(competingStart).resolves.toBe('refused');
  expect(existsSync(workspaceStateFile(mainDir))).toBe(false);
});

describe('on the source checkout, from a subfolder', () => {
  const sourceCheckout = () => {
    const mobile = join(mainDir, 'apps', 'mobile');
    const web = join(mainDir, 'apps', 'web');
    mkdirSync(join(mobile, 'src'), { recursive: true });
    mkdirSync(web, { recursive: true });
    upsertProject(mobile, { metroPort: 8085 });
    upsertProject(web, { metroPort: 8086 });
    setExecutor(makeExecutor({ worktrees: porcelain([{ path: mainDir, branch: 'main' }]) }));
    return { mobile, web };
  };

  test.each(['project folder', 'folder below the project'])(
    'reclaims only the project at or above the %s',
    async (where) => {
      const { mobile, web } = sourceCheckout();
      const run = captureAction(removeOp);
      await run(where === 'project folder' ? mobile : join(mobile, 'src'), {});

      expect(process.exitCode).not.toBe(1);
      expect(getProject(mobile)).toBe(null);
      expect(getProject(web)?.metroPort).toBe(8086);
    },
  );

  test('reclaims projects nested under that project, and treats a root spelled differently as the root', async () => {
    const { mobile, web } = sourceCheckout();
    const example = join(mobile, 'example');
    mkdirSync(example);
    upsertProject(example, { metroPort: 8087 });
    await captureAction(removeOp)(mobile, {});
    expect(getProject(example)).toBe(null);
    expect(getProject(web)?.metroPort).toBe(8086);

    await captureAction(removeOp)(join(mainDir, '..', basename(mainDir)), {});
    expect(process.exitCode).not.toBe(1);
    expect(getProject(web)).toBe(null);
  });

  test('from the checkout root still reclaims every project under it', async () => {
    const { mobile, web } = sourceCheckout();
    const run = captureAction(removeOp);
    await run(mainDir, {});

    expect(process.exitCode).not.toBe(1);
    expect(getProject(mobile)).toBe(null);
    expect(getProject(web)).toBe(null);
  });

  test('refuses from a folder with no registered project at or above it, leaving every project', async () => {
    const { mobile, web } = sourceCheckout();
    const docs = join(mainDir, 'docs');
    mkdirSync(docs);
    const run = captureAction(removeOp);
    await run(docs, {});

    expect(process.exitCode).toBe(1);
    expect(getProject(mobile)?.metroPort).toBe(8085);
    expect(getProject(web)?.metroPort).toBe(8086);
  });
});

describe('in a linked worktree, from a subfolder', () => {
  const linkedWorktree = () => {
    const mobile = join(wtDir, 'apps', 'mobile');
    const web = join(wtDir, 'apps', 'web');
    mkdirSync(join(mobile, 'src'), { recursive: true });
    mkdirSync(web, { recursive: true });
    upsertProject(mobile, { metroPort: 8085 });
    upsertProject(web, { metroPort: 8086 });
    const exec = makeExecutor({
      worktrees: porcelain([
        { path: mainDir, branch: 'main' },
        { path: wtDir, branch: 'feat-x' },
      ]),
    });
    setExecutor(exec);
    return { mobile, web, removedTree: () => exec.calls.run.some((cmd) => /worktree remove/.test(cmd)) };
  };

  test.each(['project folder', 'folder below the project'])(
    'reclaims only the project at or above the %s and leaves the tree',
    async (where) => {
      const { mobile, web, removedTree } = linkedWorktree();
      await captureAction(removeOp)(where === 'project folder' ? mobile : join(mobile, 'src'), {});

      expect(process.exitCode).not.toBe(1);
      expect(getProject(mobile)).toBe(null);
      expect(getProject(web)?.metroPort).toBe(8086);
      expect(removedTree()).toBe(false);
      expect(existsSync(wtDir)).toBe(true);
    },
  );

  test('refuses from a folder with no registered project at or above it, leaving the tree and every project', async () => {
    const { mobile, web, removedTree } = linkedWorktree();
    const docs = join(wtDir, 'docs');
    mkdirSync(docs);
    await captureAction(removeOp)(docs, {});

    expect(process.exitCode).toBe(1);
    expect(getProject(mobile)?.metroPort).toBe(8085);
    expect(getProject(web)?.metroPort).toBe(8086);
    expect(removedTree()).toBe(false);
  });

  test('a root project run from a subfolder keeps the branch ownership the later root removal needs', async () => {
    upsertProject(wtDir, { worktreeRoot: true, worktreeBranch: 'worktree-feat-x', worktreeBranchOwned: true });
    const sub = join(wtDir, 'src');
    mkdirSync(sub);
    const exec = makeExecutor({
      worktrees: porcelain([
        { path: mainDir, branch: 'main' },
        { path: wtDir, branch: 'worktree-feat-x' },
      ]),
    });
    setExecutor(exec);
    await captureAction(removeOp)(sub, {});
    expect(process.exitCode).not.toBe(1);
    expect(getProject(wtDir)?.worktreeBranchOwned).toBe(true);
    expect(exec.calls.run.some((cmd) => /worktree remove/.test(cmd))).toBe(false);

    await captureAction(removeOp)(wtDir, {});
    expect(exec.calls.run.some((cmd) => /update-ref -d .*worktree-feat-x/.test(cmd))).toBe(true);
  });

  test('a linked subfolder reclaim keeps the workspace of a nested worktree', async () => {
    const { wt, git } = realRepoWithWorktree(mainDir);
    git('git worktree add -q -b nested .worktrees/nested', wt);
    const nested = join(wt, '.worktrees', 'nested');
    const sub = join(wt, 'src');
    mkdirSync(sub);
    for (const project of [wt, nested]) {
      upsertProject(project, { metroPort: null });
      ensureWorkspaceStorage(project);
      writeFileSync(workspaceStateFile(project), '{}');
    }

    await captureAction(removeOp)(sub, {});

    expect(process.exitCode).not.toBe(1);
    expect(existsSync(workspaceStateFile(wt))).toBe(false);
    expect(getProject(nested)).not.toBeNull();
    expect(existsSync(workspaceStateFile(nested))).toBe(true);

    const output = { error: vi.fn<(line: string) => void>(), fail: vi.fn<() => void>() };
    await removeWorktreeTarget(wt, { output });
    expect(output.error).toHaveBeenCalledWith(expect.stringContaining(`it contains the worktree ${nested}`));
    expect(output.fail).toHaveBeenCalledOnce();
  });

  test('the worktree root removes the whole worktree and every project under it', async () => {
    const { mobile, web, removedTree } = linkedWorktree();
    await captureAction(removeOp)(wtDir, {});

    expect(process.exitCode).not.toBe(1);
    expect(removedTree()).toBe(true);
    expect(getProject(mobile)).toBe(null);
    expect(getProject(web)).toBe(null);
  });

  test('Windows refuses removal when the caller cwd is inside the worktree', async () => {
    const { mobile, web, removedTree } = linkedWorktree();
    upsertProject(wtDir, { worktreeRoot: true });
    const platform = process.platform;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(join(mobile, 'src'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await captureAction(removeOp)(wtDir, {});

      expect(process.exitCode).toBe(1);
      expect(errors.mock.calls.flat().join('\n')).toContain(
        `Refusing to remove ${wtDir}: Windows cannot delete a folder that is a working directory, and this command runs inside it.`,
      );
      expect(errors.mock.calls.flat().join('\n')).toContain(
        `Run it from outside the worktree with its path, in PowerShell: Set-Location -LiteralPath '${dirname(wtDir)}'; stim worktree remove '${wtDir}'`,
      );
      expect(removedTree()).toBe(false);
      expect(getProject(wtDir)?.worktreeRoot).toBe(true);
      expect(getProject(mobile)?.metroPort).toBe(8085);
      expect(getProject(web)?.metroPort).toBe(8086);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      cwd.mockRestore();
      errors.mockRestore();
    }
  });

  test('resolves a symlinked path to its real location before deciding', async () => {
    const { mobile, web, removedTree } = linkedWorktree();
    const links = canon(mkdtempSync(join(tmpdir(), 'stim-test-links-')));
    try {
      symlinkSync(join(wtDir, 'apps'), join(links, 'apps-link'));
      await captureAction(removeOp)(join(links, 'apps-link', 'mobile'), {});
      expect(process.exitCode).not.toBe(1);
      expect(getProject(mobile)).toBe(null);
      expect(getProject(web)?.metroPort).toBe(8086);
      expect(removedTree()).toBe(false);

      symlinkSync(wtDir, join(links, 'root-link'));
      await captureAction(removeOp)(join(links, 'root-link'), {});
      expect(process.exitCode).not.toBe(1);
      expect(removedTree()).toBe(true);
      expect(getProject(web)).toBe(null);
    } finally {
      rmSync(links, { recursive: true, force: true });
    }
  });
});

test('action: a registered project directory that is not a git repo gets the same environment reclaim', async () => {
  process.env.STIM_ARCHIVE_ENABLED = 'true';
  upsertProject(wtDir, {
    metroPort: 8087,
    platforms: { ios: { deviceUdid: 'U8', owned: true, deviceName: 'stim-plain' } },
  });
  writeFileSync(join(wtDir, 'keep.txt'), 'source file');
  mkdirSync(join(wtDir, '.stim'), { recursive: true });
  writeFileSync(join(wtDir, '.stim', 'state.json'), '{}');
  ensureWorkspaceStorage(wtDir);
  writeFileSync(workspaceStateFile(wtDir), '{"lastUsedAt":"2026-01-01T00:00:00Z"}');
  const exec = makeExecutor({
    worktrees: null,
    simctlList: simctlJson([{ udid: 'U8', name: 'stim-plain', state: 'Shutdown', isAvailable: true }]),
  });
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(wtDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(exec.calls.run.some((c) => /xcrun simctl delete U8/.test(c))).toBeTruthy();
  expect(getProject(wtDir)).toBe(null);
  expect(existsSync(join(wtDir, '.stim'))).toBe(true);
  expect(readFileSync(join(wtDir, 'keep.txt'), 'utf-8')).toBe('source file');
  expect(errs.join('\n')).toMatch(/working tree stays \(it is not a git repository\)/);
  expect(readArchives().find((entry) => entry.projectRoot === wtDir)?.removedBy).toBe('worktree-remove');
});

test('action: refuses when git cannot answer the status check, leaving config untouched', async () => {
  upsertProject(wtDir, { metroPort: 8082 });
  const before = getProject(wtDir);
  const exec = makeExecutor({
    dirty: null,
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  setExecutor(exec);

  const run = captureAction(removeOp);
  await run(wtDir, {});

  expect(process.exitCode).toBe(1);
  expect(getProject(wtDir)).toEqual(before);
  expect(!exec.calls.run.some((c) => /worktree remove/.test(c))).toBeTruthy();
});

test.each([
  [
    'cannot answer the dirty-path listing',
    { statusAnswers: [' M a.txt', null] },
    /could not determine git status/,
    true,
  ],
  ['cannot answer the submodule check', { staged: null }, /could not check for initialized submodules/, true],
  ['times out on the status check', { statusAnswers: [TIMED_OUT] }, /git safety check timed out/, false],
  ['times out on the submodule check', { staged: TIMED_OUT }, /git safety check timed out/, false],
])('action: refuses before any teardown when git %s', async (_probe, answers, reason, suggestsForce) => {
  upsertProject(wtDir, { platforms: { ios: { deviceUdid: 'U1', owned: true, deviceName: 'stim-x' } } });
  const before = getProject(wtDir);
  const exec = makeExecutor({
    ...answers,
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
    simctlList: simctlJson([{ udid: 'U1', name: 'stim-x', state: 'Shutdown', isAvailable: true }]),
  });
  setExecutor(exec);
  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(wtDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).toBe(1);
  expect(errs.join('\n')).toMatch(reason);
  expect(/--force/.test(errs.join('\n'))).toBe(suggestsForce);
  expect(getProject(wtDir)).toEqual(before);
  expect(exec.calls.run.some((c) => /simctl delete|worktree remove/.test(c))).toBe(false);
});

test.each([
  ['listing worktrees', { worktrees: TIMED_OUT }],
  ['reading the common git directory', { worktrees: '', commonDir: TIMED_OUT }],
])(
  'action: a registered worktree whose git times out on %s is refused, not reclaimed as a plain folder',
  async (_read, answers) => {
    upsertProject(wtDir, { platforms: { ios: { deviceUdid: 'U1', owned: true, deviceName: 'stim-x' } } });
    const before = getProject(wtDir);
    const exec = makeExecutor({
      ...answers,
      simctlList: simctlJson([{ udid: 'U1', name: 'stim-x', state: 'Shutdown', isAvailable: true }]),
    });
    setExecutor(exec);
    const errs: string[] = [];
    const original = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      const run = captureAction(removeOp);
      await run(wtDir, {});
    } finally {
      console.error = original;
    }

    expect(process.exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/git safety check timed out/);
    expect(errs.join('\n')).not.toMatch(/not a git repository/);
    expect(getProject(wtDir)).toEqual(before);
    expect(exec.calls.run.some((c) => /simctl delete|worktree remove/.test(c))).toBe(false);
  },
);

test('action: force removal keeps an owned branch that has unique commits', async () => {
  upsertProject(wtDir, {
    worktreeRoot: true,
    worktreeBranch: 'worktree-feat-x',
    worktreeBranchOwned: true,
  });
  const exec = makeExecutor({
    unpushed: 'abc123 unique work',
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'worktree-feat-x' },
    ]),
  });
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (message) => errs.push(String(message));
  try {
    const run = captureAction(removeOp);
    await run(wtDir, { force: true });
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(exec.calls.run.some((call) => /worktree remove --force/.test(call))).toBe(true);
  expect(exec.calls.run.some((call) => /branch -D/.test(call))).toBe(false);
  expect(errs.some((line) => /branch\s+kept worktree-feat-x \(it has 1 unique commit/.test(line))).toBe(true);
});

/** Pairs each area's machine for builds; `mini` drops its area and every other worker is too old to know how. */
function fakeBuildWorkers(areas: ReadonlyArray<{ machine: string }>): Array<[string, string, unknown]> {
  onTestFinished(() => void vi.restoreAllMocks());
  mkdirSync(dirname(buildMachinesFile()), { recursive: true });
  writeFileSync(
    buildMachinesFile(),
    JSON.stringify({
      version: MACHINE_CREDENTIALS_VERSION,
      machines: areas.map(({ machine }) => ({
        machine,
        transport: 'tailscale',
        address: machine,
        state: 'approved',
        requestedAt: '2026-11-01T00:00:00.000Z',
        serverKey: `${'K'.repeat(42)}A`,
        deviceId: machine,
      })),
    }),
  );
  vi.spyOn(buildMachines, 'resolveEndpoint').mockImplementation(async (credential) => ({
    url: credential.machine,
    servername: credential.machine,
    host: credential.machine,
  }));
  const asked: Array<[string, string, unknown]> = [];
  vi.spyOn(BuildConnection, 'open').mockImplementation(async (target) =>
    Object.assign(Object.create(BuildConnection.prototype), {
      request: async (method: string, params: unknown) => {
        asked.push([target.host, method, params]);
        return target.host === 'mini'
          ? { result: { dropped: true } }
          : {
              error: {
                code: 'forbidden',
                message: 'build.area.drop needs read access, which this connection does not have.',
              },
            };
      },
      close: () => {},
    }),
  );
  return asked;
}

test('action: removing a worktree drops both build and test areas and ignores a worker that refuses', async () => {
  const app = join(wtDir, 'apps/mobile');
  upsertProject(wtDir, { worktreeRoot: true });
  upsertProject(app, { platforms: {} });
  const areas = ['mini', 'studio'].map((machine) => ({
    machine,
    repo: 'wt-0123456789ab',
    checkout: wtDir,
    device: statSync(wtDir).dev,
  }));
  ensureWorkspaceStorage(app);
  writeFileSync(workspaceStateFile(app), JSON.stringify({ buildAreas: [...areas, { ...areas[0], kind: 'test' }] }));
  const asked = fakeBuildWorkers(areas);
  const exec = makeExecutor({
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  const runFile = exec.runFile;
  exec.runFile = (file, args = []) => {
    const out = runFile(file, args);
    if (args.includes('remove') && args.includes('worktree')) rmSync(wtDir, { recursive: true, force: true });
    return out;
  };
  setExecutor(exec);
  const errs: string[] = [];
  const original = console.error;
  console.error = (message) => errs.push(String(message));
  try {
    await captureAction(removeOp)(wtDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(getProject(wtDir)).toBe(null);
  expect(asked.toSorted()).toEqual([
    ['mini', 'build.area.drop', { repo: 'wt-0123456789ab' }],
    ['mini', 'build.area.drop', { repo: 'wt-0123456789ab' }],
    ['studio', 'build.area.drop', { repo: 'wt-0123456789ab' }],
  ]);
  expect(errs.filter((line) => /(build|test) area/.test(line))).toEqual([
    expect.stringMatching(/dropped its build area on mini/),
    expect.stringMatching(/dropped its test area on mini/),
  ]);
});

test('action: a branch deletion failure keeps ownership state and exits unsuccessfully', async () => {
  upsertProject(wtDir, {
    worktreeRoot: true,
    worktreeBranch: 'worktree-feat-x',
    worktreeBranchOwned: true,
    worktreeMainRoot: mainDir,
  });
  const exec = makeExecutor({
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'worktree-feat-x' },
    ]),
    branchDeleteError: 'branch is locked',
  });
  setExecutor(exec);

  const run = captureAction(removeOp);
  await run(wtDir, {});

  expect(process.exitCode).toBe(1);
  expect(getProject(wtDir)).toMatchObject({
    worktreeBranch: 'worktree-feat-x',
    worktreeBranchOwned: true,
    worktreeRemovalComplete: true,
    worktreePendingBranchSha: 'abc123',
  });

  rmSync(wtDir, { recursive: true, force: true });
  process.exitCode = 0;
  const changedExec = makeExecutor({ refSha: 'def456' });
  const changedRunFileQuiet = changedExec.runFileQuiet.bind(changedExec);
  changedExec.runFileQuiet = (file, args = []) => {
    if (/rev-parse --verify --quiet/.test([file, ...args].join(' '))) return 'def456';
    return changedRunFileQuiet(file, args);
  };
  setExecutor(changedExec);

  await run(wtDir, {});

  expect(process.exitCode).toBe(1);
  expect(changedExec.calls.run.some((call) => /branch -D/.test(call))).toBe(false);
  expect(getProject(wtDir)).not.toBe(null);

  process.exitCode = 0;
  const retryExec = makeExecutor({ refSha: 'abc123' });
  const originalRunFileQuiet = retryExec.runFileQuiet.bind(retryExec);
  retryExec.runFileQuiet = (file, args = []) => {
    if (/rev-parse --verify --quiet/.test([file, ...args].join(' '))) return 'abc123';
    return originalRunFileQuiet(file, args);
  };
  setExecutor(retryExec);

  await run(wtDir, {});

  expect(process.exitCode).not.toBe(1);
  expect(retryExec.calls.run.some((call) => /update-ref -d refs\/heads\/worktree-feat-x abc123/.test(call))).toBe(true);
  expect(getProject(wtDir)).toBe(null);
});

test('action: removing a deleted worktree drops the record of its project and the projects inside it, and its build area where the volume is proven', async () => {
  const app = join(wtDir, 'apps/mobile');
  upsertProject(wtDir, { worktreeRoot: true });
  upsertProject(app, { platforms: {} });
  ensureWorkspaceStorage(app);
  const area = { machine: 'mini', repo: 'wt-0123456789ab', checkout: wtDir, device: statSync(wtDir).dev };
  const unproven = { machine: 'studio', repo: 'wt-0123456789ab', checkout: wtDir };
  writeFileSync(workspaceStateFile(app), JSON.stringify({ buildAreas: [area, unproven] }));
  const asked = fakeBuildWorkers([area, unproven]);
  rmSync(wtDir, { recursive: true, force: true });
  setExecutor(makeExecutor({ worktrees: porcelain([{ path: mainDir, branch: 'main' }]) }));

  await captureAction(removeOp)(wtDir, {});

  expect(process.exitCode).not.toBe(1);
  expect(getProject(wtDir)).toBe(null);
  expect(getProject(app)).toBe(null);
  expect(existsSync(workspaceDir(app))).toBe(false);
  expect(asked).toEqual([['mini', 'build.area.drop', { repo: 'wt-0123456789ab' }]]);
});

test('action: removing a deleted folder registered under a symlink alias reclaims its entry', async () => {
  const alias = join(tmpHome, 'alias');
  symlinkSync(wtDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const missing = join(alias, 'missing');
  upsertProject(missing, { platforms: {} });
  ensureWorkspaceStorage(missing);
  setExecutor(makeExecutor());

  await captureAction(removeOp)(missing, {});

  expect(process.exitCode).not.toBe(1);
  expect(getProject(missing)).toBe(null);
  expect(existsSync(workspaceDir(missing))).toBe(false);
});

test.skipIf(process.platform === 'win32')(
  'action: removing a worktree whose volume is not mounted keeps its record and says why',
  async () => {
    const unmounted = '/Volumes/StimTestVolumeThatDoesNotExist/wt';
    upsertProject(unmounted, { platforms: {} });
    const errs: string[] = [];
    const original = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      await captureAction(removeOp)(unmounted, {});
    } finally {
      console.error = original;
    }

    expect(process.exitCode).toBe(1);
    expect(getProject(unmounted)).not.toBe(null);
    expect(errs.join('\n')).toMatch(/volume \/Volumes\/StimTestVolumeThatDoesNotExist is not mounted/);
  },
);

test('removing a deleted worktree for the automatic sweep leaves its record to the sweep', async () => {
  upsertProject(wtDir, { worktreeRoot: true });
  rmSync(wtDir, { recursive: true, force: true });
  setExecutor(makeExecutor({ worktrees: porcelain([{ path: mainDir, branch: 'main' }]) }));
  const output = { error: () => {}, fail: () => {} };

  await removeWorktreeTarget(wtDir, { linkedOnly: true, output });

  expect(getProject(wtDir)).not.toBe(null);
});

test('action: removing a deleted folder prunes its git entry and deletes the branch Stim created for it', async () => {
  upsertProject(wtDir, {
    worktreeRoot: true,
    worktreeBranch: 'worktree-feat-x',
    worktreeBranchOwned: true,
    worktreeMainRoot: mainDir,
  });
  rmSync(wtDir, { recursive: true, force: true });
  const adminDir = join(mainDir, '.git', 'worktrees', 'feat');
  mkdirSync(adminDir, { recursive: true });
  writeFileSync(join(adminDir, 'gitdir'), `${join(wtDir, '.git')}\n`);
  const head = 'a'.repeat(40);
  const mainOnly = porcelain([{ path: mainDir, branch: 'main' }]);
  const withDeleted = `${mainOnly}\nworktree ${wtDir}\nHEAD ${head}\nbranch refs/heads/worktree-feat-x\nprunable gitdir file points to non-existent location\n`;
  const exec = makeExecutor({ worktrees: withDeleted, refSha: head });
  const runFileQuiet = exec.runFileQuiet.bind(exec);
  exec.runFileQuiet = (file, args = []) => {
    const cmd = [file, ...args].join(' ');
    if (/worktree list --porcelain/.test(cmd))
      return exec.calls.run.some((call) => /worktree remove/.test(call)) ? mainOnly : withDeleted;
    if (/rev-parse --path-format=absolute --git-common-dir/.test(cmd) || /rev-parse --git-common-dir/.test(cmd))
      return join(mainDir, '.git');
    if (/rev-parse --verify --quiet/.test(cmd)) return head;
    if (/log -g --format=%H HEAD/.test(cmd)) return head;
    if (/rev-list -1 /.test(cmd)) return '';
    return runFileQuiet(file, args);
  };
  setExecutor(exec);

  await captureAction(removeOp)(wtDir, {});

  expect(process.exitCode).not.toBe(1);
  expect(exec.calls.run.some((call) => call.endsWith(`worktree remove -- ${wtDir}`))).toBe(true);
  expect(exec.calls.run.some((call) => /worktree remove --force/.test(call))).toBe(false);
  expect(exec.calls.run.some((call) => /worktree prune/.test(call))).toBe(false);
  expect(exec.calls.run.some((call) => new RegExp(`update-ref -d refs/heads/worktree-feat-x ${head}`).test(call))).toBe(
    true,
  );
  expect(getProject(wtDir)).toBe(null);
});

test('action: a timed-out worktree list after removal keeps the branch and the retry state', async () => {
  upsertProject(wtDir, {
    worktreeRoot: true,
    worktreeBranch: 'worktree-feat-x',
    worktreeBranchOwned: true,
    worktreeMainRoot: mainDir,
  });
  const exec = makeExecutor({
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'worktree-feat-x' },
    ]),
  });
  const runFileQuiet = exec.runFileQuiet.bind(exec);
  exec.runFileQuiet = (file, args = []) =>
    /worktree list --porcelain/.test([file, ...args].join(' ')) && exec.calls.run.some((c) => /worktree remove/.test(c))
      ? TIMED_OUT
      : runFileQuiet(file, args);
  setExecutor(exec);
  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    await captureAction(removeOp)(wtDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).toBe(1);
  expect(exec.calls.run.some((c) => /update-ref -d/.test(c))).toBe(false);
  expect(errs.join('\n')).toMatch(/kept worktree-feat-x/);
  expect(getProject(wtDir)).toMatchObject({ worktreeRemovalComplete: true, worktreePendingBranchSha: 'abc123' });
});

test('action: a HEAD read that times out after reclaim still reports what was released', async () => {
  upsertProject(wtDir, { platforms: { ios: { deviceUdid: 'U1', owned: true, deviceName: 'stim-x' } } });
  const exec = makeExecutor({
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
    simctlList: simctlJson([{ udid: 'U1', name: 'stim-x', state: 'Shutdown', isAvailable: true }]),
  });
  const runFile = exec.runFile.bind(exec);
  exec.runFile = (file, args = []) => {
    if (/rev-parse --verify/.test([file, ...args].join(' ')) && exec.calls.run.some((c) => /simctl delete/.test(c))) {
      throw Object.assign(new Error('Command timed out after 60000ms'), { code: 'ETIMEDOUT' });
    }
    return runFile(file, args);
  };
  setExecutor(exec);
  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    await captureAction(removeOp)(wtDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).toBe(1);
  expect(errs.join('\n')).toMatch(/git safety check timed out/);
  expect(errs.join('\n')).toMatch(/device/);
  expect(exec.calls.run.some((c) => /worktree remove/.test(c))).toBe(false);
});

test('action: pending cleanup keeps a branch that another worktree checks out', async () => {
  upsertProject(wtDir, {
    worktreeRoot: true,
    worktreeBranch: 'worktree-feat-x',
    worktreeBranchOwned: true,
    worktreeMainRoot: mainDir,
    worktreeRemovalComplete: true,
    worktreePendingBranchSha: 'abc123',
  });
  rmSync(wtDir, { recursive: true, force: true });
  const exec = makeExecutor({
    worktrees: porcelain([{ path: mainDir, branch: 'worktree-feat-x' }]),
  });
  const originalRunFileQuiet = exec.runFileQuiet.bind(exec);
  exec.runFileQuiet = (file, args = []) => {
    if (/rev-parse --verify --quiet/.test([file, ...args].join(' '))) return 'abc123';
    return originalRunFileQuiet(file, args);
  };
  setExecutor(exec);

  const run = captureAction(removeOp);
  await run(wtDir, {});

  expect(process.exitCode).toBe(1);
  expect(exec.calls.run.some((call) => /update-ref -d/.test(call))).toBe(false);
  expect(getProject(wtDir)).not.toBe(null);
});

test('action: a tunnel record with no claim is cleared without signalling its pid and does not block worktree removal', async () => {
  const child = liveUnrelatedProcess();
  upsertProject(wtDir, { label: 'feature' });
  writeManagedTunnel(wtDir, child.pid!);
  const exec = makeExecutor({
    dirty: '',
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  setExecutor(exec);

  const run = captureAction(removeOp);
  await run(wtDir, {});

  expect(process.exitCode).not.toBe(1);
  expect(getProject(wtDir)).toBeNull();
  expect(exec.calls.run.some((call) => /worktree remove/.test(call))).toBe(true);
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBeNull();
});

test('action: a missing recorded tunnel does not block normal worktree removal', async () => {
  upsertProject(wtDir, { label: 'feature' });
  writeManagedTunnel(wtDir, 99_999_999);
  const exec = makeExecutor({
    dirty: '',
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  setExecutor(exec);

  const run = captureAction(removeOp);
  await run(wtDir, {});

  expect(process.exitCode).not.toBe(1);
  expect(getProject(wtDir)).toBeNull();
  expect(existsSync(workspaceDir(wtDir))).toBe(false);
  expect(exec.calls.run.some((call) => /worktree remove/.test(call))).toBe(true);
});

function linkedWorktreeExecutor() {
  return makeExecutor({
    dirty: '',
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
}

async function removeWhileHeld(details: Record<string, string>, releaseOn: RegExp | null) {
  upsertProject(wtDir, { label: 'feature' });
  ensureWorkspaceStorage(wtDir);
  const exec = linkedWorktreeExecutor();
  setExecutor(exec);
  let release!: () => void;
  const released = new Promise<void>((done) => {
    release = done;
  });
  let acquired!: () => void;
  const held = new Promise<void>((done) => {
    acquired = done;
  });
  const holder = withWorkspaceProcessLock(
    workspaceDir(wtDir),
    NATIVE_RUN_LOCK,
    async () => {
      acquired();
      await released;
    },
    { external: true, waitMs: 0, details },
  );
  await held;
  const errs: string[] = [];
  const original = console.error;
  console.error = (message) => {
    errs.push(String(message));
    if (releaseOn?.test(String(message))) release();
  };
  try {
    await captureAction(removeOp)(wtDir, {});
  } finally {
    console.error = original;
    release();
    await holder;
  }
  return { exec, text: errs.join('\n') };
}

test('action: removal waits for a background pass that holds the native-run lock, then removes the worktree', async () => {
  const { exec, text } = await removeWhileHeld(
    { purpose: 'fingerprint evaluation' },
    /waiting for Stim's fingerprint evaluation \(pid \d+/,
  );

  expect(text).toMatch(/waiting for Stim's fingerprint evaluation/);
  expect(process.exitCode).not.toBe(1);
  expect(getProject(wtDir)).toBeNull();
  expect(exec.calls.run.some((call) => /worktree remove/.test(call))).toBe(true);
});

test.each([
  ['a command run', { command: 'ios', platform: 'ios' }, /`stim ios` \(pid \d+.*\) holds its native-run\.lock/],
  ['a claim with no purpose', {}, /another Stim run \(pid \d+.*\) holds its native-run\.lock/],
])('action: removal refuses at once while %s holds the native-run lock, naming it', async (_, details, reason) => {
  const { exec, text } = await removeWhileHeld(details, null);

  expect(text).not.toMatch(/waiting for/);
  expect(text).toMatch(reason);
  expect(getProject(wtDir)).not.toBeNull();
  expect(exec.calls.run.some((call) => /worktree remove/.test(call))).toBe(false);
});

test('action: a retained EAS session prevents generic worktree removal', async () => {
  upsertProject(wtDir, { label: 'feature' });
  writeRemoteSession(wtDir, 'drs_retained');
  const exec = makeExecutor({
    dirty: '',
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (message) => errs.push(String(message));
  try {
    const run = captureAction(removeOp);
    await run(wtDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).toBe(1);
  expect(getProject(wtDir)).not.toBeNull();
  expect(existsSync(workspaceStateFile(wtDir))).toBe(true);
  expect(exec.calls.run.some((call) => /worktree remove/.test(call))).toBe(false);
  expect(errs.join('\n')).toContain('eas simulator:stop --id drs_retained');
});

test('action: reclaims a nested monorepo app-dir project registered under the worktree root, not just the root itself', async () => {
  const nestedDir = join(wtDir, 'apps', 'mobile');
  upsertProject(wtDir, { metroPort: null, worktreeRoot: true });
  upsertProject(nestedDir, { metroPort: 8085, platforms: { ios: { deviceUdid: 'UDID-1' } } });
  const exec = makeExecutor({
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  setExecutor(exec);

  const run = captureAction(removeOp);
  await run(wtDir, {});

  expect(process.exitCode).not.toBe(1);
  expect(getProject(wtDir)).toBe(null);
  expect(getProject(nestedDir)).toBe(null);
});

test('action: a concurrent tunnel start cannot publish a replacement during worktree removal', async () => {
  upsertProject(wtDir, { metroPort: 8092 });
  ensureWorkspaceStorage(wtDir);
  writeFileSync(workspaceStateFile(wtDir), '{}');
  const exec = makeExecutor({
    dirty: '',
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  let competingStart: Promise<'started' | 'refused'> | null = null;
  const originalRunFile = exec.runFile.bind(exec);
  exec.runFile = (file, args = []) => {
    if (/worktree remove/.test([file, ...args].join(' '))) {
      competingStart = withManagedRemoteWorktreeLock(wtDir, async () => {
        ensureWorkspaceStorage(wtDir);
        writeFileSync(workspaceStateFile(wtDir), JSON.stringify({ metroTunnel: { pid: 5252 } }));
      }).then(
        () => 'started',
        () => 'refused',
      );
    }
    return originalRunFile(file, args);
  };
  setExecutor(exec);

  const run = captureAction(removeOp);
  await run(wtDir, {});

  expect(competingStart).not.toBeNull();
  await expect(competingStart).resolves.toBe('refused');
  expect(existsSync(workspaceStateFile(wtDir))).toBe(false);
});

test('action: an unregistered nested remote start cannot bypass the worktree removal lock', async () => {
  const nestedDir = join(wtDir, 'apps', 'new-mobile');
  mkdirSync(nestedDir, { recursive: true });
  writeFileSync(join(nestedDir, 'package.json'), JSON.stringify({ name: 'new-mobile' }));
  upsertProject(wtDir, { metroPort: null, worktreeRoot: true });
  const exec = makeExecutor({
    dirty: '',
    worktrees: porcelain([
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
  });
  const originalRunFileQuiet = exec.runFileQuiet.bind(exec);
  exec.runFileQuiet = (file, args = []) => {
    if ([file, ...args].join(' ').includes('rev-parse --show-toplevel')) return wtDir;
    return originalRunFileQuiet(file, args);
  };
  let nestedStart: Promise<void> | null = null;
  const originalRunFile = exec.runFile.bind(exec);
  const originalExit = process.exit;
  exec.runFile = (file, args = []) => {
    if (/worktree remove/.test([file, ...args].join(' '))) {
      const originalCwd = process.cwd();
      process.chdir(nestedDir);
      try {
        const runStart = captureStartAction({
          ensureTunnel: async () => ({
            op: 'error',
            code: 'STIM_REMOTE_METRO_UNREACHABLE',
            message: 'a start that bypassed the removal lock asked stimd for a tunnel',
          }),
        });
        nestedStart = Promise.resolve(runStart({ remote: true, wait: '1', json: true })).catch(() => {});
      } finally {
        process.chdir(originalCwd);
      }
    }
    return originalRunFile(file, args);
  };
  process.exit = asProcessExit(() => {});
  setExecutor(exec);

  try {
    const run = captureAction(removeOp);
    await run(wtDir, {});
    expect(nestedStart).not.toBeNull();
    await nestedStart;
  } finally {
    process.exit = originalExit;
  }

  expect(getProject(nestedDir)).toBeNull();
  expect(existsSync(workspaceStateFile(nestedDir))).toBe(false);
  await expect(withManagedRemoteWorktreeLock(wtDir, async () => 'released')).resolves.toBe('released');
});

test('against a real repo: source checkout reclaim keeps live nested worktree workspaces and reclaims a reused path', async () => {
  resetExecutor();
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-main-')));
  const repo = join(base, 'repo');
  const errs: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  try {
    mkdirSync(repo, { recursive: true });
    const git = (cmd: string) => execSync(cmd, { cwd: repo, encoding: 'utf-8', timeout: 15_000 });
    git('git init -q');
    git('git config user.email test@example.com');
    git('git config user.name test');
    writeFileSync(join(repo, 'package.json'), '{}');
    git('git add -A');
    git('git commit -q -m init');
    writeFileSync(join(repo, 'marker.txt'), 'still here');

    git('git worktree add -q -b nested .worktrees/nested');
    git('git worktree add -q -b stale apps/reused');
    const linked = join(repo, '.worktrees', 'nested');
    const reused = join(repo, 'apps', 'reused');
    rmSync(reused, { recursive: true, force: true });
    const sourceProjects = [repo, join(repo, 'apps', 'mobile'), reused];
    const linkedProjects = [linked, join(linked, 'apps', 'mobile')];
    for (const project of [...sourceProjects, ...linkedProjects]) {
      mkdirSync(project, { recursive: true });
      upsertProject(project, { metroPort: null });
      ensureWorkspaceStorage(project);
      writeFileSync(workspaceStateFile(project), '{}');
    }
    mkdirSync(join(repo, '.stim', 'logs'), { recursive: true });
    writeFileSync(join(repo, '.stim', 'state.json'), '{}');

    console.error = (m) => errs.push(String(m));
    console.log = () => {};
    const run = captureAction(removeOp);
    await run(repo, {});
    console.error = originalError;
    console.log = originalLog;

    expect(process.exitCode).not.toBe(1);
    expect(readFileSync(join(repo, 'package.json'), 'utf-8')).toBe('{}');
    expect(readFileSync(join(repo, 'marker.txt'), 'utf-8')).toBe('still here');
    expect(
      execSync('git rev-parse --is-inside-work-tree', { cwd: repo, encoding: 'utf-8', timeout: 15_000 }).trim(),
    ).toBe('true');
    expect(existsSync(join(repo, '.stim'))).toBe(true);
    for (const project of sourceProjects) {
      expect(getProject(project)).toBeNull();
      expect(existsSync(workspaceStateFile(project))).toBe(false);
    }
    for (const project of linkedProjects) {
      expect(getProject(project)).not.toBeNull();
      expect(existsSync(workspaceStateFile(project))).toBe(true);
    }
    expect(errs.join('\n')).toMatch(/working tree stays \(it is the source checkout\)/);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    process.exitCode = 0;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

function realRepoWithWorktree(base: string) {
  const repo = join(base, 'repo');
  const remote = join(base, 'remote.git');
  mkdirSync(repo, { recursive: true });
  const git = (cmd: string, cwd = repo) => execSync(cmd, { cwd, encoding: 'utf-8', timeout: 15_000 });
  git(`git init -q --bare "${remote}"`, base);
  git('git init -q');
  git('git config user.email test@example.com');
  git('git config user.name test');
  git(`git remote add origin "${remote}"`);
  writeFileSync(join(repo, 'package.json'), '{}');
  git('git add -A');
  git('git commit -q -m init');
  git('git push -q -u origin HEAD');
  const wt = join(base, 'wt');
  git(`git worktree add -q "${wt}" -b feat-x`);
  return { repo, wt, git };
}

function realGitFakeSimctl(simctlList: string) {
  resetExecutor();
  const real = getExecutor();
  const deleted: string[] = [];
  const fake = (cmd: string) => {
    if (/simctl list/.test(cmd)) return simctlList;
    const deletion = cmd.match(/simctl delete (\S+)/);
    if (deletion) deleted.push(deletion[1] ?? '');
    return '';
  };
  const exec = {
    runFile(file: string, args: string[] = [], opts: Parameters<typeof real.runFile>[2] = { timeoutMs: 60_000 }) {
      return file === 'git' ? real.runFile(file, args, opts) : fake([file, ...args].join(' '));
    },
    runFileQuiet(file: string, args: string[] = [], opts: Parameters<typeof real.runFile>[2] = { timeoutMs: 60_000 }) {
      return file === 'git' ? real.runFileQuiet(file, args, opts) : fake([file, ...args].join(' '));
    },
    spawn() {
      throw new Error('unexpected spawn');
    },
    findExecutable: () => null,
  };
  setExecutor(exec);
  return { deleted };
}

test.each([
  {
    name: 'an unattributed lock, run from outside',
    reason: 'on a usb disk',
    from: 'base',
    refusal: 'git has it locked (on a usb disk).',
    unlock: 'source',
  },
  {
    name: "a Claude Code session's lock, run from the worktree root",
    reason: 'claude session 7f3e-1 (pid 4242 start Mon Dec  1 10:00:00 2026)',
    from: 'root',
    refusal: 'Claude Code session 7f3e-1 (pid 4242) has it locked while it works there.',
    unlock: 'target',
  },
  {
    name: 'a lock with no reason, run from a subfolder',
    reason: null,
    from: 'subfolder',
    refusal: 'git has it locked.',
    unlock: 'target',
  },
  {
    name: "a Claude Code session's lock, run from a repository nested in the worktree",
    reason: 'claude session 7f3e-1 (pid 4242)',
    from: 'nested',
    refusal: 'Claude Code session 7f3e-1 (pid 4242) has it locked while it works there.',
    unlock: 'source',
  },
  {
    name: "a Claude Code subagent's lock, run from outside",
    reason: 'claude agent a1b2 (pid 77)',
    from: 'base',
    refusal: 'Claude Code agent a1b2 (pid 77) has it locked while it works there.',
    unlock: 'source',
  },
])(
  'against a real repo: $name is refused before its owned sim is torn down, even with --force, and the printed unlock clears only its lock',
  async ({ reason, from, refusal, unlock }) => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim test remove (locked) ')));
    const errs: string[] = [];
    const originalError = console.error;
    const originalCwd = process.cwd();
    try {
      const { repo, wt, git } = realRepoWithWorktree(base);
      git(reason === null ? `git worktree lock "${wt}"` : `git worktree lock --reason "${reason}" "${wt}"`);
      upsertProject(wt, { platforms: { ios: { deviceUdid: 'U1', owned: true, deviceName: 'stim-x' } } });
      const sims = realGitFakeSimctl(
        simctlJson([{ udid: 'U1', name: 'stim-x', state: 'Shutdown', isAvailable: true }]),
      );
      mkdirSync(join(wt, 'sub'));
      git('git init -q nested', wt);
      const cwd = from === 'base' ? base : from === 'root' ? wt : join(wt, from === 'subfolder' ? 'sub' : 'nested');
      process.chdir(cwd);

      console.error = (m) => errs.push(String(m));
      const run = captureAction(removeOp);
      await run(wt, { force: true });
      console.error = originalError;
      process.chdir(originalCwd);

      expect(process.exitCode).toBe(1);
      expect(sims.deleted).toEqual([]);
      expect(existsSync(wt)).toBe(true);
      expect(getProject(wt)?.platforms?.ios).toMatchObject({ deviceUdid: 'U1', owned: true });
      const printed = errs.join('\n');
      expect(printed).toContain(refusal);
      const command =
        unlock === 'source'
          ? `git -C ${quoted(repo)} worktree unlock ${quoted(wt)}`
          : `git worktree unlock ${quoted(wt)}`;
      expect(printed).toContain(command);
      const other = join(base, 'other');
      git(`git worktree add -q "${other}" -b other`);
      git(`git worktree lock "${other}"`);
      git(command, other);
      const locked = git('git worktree list --porcelain')
        .split('\n\n')
        .filter((block) => block.includes('\nlocked'))
        .map((block) => block.split('\n')[0]);
      expect(locked).toEqual([`worktree ${other.replaceAll('\\', '/')}`]);
    } finally {
      console.error = originalError;
      process.chdir(originalCwd);
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

function worktreeWithIgnoredTrees(base: string) {
  const made = realRepoWithWorktree(base);
  const { wt, git } = made;
  writeFileSync(join(wt, '.gitignore'), 'node_modules/\nios/Pods/\nlinked\n');
  mkdirSync(join(wt, 'ios'));
  writeFileSync(join(wt, 'ios', 'Podfile'), "platform :ios, '15.1'");
  git('git add .gitignore ios/Podfile', wt);
  git('git commit -q -m ignore', wt);
  git('git push -q -u origin feat-x', wt);
  mkdirSync(join(wt, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(wt, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;');
  mkdirSync(join(wt, 'ios', 'Pods', 'Foo'), { recursive: true });
  writeFileSync(join(wt, 'ios', 'Pods', 'Foo', 'a.h'), '#pragma once');
  const outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'outside the worktree');
  symlinkSync(outside, join(wt, 'linked'));
  return { ...made, outside };
}

test.skipIf(process.platform === 'win32')(
  'against a real repo: removal moves the ignored directories into the Stim trash, git removes the rest and a background rm empties the trash',
  async () => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-trash-')));
    const errs: string[] = [];
    const outs: string[] = [];
    const originalError = console.error;
    const originalLog = console.log;
    try {
      const { wt, outside, git } = worktreeWithIgnoredTrees(base);
      realGitFakeSimctl('{"devices":{}}');
      const exec = getExecutor();
      resetExecutor();
      const real = getExecutor();
      setExecutor({ ...exec, spawn: real.spawn.bind(real) });

      console.error = (m) => errs.push(String(m));
      console.log = (m) => outs.push(String(m));
      await captureAction(removeOp)(wt, {});
      console.error = originalError;
      console.log = originalLog;

      expect(process.exitCode).not.toBe(1);
      expect(outs).toEqual([]);
      expect(existsSync(wt)).toBe(false);
      expect(git('git worktree list --porcelain')).not.toContain(wt);
      expect(git('git status --porcelain')).toBe('');
      expect(readFileSync(join(outside, 'keep.txt'), 'utf-8')).toBe('outside the worktree');
      expect(errs.join('\n')).toMatch(
        /(deleting 2 ignored directories in the background|deleted 2 ignored directories)/,
      );
      const deadline = Date.now() + 20_000;
      while (readdirSync(join(tmpHome, 'trash')).length && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 100));
      expect(readdirSync(join(tmpHome, 'trash'))).toEqual([]);
    } finally {
      console.error = originalError;
      console.log = originalLog;
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === 'win32')(
  'against a real repo: when git worktree remove fails, the ignored directories move back into the worktree',
  async () => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-trash-back-')));
    const errs: string[] = [];
    const originalError = console.error;
    try {
      const { wt } = worktreeWithIgnoredTrees(base);
      realGitFakeSimctl('{"devices":{}}');
      const exec = getExecutor();
      setExecutor({
        ...exec,
        runFile(...params: Parameters<typeof exec.runFile>) {
          const [file, args = []] = params;
          if (file === 'git' && args.includes('worktree') && args.includes('remove'))
            throw new Error('fatal: simulated');
          return exec.runFile(...params);
        },
      });

      console.error = (m) => errs.push(String(m));
      await captureAction(removeOp)(wt, {});
      console.error = originalError;

      expect(process.exitCode).toBe(1);
      expect(errs.join('\n')).toMatch(/git worktree remove failed: fatal: simulated/);
      expect(readFileSync(join(wt, 'node_modules', 'pkg', 'index.js'), 'utf-8')).toBe('module.exports = 1;');
      expect(readFileSync(join(wt, 'ios', 'Pods', 'Foo', 'a.h'), 'utf-8')).toBe('#pragma once');
      expect(readdirSync(join(tmpHome, 'trash'))).toEqual([]);
    } finally {
      console.error = originalError;
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === 'win32')(
  'against a real repo: when git worktree remove fails and a directory cannot move back, the command names it and the trash entry',
  async () => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-trash-stuck-')));
    const errs: string[] = [];
    const originalError = console.error;
    try {
      const { wt } = worktreeWithIgnoredTrees(base);
      realGitFakeSimctl('{"devices":{}}');
      const exec = getExecutor();
      setExecutor({
        ...exec,
        runFile(...params: Parameters<typeof exec.runFile>) {
          const [file, args = []] = params;
          if (file === 'git' && args.includes('worktree') && args.includes('remove')) {
            mkdirSync(join(wt, 'node_modules'));
            throw new Error('fatal: simulated');
          }
          return exec.runFile(...params);
        },
      });

      console.error = (m) => errs.push(String(m));
      await captureAction(removeOp)(wt, {});
      console.error = originalError;

      const [entry] = readdirSync(join(tmpHome, 'trash'));
      expect(process.exitCode).toBe(1);
      expect(errs.join('\n')).toContain(
        `Could not move node_modules back into ${wt}; it stays in ${join(tmpHome, 'trash', entry ?? '')}, which stim gc keeps while ${wt} exists.`,
      );
      expect(readFileSync(join(wt, 'ios', 'Pods', 'Foo', 'a.h'), 'utf-8')).toBe('#pragma once');
      expect(readdirSync(join(tmpHome, 'trash', entry ?? '', 'entries'))).toHaveLength(1);
    } finally {
      console.error = originalError;
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

const launchAgentPlist = (label: string, script: string, marked: boolean) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/bin/node</string>
		<string>${script}</string>
	</array>${marked ? '\n\t<key>StimService</key>\n\t<dict>\n\t\t<key>Managed</key>\n\t\t<true/>\n\t</dict>' : ''}
</dict>
</plist>
`;

const systemdUnit = (
  label: string,
  script: string,
  managed: boolean,
) => `# Written by \`stim service install\`; change it with \`stim service\`.
[Unit]
Description=stim-server (${label})

[Service]
ExecStart="/usr/bin/node" "${script}" "--port" "7787"
Environment="STIM_SERVICE_LABEL=${label}"
Restart=always
${managed ? '\n[X-Stim]\nManaged=true\n' : ''}
[Install]
WantedBy=default.target
`;

describe('stim service guard for systemd user units', () => {
  const identity = (path: string) => path;
  test.each([
    {
      name: 'a unit stim-server installed that runs a script inside the folder',
      managed: true,
      script: '/w/a b/server.mjs',
      found: true,
    },
    { name: 'a unit stim-server did not install', managed: false, script: '/w/a b/server.mjs', found: false },
    { name: 'a unit that runs from another folder', managed: true, script: '/elsewhere/server.mjs', found: false },
  ])('$name', ({ managed, script, found }) => {
    const units = mkdtempSync(join(tmpdir(), 'stim-test-units-'));
    try {
      writeFileSync(join(units, 'dev.stim.server.service'), systemdUnit('dev.stim.server', script, managed));
      const use = serviceRunningFrom('/w/a b', identity, '/nonexistent', units, 'linux');
      expect(use).toEqual(
        found ? { label: 'dev.stim.server', plist: join(units, 'dev.stim.server.service'), argument: script } : null,
      );
    } finally {
      rmSync(units, { recursive: true, force: true });
    }
  });

  test('a Stim unit whose ExecStart cannot be read blocks removal with no argument', () => {
    const units = mkdtempSync(join(tmpdir(), 'stim-test-units-'));
    try {
      writeFileSync(
        join(units, 'dev.stim.server.service'),
        systemdUnit('dev.stim.server', '/w/server.mjs', true).replace(/^ExecStart=.*$/m, 'ExecStart="/usr/bin/node'),
      );
      expect(serviceRunningFrom('/w', identity, '/nonexistent', units, 'linux')).toMatchObject({ argument: null });
    } finally {
      rmSync(units, { recursive: true, force: true });
    }
  });
});

test.skipIf(process.platform !== 'linux')(
  'against a real repo: a systemd unit stim-server installed refuses removal of the checkout it runs, even with --force',
  async () => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-unit-')));
    const errs: string[] = [];
    const originalError = console.error;
    vi.stubEnv('HOME', base);
    try {
      const { wt } = realRepoWithWorktree(base);
      const units = join(base, '.config', 'systemd', 'user');
      mkdirSync(units, { recursive: true });
      writeFileSync(
        join(units, 'dev.stim.server.service'),
        systemdUnit('dev.stim.server', join(wt, 'server.mjs'), true),
      );
      console.error = (m) => errs.push(String(m));
      const run = captureAction(removeOp);
      await run(wt, { force: true });
      console.error = originalError;
      expect(existsSync(wt)).toBe(true);
      expect(process.exitCode).toBe(1);
      expect(errs.join('\n')).toContain('STIM_WORKTREE_SERVICE');
    } finally {
      console.error = originalError;
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

describe.skipIf(process.platform !== 'darwin')('stim service guard', () => {
  test.each([
    { name: 'a stim service script inside the worktree refuses removal, even with --force', marked: true },
    { name: 'a LaunchAgent that stim-server did not install does not block removal', marked: false },
  ])(
    'against a real repo: $name',
    async ({ marked }) => {
      const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-service-')));
      const errs: string[] = [];
      const originalError = console.error;
      vi.stubEnv('HOME', base);
      try {
        const { wt } = realRepoWithWorktree(base);
        const agents = join(base, 'Library', 'LaunchAgents');
        mkdirSync(agents, { recursive: true });
        writeFileSync(
          join(agents, 'dev.stim.server.plist'),
          launchAgentPlist('dev.stim.server', join(wt, 'server.mjs'), marked),
        );

        console.error = (m) => errs.push(String(m));
        const run = captureAction(removeOp);
        await run(wt, { force: true });
        console.error = originalError;

        expect(existsSync(wt)).toBe(marked);
        expect(process.exitCode === 1).toBe(marked);
        expect(errs.join('\n').includes('STIM_WORKTREE_SERVICE')).toBe(marked);
      } finally {
        console.error = originalError;
        vi.unstubAllEnvs();
        rmSync(base, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

test.each(['submodule add', 'embedded repository'] as const)(
  'against a real repo: a worktree with an initialized submodule (%s) is refused before its owned sim is torn down',
  async (layout) => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-submodule-')));
    const errs: string[] = [];
    const originalError = console.error;
    try {
      const { wt, git } = realRepoWithWorktree(base);
      const sub = layout === 'submodule add' ? join(base, 'sub') : join(wt, 'sub');
      mkdirSync(sub);
      git('git init -q', sub);
      git('git -c user.email=t@e.com -c user.name=t commit -q --allow-empty -m s', sub);
      if (layout === 'submodule add') git(`git -c protocol.file.allow=always submodule add -q "${sub}" sub`, wt);
      else git('git -c advice.addEmbeddedRepo=false add sub', wt);
      git('git commit -q -m sub', wt);
      git('git push -q -u origin feat-x', wt);
      upsertProject(wt, { platforms: { ios: { deviceUdid: 'U1', owned: true, deviceName: 'stim-x' } } });
      const sims = realGitFakeSimctl(
        simctlJson([{ udid: 'U1', name: 'stim-x', state: 'Shutdown', isAvailable: true }]),
      );

      console.error = (m) => errs.push(String(m));
      const run = captureAction(removeOp);
      await run(wt, {});
      console.error = originalError;

      expect(process.exitCode).toBe(1);
      expect(sims.deleted).toEqual([]);
      expect(existsSync(wt)).toBe(true);
      expect(getProject(wt)?.platforms?.ios).toMatchObject({ deviceUdid: 'U1', owned: true });
      expect(errs.join('\n')).toMatch(/submodule/);
    } finally {
      console.error = originalError;
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

function barePorcelain(bareRoot: string, entries: PorcelainEntry[]) {
  return `worktree ${bareRoot}\nbare\n\n${porcelain(entries)}`;
}

test('action: in a bare-repository layout, the worktree on the bare HEAD branch is the source checkout and only its environment is reclaimed', async () => {
  const bareRoot = join(tmpHome, 'bare');
  upsertProject(mainDir, { metroPort: 8081 });
  writeFileSync(join(mainDir, 'keep.txt'), 'source file');
  const exec = makeExecutor({
    worktrees: barePorcelain(bareRoot, [
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
    bare: { path: bareRoot, head: 'main' },
  });
  setExecutor(exec);
  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(mainDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(getProject(mainDir)).toBe(null);
  expect(readFileSync(join(mainDir, 'keep.txt'), 'utf-8')).toBe('source file');
  expect(exec.calls.run.some((c) => /worktree remove/.test(c))).toBe(false);
  expect(errs.join('\n')).toMatch(/working tree stays \(it is the source checkout\)/);
});

test('action: in a bare-repository layout with a detached bare HEAD, removal refuses and prints the symbolic-ref command', async () => {
  const bareRoot = join(tmpHome, 'bare repo');
  upsertProject(wtDir, { metroPort: 8083 });
  const exec = makeExecutor({
    worktrees: barePorcelain(bareRoot, [
      { path: mainDir, branch: 'main' },
      { path: wtDir, branch: 'feat-x' },
    ]),
    bare: { path: bareRoot, head: null },
  });
  setExecutor(exec);
  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(wtDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).toBe(1);
  expect(getProject(wtDir)).not.toBe(null);
  expect(exec.calls.run.some((c) => /worktree remove/.test(c))).toBe(false);
  expect(errs.join('\n')).toContain(`git -C ${quoted(bareRoot)} symbolic-ref HEAD refs/heads/<branch>`);
});

test('action: the bare repository directory itself is refused as a removal target', async () => {
  mkdirSync(join(tmpHome, 'bare'));
  const bareRoot = canon(join(tmpHome, 'bare'));
  const exec = makeExecutor({
    worktrees: barePorcelain(bareRoot, [{ path: mainDir, branch: 'main' }]),
    bare: { path: bareRoot, head: 'main' },
  });
  setExecutor(exec);
  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(bareRoot, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).toBe(1);
  expect(exec.calls.run.some((c) => /worktree remove/.test(c))).toBe(false);
  expect(errs.join('\n')).toMatch(/is the bare repository, not a worktree/);
});

test('a lock gc saw match its Manifest.lock stays churn after gc deletes Pods, until the lock changes', () => {
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-pod-lightened-')));
  try {
    const ios = join(base, 'ios');
    mkdirSync(join(ios, 'Pods'), { recursive: true });
    writeFileSync(join(ios, 'Podfile.lock'), 'PODS: []\n');
    writeFileSync(join(ios, 'Pods', 'Manifest.lock'), 'PODS: []\n');
    ensureWorkspaceStorage(base);
    const lock = [' M ios/Podfile.lock'];
    recordLightened([base], join(ios, 'Pods'));
    rmSync(join(ios, 'Pods'), { recursive: true });
    expect(provenPodChurn(base, lock, [], [base])).toEqual(['ios/Podfile.lock']);
    writeFileSync(join(ios, 'Podfile.lock'), 'PODS:\n  - edited\n');
    expect(provenPodChurn(base, lock, [], [base])).toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('pod-install churn is recognised in an app whose Xcode project is outside ios/, and only with the install output beside it', () => {
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-pod-custom-')));
  try {
    const rnTester = { dir: 'packages/rn-tester' };
    const app = join(base, 'packages', 'rn-tester');
    mkdirSync(join(app, 'Pods'), { recursive: true });
    writeFileSync(join(app, 'Podfile.lock'), 'PODS: []\n');
    const lock = ' M packages/rn-tester/Podfile.lock';
    const pbxproj = ' M packages/rn-tester/RNTesterPods.xcodeproj/project.pbxproj';
    expect(provenPodChurn(base, [lock], [rnTester])).toEqual([]);
    writeFileSync(join(app, 'Pods', 'Manifest.lock'), 'PODS: []\n');
    expect(provenPodChurn(base, [lock], [rnTester])).toEqual(['packages/rn-tester/Podfile.lock']);
    expect(provenPodChurn(base, [pbxproj], [rnTester])).toEqual([]);
    expect(provenPodChurn(base, [' M packages/other/Podfile.lock'], [rnTester])).toEqual([]);
    expect(excludePodChurn([lock], ['packages/rn-tester/Podfile.lock'])).toEqual({
      lines: [],
      restore: ['packages/rn-tester/Podfile.lock'],
    });
    expect(excludePodChurn([lock, '?? x'], ['packages/rn-tester/Podfile.lock']).restore).toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function cookieRepo(base: string): string {
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'apps', 'mobile'), { recursive: true });
  const git = (cmd: string) => execSync(cmd, { cwd: repo, encoding: 'utf-8', timeout: 15_000 });
  git('git init -q');
  git('git config user.email test@example.com');
  git('git config user.name test');
  writeFileSync(join(repo, 'apps', 'mobile', 'App.tsx'), 'export default 1;\n');
  git('git add -A');
  git('git commit -q -m init');
  const wt = join(base, 'wt');
  git(`git worktree add -q "${wt}" -b feat-cookies`);
  writeFileSync(join(wt, '.watchman-cookie-host.local-123-4'), '');
  writeFileSync(join(wt, 'apps', 'mobile', '.watchman-cookie-host.local-123-5'), '');
  return wt;
}

async function removeCapturingErrors(wt: string): Promise<string> {
  const errs: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  try {
    console.error = (m) => errs.push(String(m));
    console.log = () => {};
    await captureAction(removeOp)(wt, {});
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
  return errs.join('\n');
}

test('against a real repo: a worktree dirty only with watchman cookies is removed without --force', async () => {
  resetExecutor();
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-cookies-')));
  const originalCwd = process.cwd();
  try {
    const wt = cookieRepo(base);
    expect(execSync('git status --porcelain', { cwd: wt, encoding: 'utf-8', timeout: 15_000 })).toMatch(
      /\?\? \.watchman-cookie-/,
    );
    process.env.STIM_ARCHIVE_ENABLED = 'true';
    upsertProject(wt, {});
    ensureWorkspaceStorage(wt);
    writeFileSync(workspaceStateFile(wt), '{"lastUsedAt":"2026-01-01T00:00:00Z"}');
    const stdout = vi.spyOn(console, 'log');
    await removeCapturingErrors(wt);
    expect(stdout).not.toHaveBeenCalled();
    stdout.mockRestore();
    expect(readArchives().find((entry) => entry.projectRoot === wt)?.removedBy).toBe('worktree-remove');
    expect(process.exitCode).not.toBe(1);
    expect(existsSync(wt)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    delete process.env.STIM_ARCHIVE_ENABLED;
    process.chdir(originalCwd);
    process.exitCode = 0;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test('against a real repo: an untracked file beside watchman cookies is still refused and nothing is deleted', async () => {
  resetExecutor();
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-cookies-real-')));
  const originalCwd = process.cwd();
  try {
    const wt = cookieRepo(base);
    writeFileSync(join(wt, 'notes.txt'), 'keep me\n');
    const text = await removeCapturingErrors(wt);
    expect(process.exitCode).toBe(1);
    expect(existsSync(wt)).toBe(true);
    expect(text).toMatch(/notes\.txt/);
    expect(text).not.toMatch(/watchman-cookie/);
    expect(existsSync(join(wt, '.watchman-cookie-host.local-123-4'))).toBe(true);
  } finally {
    process.chdir(originalCwd);
    process.exitCode = 0;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

const PBXPROJ = [
  '// !$*UTF8*$!',
  '{',
  '\tbuildSettings = {',
  '\t\tDEVELOPMENT_TEAM = AAA;',
  '\t\tname = Tlon;',
  '\t};',
  '}',
  '',
];
const PBXPROJ_TEXT = PBXPROJ.join('\n');
const PBXPROJ_HAND_EDIT = PBXPROJ_TEXT.replace('DEVELOPMENT_TEAM = AAA', 'DEVELOPMENT_TEAM = ZZZ');

async function removeAndRead(wt: string): Promise<string> {
  const errs: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (m) => errs.push(String(m));
  console.log = () => {};
  try {
    await captureAction(removeOp)(wt, {});
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
  return errs.join('\n');
}

function podChurnRepo(base: string, { extraDirt = false }: { extraDirt?: boolean } = {}) {
  const repo = join(base, 'repo');
  const bareRemote = join(base, 'remote.git');
  mkdirSync(bareRemote, { recursive: true });
  execSync(`git init -q --bare "${bareRemote}"`, { timeout: 15_000 });
  mkdirSync(join(repo, 'apps', 'app', 'ios', 'Tlon.xcodeproj'), { recursive: true });
  const git = (cmd: string) => execSync(cmd, { cwd: repo, encoding: 'utf-8', timeout: 15_000 });
  git('git init -q');
  git('git config user.email test@example.com');
  git('git config user.name test');
  git(`git remote add origin "${bareRemote}"`);
  writeFileSync(join(repo, '.gitignore'), '.stim/\nPods/\n');
  writeFileSync(join(repo, 'apps', 'app', 'ios', 'Podfile.lock'), 'PODS:\n  - hermes-engine\n');
  writeFileSync(join(repo, 'apps', 'app', 'ios', 'Tlon.xcodeproj', 'project.pbxproj'), PBXPROJ_TEXT);
  writeFileSync(join(repo, 'apps', 'app', 'App.tsx'), 'export default 1;\n');
  git('git add -A');
  git('git commit -q -m init');
  git('git push -q -u origin HEAD');
  const wt = join(base, 'wt dir');
  git(`git worktree add -q "${wt}" -b feat-pods`);

  const installed = `PODS:\n  - hermes-engine (from \`${wt}/node_modules\`)\n`;
  writeFileSync(join(wt, 'apps', 'app', 'ios', 'Podfile.lock'), installed);
  mkdirSync(join(wt, 'apps', 'app', 'ios', 'Pods'), { recursive: true });
  writeFileSync(join(wt, 'apps', 'app', 'ios', 'Pods', 'Manifest.lock'), installed);
  if (extraDirt) writeFileSync(join(wt, 'apps', 'app', 'App.tsx'), 'export default 2;\n');
  return wt;
}

test('against a real repo: a worktree dirty only with pod-install churn is restored and removed', async () => {
  resetExecutor();
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-pods-')));
  const originalCwd = process.cwd();
  const errs: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  try {
    const wt = podChurnRepo(base);
    expect(execSync('git status --porcelain', { cwd: wt, encoding: 'utf-8', timeout: 15_000 }).trim()).toBe(
      'M apps/app/ios/Podfile.lock',
    );

    console.error = (m) => errs.push(String(m));
    console.log = () => {};
    const run = captureAction(removeOp);
    await run(wt, {});
    console.error = originalError;
    console.log = originalLog;

    const text = errs.join('\n');
    expect(process.exitCode).not.toBe(1);
    expect(existsSync(wt)).toBe(false);
    expect(text).toMatch(/restored apps\/app\/ios\/Podfile\.lock \(pod install churn; the worktree is being removed\)/);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    process.chdir(originalCwd);
    process.exitCode = 0;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test('against a real repo: pod churn PLUS a modified source file is refused exactly as before', async () => {
  resetExecutor();
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-pods-dirty-')));
  const originalCwd = process.cwd();
  const errs: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  try {
    const wt = podChurnRepo(base, { extraDirt: true });
    console.error = (m) => errs.push(String(m));
    console.log = () => {};
    const run = captureAction(removeOp);
    await run(wt, {});
    console.error = originalError;
    console.log = originalLog;

    const text = errs.join('\n');
    expect(process.exitCode).toBe(1);
    expect(existsSync(wt)).toBe(true);
    expect(text).toMatch(/Refusing to remove/);
    expect(text).toMatch(/App\.tsx/);
    expect(text).not.toMatch(/restored/);
    expect(readFileSync(join(wt, 'apps', 'app', 'ios', 'Podfile.lock'), 'utf-8')).toMatch(/node_modules/);
  } finally {
    console.error = originalError;
    console.log = originalLog;
    process.chdir(originalCwd);
    process.exitCode = 0;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

const KEPT_EDITS: [string, (wt: string) => void, RegExp][] = [
  [
    'a hand edit to project.pbxproj beside real Podfile.lock churn',
    (wt) => writeFileSync(join(wt, 'apps', 'app', 'ios', 'Tlon.xcodeproj', 'project.pbxproj'), PBXPROJ_HAND_EDIT),
    /M apps\/app\/ios\/Tlon\.xcodeproj\/project\.pbxproj/,
  ],
  [
    'a pbxproj edit that adds only Pods references, with a matching install',
    (wt) =>
      writeFileSync(
        join(wt, 'apps', 'app', 'ios', 'Tlon.xcodeproj', 'project.pbxproj'),
        PBXPROJ.toSpliced(4, 0, '\t\tbaseConfigurationReference = BBB /* Pods-Tlon.debug.xcconfig */;').join('\n'),
      ),
    /M apps\/app\/ios\/Tlon\.xcodeproj\/project\.pbxproj/,
  ],
  [
    'a hand edit to Podfile.lock after the install',
    (wt) => writeFileSync(join(wt, 'apps', 'app', 'ios', 'Podfile.lock'), 'PODS:\n  - hand-edited\n'),
    /M apps\/app\/ios\/Podfile\.lock/,
  ],
  [
    'a Podfile.lock change with no install output in the worktree',
    (wt) => rmSync(join(wt, 'apps', 'app', 'ios', 'Pods'), { recursive: true }),
    /M apps\/app\/ios\/Podfile\.lock/,
  ],
  [
    'an edit hidden with assume-unchanged',
    (wt) => {
      execSync('git update-index --assume-unchanged apps/app/App.tsx', { cwd: wt, timeout: 15_000 });
      writeFileSync(join(wt, 'apps', 'app', 'App.tsx'), 'export default 3;\n');
    },
    /apps\/app\/App\.tsx is marked assume-unchanged/,
  ],
  [
    'an edit hidden with skip-worktree',
    (wt) => {
      execSync('git update-index --skip-worktree apps/app/App.tsx', { cwd: wt, timeout: 15_000 });
      writeFileSync(join(wt, 'apps', 'app', 'App.tsx'), 'export default 3;\n');
    },
    /apps\/app\/App\.tsx is marked skip-worktree/,
  ],
];

test('against a real repo: a sparse checkout alone does not keep the worktree, but a skip-worktree file on disk does', async () => {
  resetExecutor();
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-sparse-')));
  const originalCwd = process.cwd();
  try {
    const wt = podChurnRepo(base);
    execSync('git sparse-checkout set --no-cone /apps/app/ios/', { cwd: wt, timeout: 15_000 });
    expect(existsSync(join(wt, 'apps', 'app', 'App.tsx'))).toBe(false);
    await removeAndRead(wt);
    expect(process.exitCode).not.toBe(1);
    expect(existsSync(wt)).toBe(false);
  } finally {
    process.chdir(originalCwd);
    process.exitCode = 0;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test.each(KEPT_EDITS)(
  'against a real repo: worktree remove refuses %s and changes nothing',
  async (_name, change, message) => {
    resetExecutor();
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remove-kept-')));
    const originalCwd = process.cwd();
    try {
      const wt = podChurnRepo(base);
      change(wt);
      const status = () => execSync('git status --porcelain', { cwd: wt, encoding: 'utf-8', timeout: 15_000 });
      const before = status();
      const lock = readFileSync(join(wt, 'apps', 'app', 'ios', 'Podfile.lock'), 'utf-8');
      const text = await removeAndRead(wt);
      expect(process.exitCode).toBe(1);
      expect(existsSync(wt)).toBe(true);
      expect(text).toContain(`Refusing to remove ${wt}`);
      expect(text).toMatch(message);
      const kind = /skip-worktree/.test(message.source)
        ? 'skip-worktree'
        : /assume-unchanged/.test(message.source)
          ? 'assume-unchanged'
          : null;
      expect(text).toContain(kind ? `git -C ${quoted(wt)} update-index --no-${kind} apps/app/App.tsx` : '');
      expect(text).not.toMatch(/restored/);
      expect(status()).toBe(before);
      expect(readFileSync(join(wt, 'apps', 'app', 'ios', 'Podfile.lock'), 'utf-8')).toBe(lock);
    } finally {
      process.chdir(originalCwd);
      process.exitCode = 0;
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

test('action: removal releases this workspace lease and leaves another workspace lease alone', async () => {
  upsertProject(mainDir, { metroPort: 8086 });
  ensureWorkspaceStorage(mainDir);
  expect(takeLease({ root: mainDir, platform: 'ios', id: 'UDID-MINE', kind: 'declared' }).status).toBe('taken');
  expect(takeLease({ root: wtDir, platform: 'android', id: 'R5CT', kind: 'run' }).status).toBe('taken');
  const exec = makeExecutor({
    worktrees: porcelain([{ path: mainDir, branch: 'main' }]),
  });
  setExecutor(exec);

  const errs: string[] = [];
  const original = console.error;
  console.error = (m) => errs.push(String(m));
  try {
    const run = captureAction(removeOp);
    await run(mainDir, {});
  } finally {
    console.error = original;
  }

  expect(process.exitCode).not.toBe(1);
  expect(listLeaseFiles().map((entry) => entry.id)).toEqual(['R5CT']);
  expect(
    errs.some((line) =>
      /^\s*lease\s+released the ios lease on UDID-MINE \(it ran until \d{2}:\d{2}:\d{2}\)/.test(line),
    ),
  ).toBe(true);
});

const PARKING_PRESSURE: [number, boolean][] = [
  [100, false],
  [30, false],
  [10, true],
];

test.each(PARKING_PRESSURE)(
  'action: with %i GB free and parking enabled, removal parks the owned simulator unless disk pressure is critical',
  async (freeGb, deletes) => {
    vi.stubEnv('STIM_POOL_IOS_PARKED_MAX', '3');
    const disk = [{ volume: '/', freeMb: freeGb * 1024 }];
    vi.spyOn(measurements, 'measureDisk').mockReturnValue(disk);
    vi.spyOn(measurements, 'measureDiskAsync').mockResolvedValue(disk);
    upsertProject(mainDir, {
      metroPort: 8081,
      platforms: { ios: { deviceUdid: 'U9', owned: true, deviceName: 'stim-main' } },
    });
    const exec = makeExecutor({
      worktrees: porcelain([{ path: mainDir, branch: 'main' }]),
      simctlList: simctlJson([{ udid: 'U9', name: 'stim-main', state: 'Shutdown', isAvailable: true }]),
    });
    setExecutor(exec);

    const errs: string[] = [];
    const original = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      await captureAction(removeOp)(mainDir, {});
    } finally {
      console.error = original;
      vi.restoreAllMocks();
    }

    const output = errs.join('\n');
    expect(output.includes('disk pressure critical: deleted the owned devices instead of parking them')).toBe(deletes);
    expect(/could not park|parked stim/.test(output)).toBe(!deletes);
    expect(exec.calls.run.some((c) => /xcrun simctl delete U9/.test(c))).toBe(true);
  },
);

test.skipIf(process.platform === 'win32')(
  'real git: a pasted remedy treats file names literally and restores or deletes only what it lists',
  () => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remedy-literal-')));
    try {
      const run = (cmd: string) => execSync(cmd, { cwd: base, encoding: 'utf-8', timeout: 15_000 });
      run('git init -q && git config user.email t@example.com && git config user.name t');
      writeFileSync(join(base, '*.txt'), 'tracked');
      writeFileSync(join(base, 'kept.txt'), 'tracked');
      run('git add -A && git commit -q -m init');
      writeFileSync(join(base, '*.txt'), 'edited');
      writeFileSync(join(base, 'kept.txt'), 'edited');
      writeFileSync(join(base, '*'), '');
      writeFileSync(join(base, 'other'), '');
      for (const line of removalRemedy([' M *.txt', '?? *'], { worktree: base }))
        if (line.startsWith('  git ')) run(line);
      expect(readFileSync(join(base, '*.txt'), 'utf-8')).toBe('tracked');
      expect(readFileSync(join(base, 'kept.txt'), 'utf-8')).toBe('edited');
      expect(existsSync(join(base, '*'))).toBe(false);
      expect(existsSync(join(base, 'other'))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test('staged paths get no ineffective checkout remedy', () => {
  const remedy = removalRemedy(['M  staged', 'MM both', ' M unstaged', '?? new']).join('\n');
  expect(remedy).toContain('checkout -- unstaged');
  expect(remedy).not.toContain('staged ');
  expect(remedy).not.toContain('both');
  expect(remedy).toContain('If a build or a setup script left these untracked files');
});

test('intent-to-add paths get no checkout remedy and spaced worktree paths are quoted', () => {
  const remedy = removalRemedy([' A intent', ' M edited', '?? new'], { worktree: '/tmp/my wt' }).join('\n');
  expect(remedy).not.toContain('intent');
  expect(remedy).toContain(`git --literal-pathspecs -C ${quoted('/tmp/my wt')} checkout -- edited`);
  expect(remedy.split('\n')).toContain(`  git --literal-pathspecs -C ${quoted('/tmp/my wt')} clean -fd -- new`);
});

test('on Windows the remedy quotes paths for both cmd.exe and PowerShell', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    expect(removalRemedy(['?? "it\'s new"'], { worktree: "C:\\Users\\o'brien\\wt" }).join('\n')).toContain(
      `git --literal-pathspecs -C "C:\\Users\\o'brien\\wt" clean -fd -- "it's new"`,
    );
    expect(removalRemedy([' M edited'], { worktree: 'C:\\Users\\$o\u2019brien\\wt' }).join('\n')).toContain(
      "git --literal-pathspecs -C 'C:\\Users\\$o\u2019\u2019brien\\wt' checkout -- edited",
    );
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
});

test.skipIf(process.platform === 'win32')(
  'real git: the printed remedy restores and deletes files with non-ASCII names',
  async () => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-remedy-utf8-')));
    const errs: string[] = [];
    try {
      const { wt, git } = realRepoWithWorktree(base);
      const tracked = 'caf\u00e9.txt';
      const untracked = '\u00a0na\u00efve.txt\u00a0';
      writeFileSync(join(wt, tracked), 'tracked');
      git('git add -A && git commit -q -m utf8', wt);
      writeFileSync(join(wt, tracked), 'edited');
      writeFileSync(join(wt, untracked), '');
      realGitFakeSimctl(simctlJson([]));
      await removeWorktreeTarget(wt, { output: { error: (line) => errs.push(line), fail: () => {} } });
      const commands = errs.filter((line) => /^ +git .* (checkout|clean -fd) -- /.test(line));
      expect(commands).toHaveLength(2);
      for (const command of commands) git(command.trim(), wt);
      expect(readFileSync(join(wt, tracked), 'utf-8')).toBe('tracked');
      expect(existsSync(join(wt, untracked))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test('real git: detached unique commits have a recovery branch command before discard advice', async () => {
  const base = canon(mkdtempSync(join(tmpdir(), 'stim test detached remedy ')));
  const errs: string[] = [];
  try {
    const { wt, git } = realRepoWithWorktree(base);
    git('git checkout --detach -q', wt);
    writeFileSync(join(wt, 'own.txt'), 'work');
    git('git add own.txt', wt);
    git('git commit -q -m own', wt);
    const sha = git('git rev-parse HEAD', wt).trim();
    writeFileSync(join(wt, 'package.json'), 'changed');
    realGitFakeSimctl(simctlJson([]));
    await removeWorktreeTarget(wt, { output: { error: (line) => errs.push(line), fail: () => {} } });
    const text = errs.join('\n');
    expect(text).toContain(`git -C ${quoted(wt)} branch <name> ${sha}`);
    expect(text).not.toContain('work stays on the branch');
    expect(text.indexOf('commit or push')).toBeLessThan(text.indexOf('checkout --'));
    expect(text.indexOf('checkout --')).toBeLessThan(text.indexOf('--force is a last resort'));
    expect(existsSync(wt)).toBe(true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test.each([false, true])('real git: successful removal reports differing ignored files (force=%s)', async (force) => {
  const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-ignored-notice-')));
  const errs: string[] = [];
  try {
    const { repo, wt } = realRepoWithWorktree(base);
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.env*\nnode_modules/\n');
    writeFileSync(join(repo, '.env.local'), 'source');
    writeFileSync(join(wt, '.env.local'), 'edited');
    writeFileSync(join(wt, '.env.development.local'), 'new');
    writeFileSync(join(repo, '.env.same'), 'same');
    writeFileSync(join(wt, '.env.same'), 'same');
    mkdirSync(join(wt, 'node_modules'));
    writeFileSync(join(wt, 'node_modules', 'ignored'), 'output');
    if (force) writeFileSync(join(wt, 'dirty.txt'), 'untracked');
    realGitFakeSimctl(simctlJson([]));
    await removeWorktreeTarget(wt, {
      force,
      output: {
        error: (line) => errs.push(line),
        fail: () => {
          throw new Error('removal failed');
        },
      },
    });
    expect(existsSync(wt)).toBe(false);
    const notice = errs.filter((line) => line.includes('ignored files here differ'));
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain('.env.local');
    expect(notice[0]).toContain('.env.development.local');
    expect(notice[0]).not.toContain('.env.same');
    expect(notice[0]).not.toContain('node_modules');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test.each<[string, (marker: string) => Record<string, unknown>, boolean, boolean]>([
  [
    'a teardown that needs the ignored node_modules runs before they move to the trash',
    (marker) => ({ teardown: [process.execPath, 'node_modules/tool.js', marker] }),
    false,
    true,
  ],
  [
    'a failing teardown refuses with the worktree and the record kept',
    () => ({ teardown: node('process.exit(1)') }),
    false,
    false,
  ],
  [
    '--force gets past a failing stop of a service with no teardown',
    () => ({ state: 'running', stop: node('process.exit(1)') }),
    true,
    true,
  ],
])(
  'real git: %s',
  async (name, service, force, removed) => {
    const base = canon(mkdtempSync(join(tmpdir(), 'stim-test-service-teardown-')));
    const errs: string[] = [];
    try {
      const { repo, wt } = realRepoWithWorktree(base);
      writeFileSync(join(repo, '.git', 'info', 'exclude'), 'node_modules/\n');
      mkdirSync(join(wt, 'node_modules'));
      writeFileSync(join(wt, 'node_modules', 'tool.js'), "require('fs').writeFileSync(process.argv[2], 'gone')");
      const marker = join(base, 'torn-down');
      upsertProject(wt, {});
      ensureWorkspaceStorage(wt);
      writeFileSync(
        workspaceStateFile(wt),
        JSON.stringify({
          services: {
            db: {
              kind: 'commands',
              cwd: wt,
              env: {},
              dependsOn: [],
              ports: {},
              reverse: [],
              start: node(''),
              stop: node(''),
              state: 'stopped',
              at: 'T',
              ...service(marker),
            },
          },
        }),
      );
      resetExecutor();
      await removeWorktreeTarget(wt, { force, output: { error: (line) => errs.push(line), fail: () => {} } });
      expect(existsSync(wt)).toBe(!removed);
      expect(/dropped \(--force\); run by hand in/.test(errs.join('\n'))).toBe(force);
      expect(/Refusing to remove .*exited with status 1/.test(errs.join('\n'))).toBe(!removed);
      expect(
        existsSync(workspaceStateFile(wt)) && readFileSync(workspaceStateFile(wt), 'utf8').includes('teardownFailure'),
      ).toBe(!removed);
      expect(existsSync(marker)).toBe(name.includes('node_modules'));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
  30_000,
);

function node(code: string): string[] {
  return [process.execPath, '-e', code];
}
