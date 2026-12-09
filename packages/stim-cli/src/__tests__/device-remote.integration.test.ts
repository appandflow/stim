import { mockFixedAgentDeviceMissing } from './_mock-fixed-agent-device-missing.ts';
import { processContext, processOperation } from '../cli-operation.ts';
import { operationState } from '../engine/operation-state.ts';
import { cancelledFailure } from '../engine/native-run.ts';
import assert from 'node:assert';
import { getExecutor, setExecutor, resetExecutor, type Executor } from '../exec.ts';
import {
  watchFile,
  unwatchFile,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  existsSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureWorkspaceStorage, workspaceStateFile } from '../workspace/paths.ts';
import { remoteProfilePath } from '../engine/agent-device.ts';
import {
  endRecordedSession,
  ensureRemoteBootOwned,
  ensureMetroReachable,
  remoteAndroidDeps,
  remoteIosDeps,
  resolveRemoteContext,
  teardownRemote,
} from '../engine/device-remote.ts';
import { PUBLIC_METRO_ENV } from '../engine/metro-reach.ts';
import { withDirLockTransaction } from '@stim-cli/core';
import { releaseClaim, tryAcquireClaim } from '@stim-cli/core/ownership-claim';
import { easSessionLedgerLock } from '@stim-cli/core/state';
import { readEasSessionLedger, recordEasSessionClaim } from '../engine/eas-session-ledger.ts';
import { saveConfig } from '../workspace/config.ts';
import { remoteSessionExpired } from '../stimd/metro/state.ts';

const EAS_CLI_VERSION = () => 'eas-cli/24.8.0 darwin-arm64 node-v22.22.2';

const LOOPBACK = { baseUrl: 'http://127.0.0.1:4310', token: 'tok_proxy' };

const CREATED = JSON.stringify({
  id: 'drs_42',
  name: 'stim-wt',
  type: 'agent-device',
  deviceRunSessionUrl: 'https://expo.dev/x',
  remoteConfig: {
    __typename: 'AgentDeviceRunSessionRemoteConfig',
    agentDeviceRemoteSessionUrl: 'https://sim-42.eas.dev/daemon',
    agentDeviceRemoteSessionToken: 'tok_secret',
  },
});

interface Call {
  file: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  omitEnv?: readonly string[];
  timeoutMs?: number;
}

function mockExec({
  fail = null,
  outputs = {},
  errors = {},
}: {
  fail?: string | null;
  outputs?: Record<string, string>;
  errors?: Record<string, Error & { stderr?: string }>;
  existingDaemonMode?: boolean;
} = {}) {
  const calls: Call[] = [];
  const exec: Executor & { calls: Call[] } = {
    calls,
    async runFileAsync(file: string, args: string[] = [], opts: object = {}) {
      const o = opts as { env?: Record<string, string>; cwd?: string; omitEnv?: readonly string[]; timeoutMs?: number };
      calls.push({ file, args, env: o.env, cwd: o.cwd, omitEnv: o.omitEnv, timeoutMs: o.timeoutMs });
      const key = [file, ...args].join(' ');
      if (fail && key.includes(fail)) throw new Error(`Command failed: ${key}`);
      for (const [match, error] of Object.entries(errors)) {
        if (key.includes(match)) throw error;
      }
      for (const [match, value] of Object.entries(outputs)) {
        if (match === args[0] || (match !== 'sim' && key.includes(match))) return value;
      }
      if (args[0] === 'simulator:stop') {
        const idIndex = args.indexOf('--id');
        return JSON.stringify({ id: args[idIndex + 1], status: 'STOPPED' });
      }
      return '';
    },
    runFileQuiet() {
      throw new Error('device-remote must use runFile, not runFileQuiet');
    },
    runFile() {
      throw new Error('device-remote must use asynchronous commands');
    },
    runFileQuietAsync() {
      throw new Error('device-remote must use runFile, not runFileQuietAsync');
    },
    spawn() {
      throw new Error('device-remote does not spawn');
    },
    findExecutable: () => null,
  };
  setExecutor(exec);
  return exec;
}

