import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { localAgentDeviceArgs, planAgentDevice } from '@stim-cli/agent-driver-agent-device/plan';
import { planArgent } from '@stim-cli/agent-driver-argent/plan';
import type { AgentDeviceInvocation } from '@stim-cli/agent-driver-agent-device/agent-device-bin';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import {
  deviceRouterSessionName,
  agentDeviceRouterSupport,
  formatMaxUsd,
  parseAuthStatus,
  parseConnectCloudOutput,
  parseConnectionStatus,
  parseDisconnectCloudOutput,
  pendingDeviceRouterSessionId,
} from '../engine/devicerouter.ts';
import {
  endRecordedSession,
  ensureMetroReachable,
  ensureRemoteBootOwned,
  remoteAndroidDeps,
  remoteIosDeps,
  resolveRemoteContext,
} from '../engine/device-remote.ts';
import { readEasSessionLedger } from '../engine/eas-session-ledger.ts';
import { readRemoteSession } from '../stimd/metro/state.ts';
import { remoteDeviceLine, remoteDeviceState } from '../status.ts';
import { saveConfig } from '../workspace/config.ts';
import { ensureWorkspaceStorage } from '../workspace/paths.ts';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';
import { workspaceDevices } from '../commands/workspace-device.ts';

let home: string;
let root: string;
const prevHome = process.env.STIM_HOME;

function fakeAgentDevice(): AgentDeviceInvocation {
  return { command: 'agent-device', args: [], source: 'path' };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-dr-home-'));
  root = mkdtempSync(join(tmpdir(), 'stim-dr-app-'));
  process.env.STIM_HOME = home;
  ensureWorkspaceStorage(root);
  saveConfig({ projects: {}, repos: {} });
});

afterEach(() => {
  resetExecutor();
  if (prevHome === undefined) delete process.env.STIM_HOME;
  else process.env.STIM_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

test('version and JSON parsers enforce DeviceRouter contracts', () => {
  expect(agentDeviceRouterSupport('0.21.47')).toEqual({ supported: false, version: '0.21.47' });
  expect(agentDeviceRouterSupport('0.22.4')).toEqual({ supported: true, version: '0.22.4' });
  expect(agentDeviceRouterSupport('agent-device 0.23.0')).toEqual({ supported: true, version: '0.23.0' });
  expect(parseAuthStatus('{"success":true,"data":{"authenticated":true,"source":"cli"}}')).toEqual({
    ok: true,
    authenticated: true,
    source: 'cli',
  });
  expect(parseAuthStatus('{"success":true,"data":{"authenticated":false,"source":"none"}}')).toEqual({
    ok: true,
    authenticated: false,
    source: null,
  });
  expect(
    parseAuthStatus('{"success":true,"data":{"authenticated":true,"source":"cli-session","expired":true}}'),
  ).toEqual({
    ok: true,
    authenticated: false,
    source: 'cli-session',
    reason: 'agent-device CLI session is expired',
  });
  expect(formatMaxUsd(1)).toBe('1.00');
  expect(formatMaxUsd(0.5)).toBe('0.50');
  expect(formatMaxUsd(1.006)).toBe('1.006');
  expect(formatMaxUsd(0.123456)).toBe('0.123456');
  expect(formatMaxUsd(1.0000009)).toBe('1.00');
  expect(formatMaxUsd(1.0000009999999)).toBe('1.00');
  expect(parseConnectCloudOutput('not json', 's1')).toMatchObject({ ok: false, cleanupUnconfirmed: true });
  expect(parseConnectCloudOutput('{"success":false,"error":{}}', 's1')).toMatchObject({
    ok: false,
    cleanupUnconfirmed: true,
  });
  expect(
    parseConnectionStatus(
      '{"success":true,"data":{"connected":true,"cloudSessionId":"dr-1","deadlineAt":"2030-01-01T00:00:00.000Z"}}',
    ),
  ).toEqual({
    ok: true,
    connected: true,
    cloudSessionId: 'dr-1',
    deadlineAt: '2030-01-01T00:00:00.000Z',
  });
  expect(parseConnectionStatus('{"success":true,"data":{"connected":false,"session":"s1"}}')).toEqual({
    ok: true,
    connected: false,
    cloudSessionId: null,
    deadlineAt: null,
  });
  expect(
    parseDisconnectCloudOutput('{"success":true,"data":{"connected":false,"session":"s1","released":true}}'),
  ).toEqual({ ok: true, released: true });
  expect(parseDisconnectCloudOutput('{"success":true,"data":{"connected":false,"session":"s1"}}')).toEqual({
    ok: true,
    released: false,
  });
  expect(
    parseDisconnectCloudOutput(
      '{"success":true,"data":{"connected":false,"session":"s1","released":false,"forgotten":true}}',
    ),
  ).toMatchObject({ ok: false });
  expect(
    parseConnectCloudOutput(
      JSON.stringify({
        success: false,
        error: { code: 'COMMAND_FAILED', message: 'timeout', details: { cleanup: 'unconfirmed' } },
      }),
      's1',
    ),
  ).toMatchObject({ ok: false, cleanupUnconfirmed: true });
});

test('resolveRemoteContext gates devicerouter on agent-device >= 0.22.4, auth, and cap settings without eas-cli', async () => {
  const old = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.21.47',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'cli' }),
  });
  expect(old).toMatchObject({ code: 'STIM_REMOTE_DEVICEROUTER_UNAVAILABLE' });

  const loggedOut = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: false, source: null }),
  });
  expect(loggedOut).toMatchObject({ code: 'STIM_REMOTE_DEVICEROUTER_UNAVAILABLE' });

  saveConfig({ projects: {}, repos: {}, remote: { deviceRouterMaxMinutes: 0 } });
  const badMinutes = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'cli' }),
  });
  expect(badMinutes).toMatchObject({ code: 'STIM_BAD_ARG', failed: expect.stringContaining('deviceRouterMaxMinutes') });

  saveConfig({ projects: {}, repos: {}, remote: { deviceRouterMaxMinutes: 10, deviceRouterMaxUsd: 0.5 } });
  const ok = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    deviceType: 'iPhone 16',
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'env' }),
  });
  expect(ok).toMatchObject({
    ctx: {
      backend: 'devicerouter',
      sessionName: deviceRouterSessionName(root, 'ios'),
      maxDurationMinutes: 10,
      maxUsd: 0.5,
      deviceType: 'iPhone 16',
    },
  });
});