let root: string;
let tmpHome: string;
function ctx(overrides: Partial<Parameters<typeof remoteIosDeps>[0]> = {}) {
  const backend = overrides.backend ?? (overrides.existingDaemon ? 'proxy' : 'eas');
  return {
    root,
    label: 'wt',
    sessionName: 'stim-wt-abcdef',
    backend,
    easBin: '/bin/eas',
    agentDeviceBin: '/bin/agent-device',
    easLedgerRoot: tmpHome,
    sleep: async () => {},
    ...overrides,
  };
}

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'stim-test-home-'));
  process.env.STIM_HOME = tmpHome;
  root = mkdtempSync(join(tmpdir(), 'stim-remote-'));
});
afterEach(() => {
  resetExecutor();
  rmSync(root, { recursive: true, force: true });
  rmSync(tmpHome, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

describe('explicit backend selection', () => {
  const env = {
    AGENT_DEVICE_DAEMON_BASE_URL: 'https://proxy.example/agent-device',
    AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'tok_proxy',
  };

  test('eas refuses a logged-out account with a login remedy', async () => {
    const resolved = await resolveRemoteContext({
      root,
      backend: 'eas',
      easBin: '/bin/eas',
      lookupAgentDevice: () => ({ command: '/bin/agent-device', args: [], source: 'path' }),
      readEasCliVersion: EAS_CLI_VERSION,
      checkAuth: async () => ({ failed: true, code: 'logged-out', reason: 'Not logged in' }),
    });
    expect(resolved).toEqual({
      failed:
        'eas-cli is not logged in to an Expo account; the eas backend needs one to create an EAS Simulator session.',
      remedy: 'Run `eas login` (or set EXPO_TOKEN), then run the device command with `--remote eas` again.',
      code: 'STIM_REMOTE_EAS_UNAVAILABLE',
    });
  });

  test('eas resolves when authentication is unknown', async () => {
    const resolved = await resolveRemoteContext({
      root,
      backend: 'eas',
      easBin: '/bin/eas',
      lookupAgentDevice: () => ({ command: '/bin/agent-device', args: [], source: 'path' }),
      readEasCliVersion: EAS_CLI_VERSION,
      checkAuth: async () => ({ unknown: 'eas whoami timed out after 15000ms' }),
    });
    expect(resolved).toMatchObject({ ctx: { backend: 'eas', easBin: '/bin/eas' } });
  });

  test('proxy requires both daemon variables with a precise remedy', async () => {
    const missingToken = await resolveRemoteContext({
      root,
      backend: 'proxy',
      easBin: '/bin/eas',
      env: { AGENT_DEVICE_DAEMON_BASE_URL: env.AGENT_DEVICE_DAEMON_BASE_URL },
      lookupAgentDevice: () => ({ command: '/bin/agent-device', args: [], source: 'path' }),
    });
    expect(missingToken).toEqual({
      failed: 'The proxy backend requires AGENT_DEVICE_DAEMON_AUTH_TOKEN.',
      remedy: 'Export AGENT_DEVICE_DAEMON_AUTH_TOKEN, then run the device command with `--remote proxy` again.',
      code: 'STIM_REMOTE_PROXY_CONFIG',
    });

    const missingUrl = await resolveRemoteContext({
      root,
      backend: 'proxy',
      easBin: '/bin/eas',
      env: { AGENT_DEVICE_DAEMON_AUTH_TOKEN: env.AGENT_DEVICE_DAEMON_AUTH_TOKEN },
      lookupAgentDevice: () => ({ command: '/bin/agent-device', args: [], source: 'path' }),
    });
    expect(missingUrl).toEqual({
      failed: 'The proxy backend requires AGENT_DEVICE_DAEMON_BASE_URL.',
      remedy: 'Export AGENT_DEVICE_DAEMON_BASE_URL, then run the device command with `--remote proxy` again.',
      code: 'STIM_REMOTE_PROXY_CONFIG',
    });
  });

  test('proxy uses the configured agent-device script and never creates an EAS session', async () => {
    const script = join(realpathSync(root), 'agent-device.mjs');
    writeFileSync(script, '');
    const resolved = await resolveRemoteContext({
      root,
      backend: 'proxy',
      easBin: '/bin/eas',
      operation: { ...processContext(root), env: { ...env, STIM_AGENT_DEVICE_BIN: script } },
    });
    expect('ctx' in resolved).toBe(true);
    if (!('ctx' in resolved)) return;
    expect(resolved.ctx.backend).toBe('proxy');
    expect(resolved.ctx.existingDaemon).toEqual({
      baseUrl: env.AGENT_DEVICE_DAEMON_BASE_URL,
      token: env.AGENT_DEVICE_DAEMON_AUTH_TOKEN,
    });

    const exec = mockExec();
    expect(await remoteIosDeps(resolved.ctx).ensureBooted({})).toMatchObject({ ok: true });
    expect(exec.calls).toContainEqual(
      expect.objectContaining({ file: process.execPath, args: expect.arrayContaining([script, 'connect']) }),
    );
    expect(exec.calls.some((call) => call.file === '/bin/eas')).toBe(false);
  });

  test('proxy explains an invalid override rather than asking to reinstall agent-device', async () => {
    mockFixedAgentDeviceMissing();
    const script = join(root, 'missing-agent-device.mjs');
    setExecutor({ ...getExecutor(), findExecutable: () => null });
    expect(
      await resolveRemoteContext({
        root,
        backend: 'proxy',
        easBin: null,
        env: { ...env, HOME: root, STIM_AGENT_DEVICE_BIN: script },
      }),
    ).toEqual({
      failed: expect.stringMatching(
        new RegExp(
          `^STIM_AGENT_DEVICE_BIN names ${script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, which does not exist, and agent-device is not installed \\(looked in .+\\)\\.$`,
        ),
      ),
      remedy: 'Correct or unset `STIM_AGENT_DEVICE_BIN`, then run `stim ios --remote proxy` again.',
    });
  });

  test.skipIf(process.platform === 'win32')(
    'eas child processes omit proxy credentials and preserve the project environment (POSIX executable stub; skipped on win32)',
    async () => {
      const easBin = join(root, 'fake-eas.cjs');
      const agentDeviceBin = join(root, 'fake-agent-device');
      const reportPath = join(root, 'eas-child-env.json');
      writeFileSync(
        easBin,
        `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  process.stdout.write('eas-cli/24.8.0 darwin-arm64 node-v22.22.2\\n');
  process.exit(0);
}
const { writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
  hasProxyUrl: Object.hasOwn(process.env, 'AGENT_DEVICE_DAEMON_BASE_URL'),
  hasProxyToken: Object.hasOwn(process.env, 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'),
  expoToken: process.env.EXPO_TOKEN,
  path: process.env.PATH,
  lang: process.env.LANG,
  projectVariable: process.env.STIM_EAS_PROJECT_VARIABLE,
}));
process.stdout.write(${JSON.stringify(CREATED)});
`,
      );
      writeFileSync(agentDeviceBin, '#!/bin/sh\nexit 0\n');
      chmodSync(easBin, 0o755);
      chmodSync(agentDeviceBin, 0o755);

      const keys = [
        'AGENT_DEVICE_DAEMON_BASE_URL',
        'AGENT_DEVICE_DAEMON_AUTH_TOKEN',
        'EXPO_TOKEN',
        'LANG',
        'STIM_EAS_PROJECT_VARIABLE',
      ] as const;
      const previous = new Map(keys.map((key) => [key, process.env[key]]));
      const expectedPath = process.env.PATH;
      try {
        process.env.AGENT_DEVICE_DAEMON_BASE_URL = 'https://proxy.example/agent-device';
        process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN = 'proxy-token-fixture';
        process.env.EXPO_TOKEN = 'expo-token-fixture';
        process.env.LANG = 'stim-test-locale';
        process.env.STIM_EAS_PROJECT_VARIABLE = 'project-value';

        const resolved = await resolveRemoteContext({
          root,
          backend: 'eas',
          checkAuth: async () => ({ unknown: 'offline' }),
          easBin,
          env: process.env,
          lookupAgentDevice: () => ({ command: agentDeviceBin, args: [], source: 'explicit' }),
        });
        expect('ctx' in resolved).toBe(true);
        if (!('ctx' in resolved)) return;
        const booted = await remoteIosDeps(resolved.ctx).ensureBooted({});
        expect(booted.ok).toBe(true);

        expect(JSON.parse(readFileSync(reportPath, 'utf8'))).toEqual({
          hasProxyUrl: false,
          hasProxyToken: false,
          expoToken: 'expo-token-fixture',
          path: expectedPath,
          lang: 'stim-test-locale',
          projectVariable: 'project-value',
        });
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
  );
});

describe('the expensive step happens after the Metro gate', () => {
  test('ensureOwnedDevice creates no session and runs no command', async () => {
    const exec = mockExec();
    const deps = remoteIosDeps(ctx());
    const device = await deps.ensureOwnedDevice();
    expect(exec.calls).toEqual([]);
    expect(device.remote).toBe(true);
    expect(deps.createdSessionId()).toBeNull();
  });
});

describe('the remote session workspace lock', () => {
  test('a holder past the longest EAS session start is refused by name, and the waiter never boots', async () => {
    const ledgerRoot = join(root, 'machine-eas');
    let releaseFirst!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const first = ensureRemoteBootOwned({
      root,
      platform: 'ios',
      sessionName: 'stim-first',
      startedAt: '2026-09-25T00:00:00.000Z',
      boot: async () => {
        firstEntered();
        await held;
        return { ok: true };
      },
      createdSessionId: () => null,
      abandonCreatedSession: () => ({ ok: true, sessionId: null }),
      writeState: () => {},
      ledgerRoot,
    });
    try {
      await entered;
      const otherRoot = join(root, 'other');
      mkdirSync(otherRoot);
      let secondBooted = false;
      let clockReads = 0;
      const second = await ensureRemoteBootOwned({
        root: otherRoot,
        platform: 'ios',
        sessionName: 'stim-second',
        startedAt: '2026-09-25T00:00:00.000Z',
        boot: async () => {
          secondBooted = true;
          return { ok: true };
        },
        createdSessionId: () => null,
        abandonCreatedSession: () => ({ ok: true, sessionId: null }),
        writeState: () => {},
        ledgerRoot,
        now: () => Date.now() + (clockReads++ === 0 ? 0 : 60 * 60_000),
      });
      expect(secondBooted).toBe(false);
      expect(second).toMatchObject({
        failed: true,
        code: 'STIM_LOCK_TIMEOUT',
        remedy: `If pid ${process.pid} is stuck, stop it, then run the remote command again.`,
      });
      expect((second as { reason: string }).reason).toContain(
        `EAS remote start (pid ${process.pid}, in ${root}, running for 60m`,
      );
    } finally {
      releaseFirst();
      await first;
    }
  });
});

describe('session creation', () => {
  test('awaits registration and publishes the fixed ownership claim before workspace state', async () => {
    const ledgerRoot = join(tmpHome, 'machine-eas');
    let claimVisibleDuringStateWrite = false;
    let statePatch: Record<string, unknown> | null = null;
    let registered = false;

    const result = await ensureRemoteBootOwned({
      root,
      platform: 'ios',
      sessionName: 'stim-wt',
      startedAt: '2026-08-28T00:00:00.000Z',
      deviceType: 'iPhone 17 Pro',
      register: async () => {
        await Promise.resolve();
        registered = true;
      },
      boot: async () => {
        expect(registered).toBe(true);
        return { ok: true, udid: 'drs_claimed' };
      },
      createdSessionId: () => 'drs_claimed',
      abandonCreatedSession: () => ({ ok: true, sessionId: 'drs_claimed' }),
      webPreviewUrl: () => 'https://preview.example/drs_claimed',
      writeState: (_root, patch) => {
        claimVisibleDuringStateWrite = readEasSessionLedger(ledgerRoot).claims.has('drs_claimed');
        statePatch = patch;
      },
      withProjectLock: async (_project, fn) => fn(),
      withLock: async (_project, fn) => fn(),
      ledgerRoot,
    });

    expect('failed' in result && result.failed).toBe(false);
    expect(claimVisibleDuringStateWrite).toBe(true);
    expect(statePatch).toEqual({
      remoteDevice: {
        platform: 'ios',
        sessionId: 'drs_claimed',
        startedAt: '2026-08-28T00:00:00.000Z',
        webPreviewUrl: 'https://preview.example/drs_claimed',
        deviceType: 'iPhone 17 Pro',
      },
    });
  });

  test('a claim write failure stops the new session before state publication', async () => {
    const blockedRoot = join(tmpHome, 'blocked-ledger');
    writeFileSync(blockedRoot, 'not a directory');
    let abandoned = false;
    let stateWritten = false;

    const result = await ensureRemoteBootOwned({
      root,
      platform: 'ios',
      sessionName: 'stim-wt',
      startedAt: '2026-08-28T00:00:00.000Z',
      boot: async () => ({ ok: true, udid: 'drs_unclaimed' }),
      createdSessionId: () => 'drs_unclaimed',
      abandonCreatedSession: () => {
        abandoned = true;
        return { ok: true, sessionId: 'drs_unclaimed' };
      },
      writeState: () => {
        stateWritten = true;
      },
      withProjectLock: async (_project, fn) => fn(),
      withLock: async (_project, fn) => fn(),
      ledgerRoot: blockedRoot,
    });

    expect('failed' in result && result.failed).toBe(true);
    expect(abandoned).toBe(true);
    expect(stateWritten).toBe(false);
  });

  test.each([
    ['false result', () => false],
    [
      'throw',
      () => {
        throw new Error('claim store unavailable');
      },
    ],
  ])('a state publication failure contains a claim-removal %s after verified stop', async (_label, removeClaim) => {
    const ledgerRoot = join(tmpHome, 'machine-eas');

    const result = await ensureRemoteBootOwned({
      root,
      platform: 'ios',
      sessionName: 'stim-wt',
      startedAt: '2026-08-28T00:00:00.000Z',
      boot: async () => ({ ok: true, udid: 'drs_claimed' }),
      createdSessionId: () => 'drs_claimed',
      abandonCreatedSession: () => ({ ok: true, sessionId: 'drs_claimed' }),
      writeState: () => {
        throw new Error('state store unavailable');
      },
      removeEasSessionClaim: removeClaim,
      withProjectLock: async (_project, fn) => fn(),
      withLock: async (_project, fn) => fn(),
      ledgerRoot,
    });

    expect('failed' in result && result.failed).toBe(true);
    expect('code' in result && result.code).toBe('STIM_REMOTE_SESSION_CLEANUP');
    expect('reason' in result && result.reason).toMatch(/session.*stopped.*ownership claim.*could not be removed/i);
    expect('remedy' in result && result.remedy).toContain(ledgerRoot);
    expect(readEasSessionLedger(ledgerRoot).claims.has('drs_claimed')).toBe(true);
  });

  describe('session duration cap', () => {
    const create = async () => {
      const resolved = await resolveRemoteContext({
        root,
        backend: 'eas',
        easBin: '/bin/eas',
        env: {},
        lookupAgentDevice: () => ({ command: '/bin/agent-device', args: [], source: 'path' }),
        readEasCliVersion: EAS_CLI_VERSION,
        checkAuth: async () => ({ unknown: 'offline' }),
      });
      if (!('ctx' in resolved)) return resolved;
      const exec = mockExec({ outputs: { sim: CREATED } });
      await remoteIosDeps({ ...resolved.ctx, easLedgerRoot: tmpHome, sleep: async () => {} }).ensureBooted({});
      const args = exec.calls[0]?.args ?? [];
      expect(args[args.indexOf('--name') + 1]).toMatch(/^stim-.+-[0-9a-f]{6}$/);
      return args[args.indexOf('--max-duration-minutes') + 1];
    };

    test('every session Stim creates is capped at 30 minutes unless the machine setting says otherwise', async () => {
      expect(await create()).toBe('30');
    });

    test('remote.easMaxDurationMinutes in the machine config sets the cap', async () => {
      saveConfig({ projects: {}, repos: {}, remote: { easMaxDurationMinutes: 45 } });
      expect(await create()).toBe('45');
    });

    test('an invalid machine value refuses instead of creating an uncapped session', async () => {
      saveConfig({ projects: {}, repos: {}, remote: { easMaxDurationMinutes: 0 } });
      expect(await create()).toMatchObject({
        code: 'STIM_BAD_ARG',
        failed: expect.stringContaining('remote.easMaxDurationMinutes'),
      });
    });
  });

  test('an Expo app without an EAS project gets the EAS link remedy, not the owned-simulator one', async () => {
    const stderr = [
      '★ eas-cli@25.3.0 is now available.',
      'EAS project not configured. This command cannot configure it in non-interactive mode. Run one of the following, then re-run this command:',
      '  eas init --id <project-id> --non-interactive',
    ].join('\n');
    mockExec({ errors: { sim: Object.assign(new Error('simulator command failed.'), { stderr }) } });
    const booted = await remoteIosDeps(ctx()).ensureBooted({});
    expect(booted).toEqual({
      failed: true,
      code: 'STIM_REMOTE_EAS_UNAVAILABLE',
      reason: 'The Expo app is not linked to an EAS project, so no EAS Simulator session was created.',
      remedy:
        'Link it with `eas init --id <project-id> --non-interactive` (existing project) or `eas init --account <account-name> --non-interactive` (new project), then run `stim ios --remote eas` again.',
    });
  });

  test('every eas and agent-device call runs under a deadline', async () => {
    const exec = mockExec({ outputs: { sim: CREATED } });
    const deps = remoteIosDeps(ctx());
    await deps.ensureBooted({});
    await deps.installIosApp({ udid: 'drs_42', appPath: '/tmp/a.app' });
    const local = remoteIosDeps(ctx({ existingDaemon: LOOPBACK, tunnelMode: 'off' }));
    await local.ensureBooted({});
    await local.launchIosApp({
      udid: 'drs_42',
      bundleId: 'com.example.app',
      metroPort: 8082,
      devClientScheme: 'myapp',
    });
    await teardownRemote(ctx(), { sessionId: null });
    expect(exec.calls.map((c) => c.args[0])).toEqual([
      'sim',
      'close',
      'connect',
      'install',
      'close',
      'connect',
      'open',
      'alert',
      'disconnect',
    ]);
    for (const call of exec.calls) expect(call.timeoutMs).toBeGreaterThan(0);
  });
});

describe('fixed ownership claim teardown', () => {
  test('recording a session claim waits for a held ledger lock without blocking the event loop', async () => {
    const ledgerRoot = join(tmpHome, 'machine-eas');
    let release = () => {};
    const holding = withDirLockTransaction(
      easSessionLedgerLock(ledgerRoot),
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      { ensureParent: () => mkdirSync(ledgerRoot, { recursive: true }) },
    );
    let ticks = 0;
    const timer = setInterval(() => {
      if (++ticks === 10) release();
    }, 20);
    try {
      await recordEasSessionClaim(
        {
          sessionId: 'drs_waited',
          name: 'stim-wt',
          platform: 'ios',
          workspaceRoot: root,
          workspaceHome: tmpHome,
          stateFile: workspaceStateFile(root),
        },
        ledgerRoot,
      );
    } finally {
      clearInterval(timer);
      release();
      await holding;
    }
    expect(ticks).toBeGreaterThanOrEqual(10);
    expect([...readEasSessionLedger(ledgerRoot).claims.keys()]).toEqual(['drs_waited']);
  });

  test('verified teardown removes the claim', async () => {
    const ledgerRoot = join(tmpHome, 'machine-eas');
    await recordEasSessionClaim(
      {
        sessionId: 'drs_42',
        name: 'stim-wt',
        platform: 'ios',
        workspaceRoot: root,
        workspaceHome: tmpHome,
        stateFile: workspaceStateFile(root),
      },
      ledgerRoot,
    );
    mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_42', name: 'stim-wt', status: 'IN_PROGRESS' }),
      },
    });

    const lock = tryAcquireClaim({ root: `${easSessionLedgerLock(ledgerRoot)}.claims`, mode: 'exclusive' }).acquired;
    assert(lock);
    const release = setTimeout(() => releaseClaim(lock), 50);
    try {
      expect((await teardownRemote(ctx({ easLedgerRoot: ledgerRoot }), { sessionId: 'drs_42' })).status).toBe(
        'torn-down',
      );
      expect(readEasSessionLedger(ledgerRoot).claims.has('drs_42')).toBe(false);
    } finally {
      clearTimeout(release);
      releaseClaim(lock);
    }
  });

  test('failed teardown keeps the claim', async () => {
    const ledgerRoot = join(tmpHome, 'machine-eas');
    await recordEasSessionClaim(
      {
        sessionId: 'drs_42',
        name: 'stim-wt',
        platform: 'ios',
        workspaceRoot: root,
        workspaceHome: tmpHome,
        stateFile: workspaceStateFile(root),
      },
      ledgerRoot,
    );
    mockExec({ fail: 'simulator:get' });

    expect((await teardownRemote(ctx({ easLedgerRoot: ledgerRoot }), { sessionId: 'drs_42' })).status).toBe('failed');
    expect(readEasSessionLedger(ledgerRoot).claims.has('drs_42')).toBe(true);
  });

  test('verified teardown contains a throwing claim removal and reports reconciliation', async () => {
    const ledgerRoot = join(tmpHome, 'machine-eas');
    await recordEasSessionClaim(
      {
        sessionId: 'drs_42',
        name: 'stim-wt',
        platform: 'ios',
        workspaceRoot: root,
        workspaceHome: tmpHome,
        stateFile: workspaceStateFile(root),
      },
      ledgerRoot,
    );
    mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_42', name: 'stim-wt', status: 'IN_PROGRESS' }),
      },
    });

    const result = await teardownRemote(
      ctx({
        easLedgerRoot: ledgerRoot,
        removeEasSessionClaim: () => {
          throw new Error('claim store unavailable');
        },
      }),
      { sessionId: 'drs_42' },
    );

    expect(result.status).toBe('torn-down');
    expect(result.reason).toMatch(/ownership claim.*could not be removed/i);
  });

  test('verified teardown reports a false claim removal for reconciliation', async () => {
    const ledgerRoot = join(tmpHome, 'machine-eas');
    await recordEasSessionClaim(
      {
        sessionId: 'drs_42',
        name: 'stim-wt',
        platform: 'ios',
        workspaceRoot: root,
        workspaceHome: tmpHome,
        stateFile: workspaceStateFile(root),
      },
      ledgerRoot,
    );
    mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_42', name: 'stim-wt', status: 'IN_PROGRESS' }),
      },
    });

    const result = await teardownRemote(ctx({ easLedgerRoot: ledgerRoot, removeEasSessionClaim: () => false }), {
      sessionId: 'drs_42',
    });

    expect(result.status).toBe('torn-down');
    expect(result.reason).toMatch(/ownership claim.*could not be removed/i);
  });
});