test('devicerouter books with caps, installs, launches self-contained app, records state without EAS ledger, and disconnects cleanly', async () => {
  const calls: string[][] = [];
  const sessionName = deviceRouterSessionName(root, 'ios');
  const deadlineAt = new Date(Date.now() + 15 * 60_000).toISOString();
  setExecutor({
    ...getExecutor(),
    runFileAsync: async (_file: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'connect') {
        return JSON.stringify({
          success: true,
          data: {
            session: sessionName,
            cloudSessionId: 'dr-sess-1',
            vendor: 'expo',
            deadlineAt,
            ready: true,
            grantedDevice: { model: 'iPhone 16', osVersion: '18.5' },
          },
        });
      }
      if (args[0] === 'disconnect') {
        return JSON.stringify({
          success: true,
          data: { connected: false, session: sessionName, released: true },
        });
      }
      return '';
    },
  });

  const resolved = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'cli' }),
  });
  if (!('ctx' in resolved)) throw new Error(resolved.failed);
  const deps = remoteIosDeps(resolved.ctx);

  const booted = await ensureRemoteBootOwned({
    root,
    platform: 'ios',
    backend: 'devicerouter',
    sessionName: deps.ctx.sessionName,
    startedAt: new Date().toISOString(),
    maxDurationMinutes: deps.ctx.maxDurationMinutes ?? null,
    boot: () => deps.ensureBooted(),
    createdSessionId: deps.createdSessionId,
    abandonCreatedSession: deps.abandonCreatedSession,
    sessionVendor: deps.sessionVendor,
    sessionExpiresAt: deps.sessionExpiresAt,
    activeSessionName: deps.activeSessionName,
    writeState: (r, patch) => writeWorkspaceState(r, patch),
  });
  expect(booted).toEqual({ ok: true, udid: 'dr-sess-1' });
  expect(calls[0]).toEqual([
    'connect',
    'cloud',
    '--platform',
    'ios',
    '--session',
    sessionName,
    '--max-minutes',
    '15',
    '--max-usd',
    '1.00',
    '--needs',
    'app-install',
    '--no-login',
    '--json',
  ]);
  expect(readEasSessionLedger().claims.size).toBe(0);
  expect(readRemoteSession(root)).toMatchObject({
    backend: 'devicerouter',
    platform: 'ios',
    sessionId: 'dr-sess-1',
    sessionName,
    vendor: 'expo',
    expiresAt: deadlineAt,
  });

  const installed = await deps.installIosApp({ udid: 'dr-sess-1', appPath: '/tmp/App.app' });
  expect(installed).toEqual({ ok: true, appPath: '/tmp/App.app' });
  expect(calls[1]).toEqual(['install', '/tmp/App.app', '--session', sessionName]);

  const launched = await deps.launchIosApp({ udid: 'dr-sess-1', bundleId: 'com.demo.app', metroPort: null });
  expect(launched).toEqual({ ok: true, mode: 'launch' });
  expect(calls[2]).toEqual(['open', 'com.demo.app', '--relaunch', '--session', sessionName]);

  const state = remoteDeviceState(readRemoteSession(root), { claims: new Map(), safe: true }, root);
  expect(state).toMatchObject({ backend: 'devicerouter', sessionId: 'dr-sess-1', state: 'claimed' });
  if (!state) throw new Error('expected devicerouter remote device state');
  expect(remoteDeviceLine(state)).toContain('DeviceRouter session dr-sess-1 billable');

  const tornDown = await endRecordedSession({
    root,
    sessionId: 'dr-sess-1',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
  });
  expect(tornDown).toEqual({ status: 'torn-down' });
  expect(calls[3]).toEqual(['disconnect', '--session', sessionName, '--shutdown', '--json']);
});

test('ambiguous disconnect fails teardown so workspace state is kept for retry, and expired sessions confirm disconnect before rebooking', async () => {
  const sessionName = deviceRouterSessionName(root, 'android');
  const expired = new Date(Date.now() - 60_000).toISOString();
  writeWorkspaceState(root, {
    remoteDevice: {
      backend: 'devicerouter',
      platform: 'android',
      sessionId: 'dr-old',
      sessionName,
      startedAt: expired,
      expiresAt: expired,
    },
  });
  setExecutor({
    ...getExecutor(),
    runFileAsync: async (_file: string, args: string[]) => {
      if (args[0] === 'disconnect') {
        return JSON.stringify({
          success: false,
          error: { code: 'COMMAND_FAILED', message: 'broker unreachable' },
        });
      }
      throw new Error(`unexpected call: ${args.join(' ')}`);
    },
  });

  const stopRes = await endRecordedSession({
    root,
    sessionId: 'dr-old',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
  });
  expect(stopRes.status).toBe('failed');
  expect(stopRes.reason).toContain('broker unreachable');

  const resolved = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'android',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'cli' }),
  });
  if (!('ctx' in resolved)) throw new Error(resolved.failed);
  const rebook = await remoteAndroidDeps(resolved.ctx).ensureDeviceBooted();
  expect(rebook).toMatchObject({ failed: true, code: 'STIM_REMOTE_SESSION_CLEANUP' });
  expect(readRemoteSession(root)?.sessionId).toBe('dr-old');
});

test('refuses backend mismatch without double-booking and refuses tailnet-only Metro tunnel', async () => {
  writeWorkspaceState(root, {
    remoteDevice: {
      backend: 'eas',
      platform: 'ios',
      sessionId: 'eas-live-1',
      startedAt: new Date().toISOString(),
    },
  });
  const resolved = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'cli' }),
  });
  if (!('ctx' in resolved)) throw new Error(resolved.failed);
  const booted = await remoteIosDeps(resolved.ctx).ensureBooted();
  expect(booted).toMatchObject({ failed: true, code: 'STIM_REMOTE_BACKEND_MISMATCH' });

  const metro = await ensureMetroReachable({
    ctx: resolved.ctx,
    metroPort: 8081,
    isExpo: false,
    tunnelMode: 'tailscale',
    available: ['tailscale'],
  });
  expect(metro).toMatchObject({ failed: expect.stringContaining('DeviceRouter') });

  const metroOff = await ensureMetroReachable({
    ctx: resolved.ctx,
    metroPort: 8081,
    isExpo: false,
    tunnelMode: 'off',
    available: [],
  });
  expect(metroOff).toMatchObject({ failed: expect.stringContaining('metro.tunnel is "off"') });
});