describe('the token never reaches disk', () => {
  test('the profile written next to it contains no credential', async () => {
    mockExec({ outputs: { sim: CREATED } });
    await remoteIosDeps(ctx()).ensureBooted({});
    const profilePath = remoteProfilePath(root);
    expect(existsSync(profilePath)).toBe(true);
    const written = readFileSync(profilePath, 'utf-8');
    expect(written).not.toContain('tok_secret');
    expect(JSON.parse(written).daemonBaseUrl).toBe('https://sim-42.eas.dev/daemon');
  });

  test('it travels as an env var on every agent-device call instead', async () => {
    const exec = mockExec({ outputs: { sim: CREATED } });
    const deps = remoteIosDeps(ctx({ existingDaemon: LOOPBACK, tunnelMode: 'off' }));
    await deps.ensureBooted({});
    await deps.installIosApp({ udid: 'drs_42', appPath: '/tmp/My App.app' });
    await deps.launchIosApp({ udid: 'drs_42', bundleId: 'com.example.app', metroPort: 8082 });
    const agentCalls = exec.calls.filter((c) => c.file === '/bin/agent-device');
    expect(agentCalls.length).toBe(4);
    for (const call of agentCalls) {
      expect(call.env?.AGENT_DEVICE_DAEMON_AUTH_TOKEN).toBe('tok_proxy');
    }
  });

  test('the profile lives in global workspace storage, never in the project itself', async () => {
    mockExec({ outputs: { sim: CREATED } });
    await remoteIosDeps(ctx()).ensureBooted({});
    expect(existsSync(join(root, 'agent-device.remote.json'))).toBe(false);
    expect(existsSync(join(root, '.env.eas-simulator'))).toBe(false);
  });
});