test('teardown requires affirmative release or verified expiry and preserves recorded stateDir', async () => {
  const sessionName = deviceRouterSessionName(root, 'ios');
  const future = new Date(Date.now() + 15 * 60_000).toISOString();
  const seenEnvs: Array<Record<string, string | undefined> | undefined> = [];
  writeWorkspaceState(root, {
    remoteDevice: {
      backend: 'devicerouter',
      platform: 'ios',
      sessionId: 'dr-live-1',
      sessionName,
      stateDir: '/custom/agent-device-state',
      startedAt: new Date().toISOString(),
      expiresAt: future,
    },
  });
  setExecutor({
    ...getExecutor(),
    runFileAsync: async (_file: string, _args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      seenEnvs.push(options?.env);
      return JSON.stringify({ success: true, data: { connected: false, session: sessionName } });
    },
  });
  const missingLocal = await endRecordedSession({
    root,
    sessionId: 'dr-live-1',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
  });
  expect(missingLocal.status).toBe('failed');
  expect(missingLocal.reason).toContain('no local cloud connection');
  expect(seenEnvs[0]?.AGENT_DEVICE_STATE_DIR).toBe('/custom/agent-device-state');

  const expired = new Date(Date.now() - 60_000).toISOString();
  writeWorkspaceState(root, {
    remoteDevice: {
      backend: 'devicerouter',
      platform: 'ios',
      sessionId: 'dr-expired-1',
      sessionName,
      startedAt: expired,
      expiresAt: expired,
    },
  });
  const expiredTeardown = await endRecordedSession({
    root,
    sessionId: 'dr-expired-1',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
  });
  expect(expiredTeardown).toEqual({ status: 'torn-down' });
});

test('interrupted first booking keeps a pending record for stim stop until disconnect confirms release', async () => {
  const sessionName = deviceRouterSessionName(root, 'ios');
  let disconnectAttempts = 0;
  setExecutor({
    ...getExecutor(),
    runFileAsync: async (_file: string, args: string[]) => {
      if (args[0] === 'connect') {
        throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      }
      if (args[0] === 'disconnect') {
        disconnectAttempts += 1;
        if (disconnectAttempts === 1) {
          return JSON.stringify({ success: true, data: { connected: false, session: sessionName } });
        }
        return JSON.stringify({ success: true, data: { connected: false, session: sessionName, released: true } });
      }
      throw new Error(`unexpected call: ${args.join(' ')}`);
    },
  });

  const resolved = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'cli' }),
  });
  if (!('ctx' in resolved)) throw new Error(resolved.failed);
  const booted = await remoteIosDeps(resolved.ctx).ensureBooted();
  expect(booted).toMatchObject({ failed: true, code: 'STIM_REMOTE_SESSION_CLEANUP' });

  const pending = readRemoteSession(root);
  expect(pending).toMatchObject({
    backend: 'devicerouter',
    sessionId: pendingDeviceRouterSessionId(sessionName),
    sessionName,
    pending: true,
  });
  expect(workspaceDevices(null, readWorkspaceState(root))).toEqual([]);
  expect(remoteDeviceState(pending, { claims: new Map(), safe: true }, root)).toMatchObject({ state: 'unknown' });

  const recovered = await endRecordedSession({
    root,
    sessionId: pendingDeviceRouterSessionId(sessionName),
    easBin: null,
    lookupAgentDevice: fakeAgentDevice,
  });
  expect(recovered).toEqual({ status: 'torn-down' });
});