describe('install and launch match their local counterparts', () => {
  test('install before a connection is a reason, not a crash', async () => {
    mockExec();
    const result = await remoteIosDeps(ctx()).installIosApp({ udid: 'x', appPath: '/tmp/a.app' });
    expect(result.failed).toBe(true);
    expect(result.reason).toContain('No remote session');
  });

  test('a failure on a proxy daemon names no billable session', async () => {
    mockExec({ fail: 'install' });
    const deps = remoteIosDeps(ctx({ existingDaemon: LOOPBACK }));
    await deps.ensureBooted({});
    expect((await deps.installIosApp({ udid: 'x', appPath: '/tmp/a.app' })).failed).toBe(true);
    expect(deps.failureRemedy()).not.toContain('billed');
  });
});

describe('teardown', () => {
  test('a failed stop is reported, so the caller says leaked rather than torn down', async () => {
    mockExec({
      fail: 'simulator:stop',
      outputs: { 'simulator:get': JSON.stringify({ id: 'drs_42', name: 'stim-wt', status: 'IN_PROGRESS' }) },
    });
    const result = await teardownRemote(ctx(), { sessionId: 'drs_42' });
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('drs_42');
  });

  test('fails closed when stop output does not verify completion', async () => {
    const exec = mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_42', name: 'stim-wt', status: 'IN_PROGRESS' }),
        'simulator:stop': 'not json',
      },
    });
    const result = await teardownRemote(ctx(), { sessionId: 'drs_42' });
    expect(result.status).toBe('failed');
    expect(exec.calls.some((call) => call.args[0] === 'simulator:stop')).toBe(true);
  });

  test.each([true, false])(
    'stops a session by id from a directory eas-cli accepts as a project, workspace folder present: %s',
    async (present) => {
      const exec = mockExec({
        outputs: { 'simulator:get': JSON.stringify({ id: 'drs_42', name: 'stim-wt', status: 'IN_PROGRESS' }) },
      });
      const mocked = exec.runFileAsync.bind(exec);
      const projects: boolean[] = [];
      exec.runFileAsync = (file, args, opts) => {
        const cwd = opts?.cwd;
        projects.push(cwd !== undefined && existsSync(join(cwd, 'package.json')));
        return mocked(file, args, opts);
      };
      writeFileSync(join(root, 'package.json'), '{}');
      if (!present) rmSync(root, { recursive: true });
      expect(await teardownRemote(ctx(), { sessionId: 'drs_42' })).toEqual({ status: 'torn-down' });
      const id = (args: string[]) => (args.includes('--id') ? args[args.indexOf('--id') + 1] : null);
      expect(exec.calls.map((call) => [call.file, call.args[0], id(call.args)])).toEqual([
        ['/bin/agent-device', 'disconnect', null],
        ['/bin/eas', 'simulator:get', 'drs_42'],
        ['/bin/eas', 'simulator:stop', 'drs_42'],
      ]);
      expect(projects).toEqual([true, true, true]);
      const cwds = new Set(exec.calls.map((call) => call.cwd));
      expect(cwds.size).toBe(1);
      const [cwd] = cwds;
      expect({ root: cwd === root, exists: cwd !== undefined && existsSync(cwd) }).toEqual({
        root: present,
        exists: present,
      });
    },
  );

  test('a deleted workspace whose stop directory cannot be made fails without running eas', async () => {
    const exec = mockExec();
    rmSync(root, { recursive: true });
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, join(tmpHome, 'missing'));
    try {
      const result = await teardownRemote(ctx(), { sessionId: 'drs_42' });
      expect(result.status).toBe('failed');
      expect(result.reason).toMatch(/Could not prepare a directory to run eas-cli from: .*kept for retry/);
      expect(exec.calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('isolates proxy credentials from both lookup and stop', async () => {
    const exec = mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_42', name: 'stim-wt', status: 'IN_PROGRESS' }),
        'simulator:stop': JSON.stringify({ id: 'drs_42', status: 'STOPPED' }),
      },
    });
    await teardownRemote(ctx(), { sessionId: 'drs_42' });
    const easCalls = exec.calls.filter((call) => call.file === '/bin/eas');
    expect(easCalls).toHaveLength(2);
    for (const call of easCalls) {
      expect(call.omitEnv).toEqual(['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN']);
      expect(call.timeoutMs).toBe(30_000);
    }
  });
});

describe('Metro reachability', () => {
  test('launching against an unreachable Metro refuses instead of opening the app', async () => {
    mockExec({ outputs: { sim: CREATED } });
    const deps = remoteIosDeps(ctx());
    await deps.ensureBooted({});
    const result = await deps.launchIosApp({
      udid: 'drs_42',
      bundleId: 'com.example.app',
      metroPort: 8082,
      devClientScheme: 'myapp',
    });
    expect(result.failed).toBe(true);
    expect(result.code).toBe('STIM_REMOTE_METRO_UNREACHABLE');
  });
});

async function reach(over: Record<string, unknown> = {}, platform: 'ios' | 'android' = 'ios') {
  const context = {
    root,
    label: 'wt',
    sessionName: 'stim-wt-abcdef',
    platform,
    easBin: '/bin/eas',
    agentDeviceBin: '/bin/agent-device',
    publicMetroUrl: null as string | null,
  };
  const result = await ensureMetroReachable({
    ctx: context,
    metroPort: 8085,
    isExpo: false,
    env: {},
    gateOrigin: async () => ({ ok: true as const }),
    ...over,
  } as unknown as Parameters<typeof ensureMetroReachable>[0]);
  return { result, context };
}

describe('the Metro refusal comes before anything billable', () => {
  test('an Expo Router project gates the bundle entry declared by package.json', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ main: 'expo-router/entry' }));
    let entryPoint: string | null = null;
    const { result } = await reach({
      isExpo: true,
      env: { [PUBLIC_METRO_ENV]: 'https://abc.ngrok.app' },
      gateOrigin: async (options: { entryPoint?: string; managed?: boolean }) => {
        expect(options.managed).toBe(false);
        entryPoint = options.entryPoint ?? null;
        return { ok: true as const };
      },
    });

    expect('ok' in result).toBe(true);
    expect(entryPoint).toBe('node_modules/expo-router/entry');
  });
});