test('killed connect keeps pending record, relative stateDir resolves absolute, and replacement keeps recorded stateDir', async () => {
  const sessionName = deviceRouterSessionName(root, 'ios');
  const resolvedRel = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    env: { AGENT_DEVICE_STATE_DIR: './rel-state' },
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: () => ({ ok: true, authenticated: true, source: 'cli' }),
  });
  expect(resolvedRel).toMatchObject({ ctx: { stateDir: join(root, 'rel-state') } });

  setExecutor({
    ...getExecutor(),
    runFileAsync: async (_file: string, args: string[]) => {
      if (args[0] === 'connect') throw new Error('killed by SIGTERM');
      return JSON.stringify({ success: true, data: { connected: false, session: sessionName } });
    },
  });
  if (!('ctx' in resolvedRel)) throw new Error(resolvedRel.failed);
  const killed = await remoteIosDeps(resolvedRel.ctx).ensureBooted();
  expect(killed).toMatchObject({ failed: true, code: 'STIM_REMOTE_SESSION_CLEANUP' });
  expect(readRemoteSession(root)).toMatchObject({
    sessionId: pendingDeviceRouterSessionId(sessionName),
    pending: true,
    stateDir: join(root, 'rel-state'),
  });

  const recordedStateDir = join(root, 'original-state');
  const oldExpires = new Date(Date.now() + 60_000).toISOString();
  writeWorkspaceState(root, {
    remoteDevice: {
      backend: 'devicerouter',
      platform: 'ios',
      sessionId: 'dr-old-id',
      sessionName,
      stateDir: recordedStateDir,
      startedAt: new Date().toISOString(),
      expiresAt: oldExpires,
    },
  });
  const inFlight: { record: ReturnType<typeof readRemoteSession> } = { record: null };
  setExecutor({
    ...getExecutor(),
    runFileAsync: async (_file: string, args: string[]) => {
      if (args[0] === 'connect') {
        inFlight.record = readRemoteSession(root);
        return JSON.stringify({
          success: true,
          data: {
            session: sessionName,
            cloudSessionId: 'dr-replacement-id',
            vendor: 'expo',
            deadlineAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            ready: true,
          },
        });
      }
      return '';
    },
  });
  let authStateDir: string | null | undefined;
  const callerDifferent = await resolveRemoteContext({
    root,
    backend: 'devicerouter',
    platform: 'ios',
    easBin: null,
    env: { AGENT_DEVICE_STATE_DIR: join(root, 'other-state') },
    lookupAgentDevice: fakeAgentDevice,
    readAgentDeviceVersion: () => '0.22.4',
    checkDeviceRouterAuth: (_bin, _args, _root, _op, stateDir) => {
      authStateDir = stateDir;
      return { ok: true, authenticated: true, source: 'cli' };
    },
  });
  expect(authStateDir).toBe(recordedStateDir);
  if (!('ctx' in callerDifferent)) throw new Error(callerDifferent.failed);
  const deps = remoteIosDeps(callerDifferent.ctx);
  await ensureRemoteBootOwned({
    root,
    platform: 'ios',
    backend: 'devicerouter',
    sessionName: deps.ctx.sessionName,
    startedAt: new Date().toISOString(),
    maxDurationMinutes: 15,
    boot: () => deps.ensureBooted(),
    createdSessionId: deps.createdSessionId,
    abandonCreatedSession: deps.abandonCreatedSession,
    webPreviewUrl: deps.webPreviewUrl,
    sessionVendor: deps.sessionVendor,
    sessionExpiresAt: deps.sessionExpiresAt,
    sessionStateDir: deps.activeStateDir,
    activeSessionName: deps.activeSessionName,
    writeState: writeWorkspaceState,
  });
  expect(inFlight.record).toMatchObject({
    sessionId: 'dr-old-id',
    pending: true,
    stateDir: recordedStateDir,
  });
  expect(Date.parse(inFlight.record?.expiresAt ?? '')).toBeGreaterThan(Date.parse(oldExpires));
  expect(readRemoteSession(root)).toMatchObject({
    sessionId: 'dr-replacement-id',
    stateDir: recordedStateDir,
  });
  expect(readRemoteSession(root)?.pending).toBe(false);
});

test('stim agent-device pins DeviceRouter --session and stim argent refuses DeviceRouter sessions', () => {
  const sessionName = deviceRouterSessionName(root, 'ios');
  writeWorkspaceState(root, {
    remoteDevice: {
      backend: 'devicerouter',
      platform: 'ios',
      sessionId: 'dr-1',
      sessionName,
      vendor: 'limrun',
      startedAt: new Date().toISOString(),
    },
  });
  const devices = workspaceDevices(null, readWorkspaceState(root));
  expect(devices).toEqual([
    expect.objectContaining({
      kind: 'devicerouter',
      platform: 'ios',
      slot: 'default',
      sessionId: 'dr-1',
      session: sessionName,
    }),
  ]);

  const plan = planAgentDevice(devices, ['snapshot', '-i']);
  if ('refusal' in plan) throw new Error(plan.refusal.message);
  expect(localAgentDeviceArgs(plan, 'fallback', '/unused')).toEqual({
    args: ['snapshot', '-i', '--session', sessionName],
    session: null,
  });

  const foreignSession = planAgentDevice(devices, ['snapshot', '--session', 'other']);
  if ('refusal' in foreignSession) throw new Error(foreignSession.refusal.message);
  expect(localAgentDeviceArgs(foreignSession, 'fallback', '/unused')).toMatchObject({
    refusal: { code: 'STIM_BAD_ARG' },
  });

  expect(planAgentDevice(devices, ['snapshot', '--remote-config', '/tmp/a.json'])).toMatchObject({
    refusal: { code: 'STIM_BAD_ARG' },
  });

  const sessionlessPlan = planAgentDevice(devices, ['device', 'status']);
  if ('refusal' in sessionlessPlan) throw new Error(sessionlessPlan.refusal.message);
  expect(localAgentDeviceArgs(sessionlessPlan, 'fallback', '/unused')).toMatchObject({
    refusal: { code: 'STIM_BAD_ARG' },
  });

  expect(planArgent(devices, ['describe'])).toMatchObject({
    refusal: { code: 'STIM_NO_DEVICE', remedy: expect.stringContaining('DeviceRouter') },
  });
});