describe('a tunnel Stim starts for itself', () => {
  test.each(['managed', 'expo'])(
    'a %s gate failure refuses with the gate stable code, and sets no origin',
    async (kind) => {
      const { result, context } = await reach({
        available: ['cloudflared'],
        isExpo: kind === 'expo',
        tunnelMode: kind === 'expo' ? 'expo' : 'auto',
        readTunnelRecord: () => ({
          kind,
          provider: 'cloudflared',
          pid: 1,
          url: 'https://t.trycloudflare.com',
          port: 8085,
          startedAt: 'T',
        }),
        isTunnelAlive: () => true,
        gateOrigin: async (options: { managed?: boolean }) => {
          expect(options.managed).toBe(true);
          return {
            failed: true as const,
            code: 'STIM_REMOTE_METRO_WRONG',
            reason: 'wrong',
            remedy: 'fix',
          };
        },
      });
      expect('failed' in result).toBe(true);
      assert('failed' in result);
      expect(result.code).toBe('STIM_REMOTE_METRO_WRONG');
      expect(result.remedy).toBe('fix');
      expect(context.publicMetroUrl).toBeNull();
    },
  );
});

describe('a session Stim created is never abandoned', () => {
  const NO_ENDPOINT = JSON.stringify({ id: 'drs_9', remoteConfig: null });

  test('when the stop also fails, the id and the manual command are reported', async () => {
    mockExec({ outputs: { sim: NO_ENDPOINT, 'simulator:get': NO_ENDPOINT }, fail: 'simulator:stop' });
    const booted = await remoteIosDeps(ctx({ existingDaemon: null })).ensureBooted({});
    expect(booted.reason).toContain('eas simulator:stop --id drs_9');
    expect(booted.reason).toContain('bills until its cap');
  });

  test('a connect failure after a create also ends the session', async () => {
    const exec = mockExec({ outputs: { sim: CREATED }, fail: 'connect' });
    const booted = await remoteIosDeps(ctx()).ensureBooted({});
    expect(booted.failed).toBe(true);
    expect(exec.calls.some((c) => c.args[0] === 'simulator:stop')).toBe(true);
  });
});

describe('a re-run does not orphan the session it already has', () => {
  function recordSession(id: string): void {
    ensureWorkspaceStorage(root);
    writeFileSync(workspaceStateFile(root), JSON.stringify({ remoteDevice: { platform: 'ios', sessionId: id } }));
  }

  const LIVE = JSON.stringify({
    id: 'drs_old',
    name: 'stim-wt',
    status: 'IN_PROGRESS',
    remoteConfig: {
      agentDeviceRemoteSessionUrl: 'https://old.eas.dev/daemon',
      agentDeviceRemoteSessionToken: 'tok_old',
    },
  });

  test('a recorded session on the requested model, or a run without --device-type, reuses it', async () => {
    ensureWorkspaceStorage(root);
    writeFileSync(
      workspaceStateFile(root),
      JSON.stringify({ remoteDevice: { platform: 'ios', sessionId: 'drs_old', deviceType: 'iPhone 17 Pro' } }),
    );
    for (const deviceType of ['iPhone 17 Pro', null]) {
      const exec = mockExec({ outputs: { 'simulator:get': LIVE, sim: CREATED } });
      expect((await remoteIosDeps(ctx({ deviceType })).ensureBooted({})).ok).toBe(true);
      expect(exec.calls.some((call) => call.args[0] === 'sim')).toBe(false);
    }
  });

  test('android refuses an iOS session without stopping or replacing it', async () => {
    recordSession('drs_ios');
    const exec = mockExec({ outputs: { sim: CREATED } });

    const booted = await remoteAndroidDeps(ctx()).ensureDeviceBooted({});

    expect(booted.failed).toBe(true);
    expect(booted.code).toBe('STIM_REMOTE_PLATFORM_MISMATCH');
    expect(booted.reason).toContain('drs_ios');
    expect(exec.calls.some((call) => call.args[0] === 'sim')).toBe(false);
    expect(exec.calls.some((call) => call.args[0] === 'simulator:stop')).toBe(false);
  });

  test('a verified terminal recorded session is replaced without another stop', async () => {
    recordSession('drs_dead');
    const exec = mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_dead', name: 'stim-wt', status: 'ERRORED' }),
        sim: CREATED,
      },
    });
    await remoteIosDeps(ctx()).ensureBooted({});
    expect(exec.calls.some((c) => c.args[0] === 'simulator:stop')).toBe(false);
    expect(exec.calls.some((c) => c.args[0] === 'sim')).toBe(true);
  });

  test('a stopped recorded session with an unreconciled claim is not replaced', async () => {
    recordSession('drs_dead');
    const ledgerRoot = join(tmpHome, 'machine-eas');
    await recordEasSessionClaim(
      {
        sessionId: 'drs_dead',
        name: 'stim-wt',
        platform: 'ios',
        workspaceRoot: root,
        workspaceHome: tmpHome,
        stateFile: workspaceStateFile(root),
      },
      ledgerRoot,
    );
    const exec = mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_dead', name: 'stim-wt', status: 'STOPPED' }),
        sim: CREATED,
      },
    });

    const booted = await remoteIosDeps(
      ctx({ easLedgerRoot: ledgerRoot, removeEasSessionClaim: () => false }),
    ).ensureBooted({});

    expect(booted.failed).toBe(true);
    expect(booted.code).toBe('STIM_REMOTE_SESSION_CLEANUP');
    expect(booted.reason).toMatch(/ownership claim.*could not be removed/i);
    expect(exec.calls.some((call) => call.args[0] === 'sim')).toBe(false);
    expect(JSON.parse(readFileSync(workspaceStateFile(root), 'utf-8')).remoteDevice.sessionId).toBe('drs_dead');
  });

  test('an unowned live recorded session is neither stopped nor replaced', async () => {
    recordSession('drs_other');
    const exec = mockExec({
      outputs: {
        'simulator:get': JSON.stringify({ id: 'drs_other', name: 'other-tool', status: 'IN_PROGRESS' }),
        sim: CREATED,
      },
    });

    const booted = await remoteIosDeps(ctx()).ensureBooted({});

    expect(booted.failed).toBe(true);
    expect(exec.calls.some((c) => c.args[0] === 'simulator:stop')).toBe(false);
    expect(exec.calls.some((c) => c.args[0] === 'sim')).toBe(false);
    expect(JSON.parse(readFileSync(workspaceStateFile(root), 'utf-8')).remoteDevice.sessionId).toBe('drs_other');
  });

  test('a failed recorded-session lookup does not create a replacement', async () => {
    recordSession('drs_old');
    const stderr = 'request failed: getaddrinfo ENOTFOUND api.expo.dev';
    const error = Object.assign(new Error(stderr), { stderr });
    const exec = mockExec({ errors: { 'simulator:get': error }, outputs: { sim: CREATED } });

    const booted = await remoteIosDeps(ctx()).ensureBooted({});

    expect(booted.failed).toBe(true);
    expect(exec.calls.some((c) => c.args[0] === 'simulator:stop')).toBe(false);
    expect(exec.calls.some((c) => c.args[0] === 'sim')).toBe(false);
    expect(JSON.parse(readFileSync(workspaceStateFile(root), 'utf-8')).remoteDevice.sessionId).toBe('drs_old');
  });
});

describe("the alert Stim's own url open raises", () => {
  test('a dev-client launch accepts it, so the bundle can actually load', async () => {
    const exec = mockExec({ outputs: { sim: CREATED } });
    const deps = remoteIosDeps(ctx({ existingDaemon: LOOPBACK, tunnelMode: 'off' }));
    await deps.ensureBooted({});
    await deps.launchIosApp({ udid: 'drs_42', bundleId: 'com.example.app', metroPort: 8082, devClientScheme: 'myapp' });
    const after = exec.calls.map((c) => c.args.slice(0, 2).join(' '));
    expect(after).toContain('alert accept');
    expect(after.indexOf('alert accept')).toBeGreaterThan(after.indexOf('open com.example.app'));
  });
});

describe('a release-shaped remote launch', () => {
  test('android release launches the same way', async () => {
    const exec = mockExec({ outputs: { sim: CREATED } });
    const deps = remoteAndroidDeps(ctx());
    await deps.ensureDeviceBooted({});
    const r = await deps.launch({ serial: 'drs_42', packageName: 'com.example.app', metroPort: null });
    expect(r.ok).toBe(true);
    expect(exec.calls.find((c) => c.args[0] === 'open')?.args).not.toContain('--metro-host');
  });
});

test('concurrent recorded-session cleanup verifies the first stop before another cleanup proceeds', async () => {
  let stopped = false;
  let stops = 0;
  const exec = mockExec();
  exec.runFileAsync = async (_file, args) => {
    if (args[0] === 'simulator:get') {
      const status = stopped ? 'STOPPED' : 'IN_PROGRESS';
      await new Promise((resolve) => setTimeout(resolve, 10));
      return JSON.stringify({ id: 'drs_42', name: 'stim-wt', status });
    }
    if (args[0] === 'simulator:stop') {
      stops += 1;
      stopped = true;
      return JSON.stringify({ id: 'drs_42', status: 'STOPPED' });
    }
    return '';
  };
  const end = () =>
    endRecordedSession({
      root,
      sessionId: 'drs_42',
      easBin: '/bin/eas',
      lookupAgentDevice: () => ({ command: '/bin/agent-device', args: [], source: 'path' }),
      ledgerRoot: tmpHome,
    });
  const results = await Promise.all([end(), end()]);
  expect(results).toEqual([
    { status: 'torn-down', reason: undefined },
    { status: 'torn-down', reason: undefined },
  ]);
  expect(stops).toBe(1);
});

test('a recorded session past its expiry is ended regardless of eas-cli; one inside it or with no expiry is kept', async () => {
  const ledgerRoot = join(tmpHome, 'machine-eas');
  const run = async (record: Record<string, unknown>, easBin: string | null = null) => {
    ensureWorkspaceStorage(root);
    writeFileSync(
      workspaceStateFile(root),
      JSON.stringify({ remoteDevice: { platform: 'ios', sessionId: 'drs_cap', ...record } }),
    );
    await recordEasSessionClaim(
      {
        sessionId: 'drs_cap',
        name: 'stim-wt',
        platform: 'ios',
        workspaceRoot: root,
        workspaceHome: tmpHome,
        stateFile: workspaceStateFile(root),
      },
      ledgerRoot,
    );
    const result = await endRecordedSession({ root, sessionId: 'drs_cap', easBin, ledgerRoot });
    return { status: result.status, claimed: readEasSessionLedger(ledgerRoot).claims.has('drs_cap') };
  };

  expect(await run({ expiresAt: new Date(Date.now() - 1000).toISOString() })).toEqual({
    status: 'torn-down',
    claimed: false,
  });
  mockExec({ fail: '/fake/eas' });
  expect(await run({ expiresAt: new Date(Date.now() - 1000).toISOString() }, '/fake/eas')).toEqual({
    status: 'torn-down',
    claimed: false,
  });
  expect(await run({ expiresAt: new Date(Date.now() + 60_000).toISOString() })).toEqual({
    status: 'failed',
    claimed: true,
  });
  expect(await run({})).toEqual({ status: 'failed', claimed: true });
});

test('the expiry is taken after the lock wait and the boot, from the cap and the injected clock', async () => {
  let at = Date.parse('2026-11-24T10:00:00.000Z');
  let patch: Record<string, unknown> | undefined;
  await ensureRemoteBootOwned({
    root,
    platform: 'ios',
    sessionName: 'stim-wt',
    startedAt: new Date(at).toISOString(),
    maxDurationMinutes: 30,
    boot: async () => {
      at += 40 * 60_000;
      return { ok: true };
    },
    createdSessionId: () => 'drs_late',
    abandonCreatedSession: () => ({ ok: true, sessionId: 'drs_late' }),
    writeState: (_root, next) => {
      patch = next;
    },
    ledgerRoot: join(tmpHome, 'machine-eas'),
    now: () => at,
  });
  expect(patch).toEqual({
    remoteDevice: {
      platform: 'ios',
      sessionId: 'drs_late',
      startedAt: '2026-11-24T10:00:00.000Z',
      expiresAt: '2026-11-24T11:15:00.000Z',
    },
  });
});

test('remoteSessionExpired is true only strictly past a recorded expiry', () => {
  const record = { platform: 'ios' as const, sessionId: 'drs_x', startedAt: null, webPreviewUrl: null };
  const expiresAt = '2026-11-24T11:15:00.000Z';
  const at = Date.parse(expiresAt);
  expect(remoteSessionExpired({ ...record, expiresAt }, at)).toBe(false);
  expect(remoteSessionExpired({ ...record, expiresAt }, at + 1)).toBe(true);
  expect(remoteSessionExpired(record, at + 1e12)).toBe(false);
});

test.each(['live', 'prefix', 'absent', 'list-fails', 'printed', 'ordinary'])(
  'create cleanup contract: %s',
  async (mode) => {
    resetExecutor();
    const easBin = join(root, 'delayed-eas.cjs');
    const marker = join(root, 'created');
    const calls = join(root, 'calls');
    writeFileSync(
      easBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[0] === 'sim') {
  ${mode === 'ordinary' ? "process.stderr.write('ordinary failure'); process.exit(1);" : ''}
  ${mode === 'printed' ? `process.stdout.write(${JSON.stringify(CREATED)});` : ''}
  fs.writeFileSync(${JSON.stringify(marker)}, 'ready');
  setInterval(() => {}, 1000);
} else if (args[0] === 'simulator:list') {
  ${mode === 'list-fails' ? "process.stderr.write('offline'); process.exit(1);" : ''}
  process.stdout.write(JSON.stringify({sessions: ${mode === 'absent' ? '[]' : `[{id:'drs_42',name:'stim-wt-abcdef${mode === 'prefix' ? '-other' : ''}',status:'NEW'}]`}, pageInfo:{hasNextPage:false,endCursor:null}}));
} else if (args[0] === 'simulator:stop') {
  process.stdout.write(JSON.stringify({id:'drs_42',status:'STOPPED'}));
}
`,
    );
    chmodSync(easBin, 0o755);
    const controller = new AbortController();
    watchFile(marker, { interval: 10 }, (stat) => {
      if (stat.size) controller.abort();
    });
    try {
      const result = await remoteIosDeps(
        ctx({ easBin, operation: processContext(root, controller.signal) }),
      ).ensureBooted({});
      const invoked: string[][] = readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const listed = invoked.filter((args) => args[0] === 'simulator:list');
      const stopped = invoked.filter((args) => args[0] === 'simulator:stop');
      expect(result.failed).toBe(true);
      if (mode === 'ordinary' || mode === 'printed') assert.deepStrictEqual(listed, []);
      else
        assert.deepStrictEqual(listed, [
          [
            'simulator:list',
            '--name',
            'stim-wt-abcdef',
            '--status',
            'new',
            '--status',
            'queued',
            '--status',
            'starting',
            '--status',
            'in-progress',
            '--limit',
            '100',
            '--json',
            '--non-interactive',
          ],
        ]);
      if (mode === 'live' || mode === 'printed') {
        assert.strictEqual(stopped.length, 1);
        assert(stopped[0]?.includes('drs_42'));
        assert(result.reason?.includes('drs_42'));
        assert.strictEqual(result.code, undefined);
      } else assert.deepStrictEqual(stopped, []);
      if (mode === 'prefix' || mode === 'absent')
        assert(result.reason?.includes('EAS lists no live session named stim-wt-abcdef.'));
      if (mode === 'list-fails') {
        assert.strictEqual(result.code, 'STIM_REMOTE_SESSION_CLEANUP');
        assert.strictEqual(
          result.remedy,
          'Run `eas simulator:list --name stim-wt-abcdef` and stop any live session with `eas simulator:stop --id <id>`.',
        );
      }
      if (mode === 'ordinary') assert(result.reason?.includes('eas sim failed:'));
    } finally {
      unwatchFile(marker);
    }
  },
);

test('a SIGTERM during an EAS create in a native run drains until the session it created is stopped', async () => {
  resetExecutor();
  const easBin = join(root, 'terminated-eas.cjs');
  const marker = join(root, 'terminated-created');
  const calls = join(root, 'terminated-calls');
  writeFileSync(
    easBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[0] === 'sim') {
  fs.writeFileSync(${JSON.stringify(marker)}, 'ready');
  setInterval(() => {}, 1000);
} else if (args[0] === 'simulator:list') {
  process.stdout.write(JSON.stringify({sessions: [{id:'drs_42',name:'stim-wt-abcdef',status:'NEW'}], pageInfo:{hasNextPage:false,endCursor:null}}));
} else if (args[0] === 'simulator:stop') {
  process.stdout.write(JSON.stringify({id:'drs_42',status:'STOPPED'}));
}
`,
  );
  chmodSync(easBin, 0o755);
  const operation = processOperation(root);
  operationState(operation.context).runSignal = new AbortController().signal;
  const kill = process.kill.bind(process);
  const raised = vi
    .spyOn(process, 'kill')
    .mockImplementation((target, signal) => (target === process.pid ? true : kill(target, signal)));
  const exited = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
  watchFile(marker, { interval: 10 }, (stat) => {
    if (stat.size) operation.cancel('SIGTERM');
  });
  try {
    const result = await ensureRemoteBootOwned({
      root,
      platform: 'ios',
      sessionName: 'stim-wt-abcdef',
      startedAt: '2026-08-28T00:00:00.000Z',
      operation: operation.context,
      boot: () => remoteIosDeps(ctx({ easBin, operation: operation.context })).ensureBooted({}),
      createdSessionId: () => null,
      abandonCreatedSession: () => ({ ok: true, sessionId: 'drs_42' }),
      writeState: () => {},
      withProjectLock: async (_project, fn) => fn(),
      withLock: async (_project, fn) => fn(),
      ledgerRoot: join(tmpHome, 'machine-eas'),
    });
    expect(raised).not.toHaveBeenCalledWith(process.pid, expect.anything());
    expect(exited).not.toHaveBeenCalled();
    expect(result).toMatchObject({ failed: true, reason: expect.stringContaining('drs_42 was stopped') });
    const invoked: string[][] = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(invoked.filter((args) => args[0] === 'simulator:stop')).toHaveLength(1);
    expect(operation.interrupted()).toBe(143);
    expect(cancelledFailure(operation.context, 'ios', { code: 'STIM_NO_DEVICE' })).toMatchObject({
      code: 'STIM_CANCELLED',
    });
  } finally {
    unwatchFile(marker);
    raised.mockRestore();
    exited.mockRestore();
    operation.dispose();
  }
});

test('a SIGTERM while an EAS create returns a session keeps the native run cancelled', async () => {
  const operation = processOperation(root);
  operationState(operation.context).runSignal = new AbortController().signal;
  const kill = process.kill.bind(process);
  const raised = vi
    .spyOn(process, 'kill')
    .mockImplementation((target, signal) => (target === process.pid ? true : kill(target, signal)));
  const exited = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
  try {
    await ensureRemoteBootOwned({
      root,
      platform: 'ios',
      sessionName: 'stim-wt-abcdef',
      startedAt: '2026-08-28T00:00:00.000Z',
      operation: operation.context,
      boot: async () => {
        operation.cancel('SIGTERM');
        return { ok: true };
      },
      createdSessionId: () => 'drs_77',
      abandonCreatedSession: () => ({ ok: true, sessionId: 'drs_77' }),
      writeState: () => {},
      withProjectLock: async (_project, fn) => fn(),
      withLock: async (_project, fn) => fn(),
      ledgerRoot: join(tmpHome, 'machine-eas-terminated-ok'),
    });
    expect(raised).not.toHaveBeenCalledWith(process.pid, expect.anything());
    expect(exited).not.toHaveBeenCalled();
    expect(operationState(operation.context).runSignal?.aborted).toBe(true);
    expect(cancelledFailure(operation.context, 'ios', { code: undefined })).toMatchObject({
      code: 'STIM_CANCELLED',
    });
  } finally {
    raised.mockRestore();
    exited.mockRestore();
    operation.dispose();
  }
});
