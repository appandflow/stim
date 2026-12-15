import { workspaceId } from '../workspace/paths.ts';

export const MIN_DEVICEROUTER_AGENT_DEVICE_VERSION = '0.22.4';

const MIN_PARTS = [0, 22, 4] as const;

export interface AgentDeviceVersionCheck {
  supported: boolean;
  version: string | null;
}

export function agentDeviceRouterSupport(versionOutput: string | null | undefined): AgentDeviceVersionCheck {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(versionOutput ?? '');
  if (!match) return { supported: false, version: null };
  const [major, minor, patch] = match.slice(1).map(Number);
  const [wantMajor, wantMinor, wantPatch] = MIN_PARTS;
  const supported =
    major !== wantMajor
      ? Number(major) > wantMajor
      : minor !== wantMinor
        ? Number(minor) > wantMinor
        : Number(patch) >= wantPatch;
  return { supported, version: match[0] };
}

export function deviceRouterSessionName(root: string, platform: 'ios' | 'android'): string {
  return `stim-dr-${workspaceId(root)}-${platform}`;
}

export function pendingDeviceRouterSessionId(sessionName: string): string {
  return `pending:${sessionName}`;
}

function exactDecimalParts(value: number): { whole: string; frac: string } {
  const raw = String(value).toLowerCase();
  const [mantissa = '0', expPart] = raw.split('e');
  const exp = expPart ? Number.parseInt(expPart, 10) : 0;
  const dot = mantissa.indexOf('.');
  const digits = (dot === -1 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1)).replace(/^0+/, '') || '0';
  const fracLen = dot === -1 ? 0 : mantissa.length - dot - 1;
  const point = digits.length - fracLen + exp;
  if (point <= 0) {
    return { whole: '0', frac: '0'.repeat(-point) + digits };
  }
  if (point >= digits.length) {
    return { whole: digits + '0'.repeat(point - digits.length), frac: '' };
  }
  return { whole: digits.slice(0, point), frac: digits.slice(point) };
}

// agent-device parses --max-usd into integer USD micros (at most 6 decimal places).
// Floor rather than round so a booking never exceeds the configured machine spend cap.
export function formatMaxUsd(maxUsd: number): string {
  const { whole, frac } = exactDecimalParts(maxUsd);
  const frac6 = frac.slice(0, 6).padEnd(6, '0');
  const trimmed = frac6.replace(/0+$/, '');
  return `${whole}.${trimmed.length < 2 ? frac6.slice(0, 2) : trimmed}`;
}

export function connectionStatusArgs(sessionName: string): string[] {
  return ['connection', 'status', '--session', sessionName, '--json'];
}

export type ConnectionStatusResult =
  | {
      ok: true;
      connected: boolean;
      cloudSessionId: string | null;
      deadlineAt: string | null;
    }
  | { ok: false; reason: string };

export function parseConnectionStatus(stdout: string): ConnectionStatusResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: 'agent-device connection status returned invalid JSON' };
  }
  if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.data)) {
    return { ok: false, reason: 'agent-device connection status did not succeed' };
  }
  const data = parsed.data;
  const cloudSessionId =
    typeof data.cloudSessionId === 'string' && data.cloudSessionId.trim() ? data.cloudSessionId.trim() : null;
  const deadlineAt =
    typeof data.deadlineAt === 'string' && Number.isFinite(Date.parse(data.deadlineAt)) ? data.deadlineAt : null;
  return {
    ok: true,
    connected: data.connected === true,
    cloudSessionId,
    deadlineAt,
  };
}

export function authStatusArgs(): string[] {
  return ['auth', 'status', '--json'];
}

export interface AuthStatusResult {
  ok: boolean;
  authenticated: boolean;
  source: string | null;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseAuthStatus(stdout: string): AuthStatusResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, authenticated: false, source: null, reason: 'agent-device auth status returned invalid JSON' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, authenticated: false, source: null, reason: 'agent-device auth status returned invalid JSON' };
  }
  if (parsed.success !== true || !isRecord(parsed.data)) {
    return { ok: false, authenticated: false, source: null, reason: 'agent-device auth status did not succeed' };
  }
  const data = parsed.data;
  const expired = data.expired === true;
  return {
    ok: true,
    authenticated: data.authenticated === true && !expired,
    source: typeof data.source === 'string' && data.source !== 'none' ? data.source : null,
    ...(expired ? { reason: 'agent-device CLI session is expired' } : {}),
  };
}

export function connectCloudArgs({
  platform,
  sessionName,
  maxMinutes,
  maxUsd,
  deviceType = null,
}: {
  platform: 'ios' | 'android';
  sessionName: string;
  maxMinutes: number;
  maxUsd: number;
  deviceType?: string | null;
}): string[] {
  return [
    'connect',
    'cloud',
    '--platform',
    platform,
    '--session',
    sessionName,
    '--max-minutes',
    String(maxMinutes),
    '--max-usd',
    formatMaxUsd(maxUsd),
    '--needs',
    'app-install',
    ...(deviceType ? ['--device', deviceType] : []),
    '--no-login',
    '--json',
  ];
}

export function disconnectCloudArgs(sessionName: string): string[] {
  return ['disconnect', '--session', sessionName, '--shutdown', '--json'];
}

export function routerInstallArgs(sessionName: string, artifactPath: string): string[] {
  return ['install', artifactPath, '--session', sessionName];
}

export function routerOpenArgs(
  sessionName: string,
  bundleId: string,
  url: string | null,
  metro: { host: string; port: string } | null = null,
): string[] {
  const positional = url ? [bundleId, url] : [bundleId];
  const hint = metro ? ['--metro-host', metro.host, '--metro-port', metro.port] : [];
  return ['open', ...positional, '--relaunch', ...hint, '--session', sessionName];
}

export function routerAcceptAlertArgs(sessionName: string): string[] {
  return ['alert', 'accept', '--session', sessionName];
}

export interface ConnectCloudSuccess {
  ok: true;
  sessionId: string;
  sessionName: string;
  vendor: string | null;
  deadlineAt: string | null;
  grantedDevice: { model: string | null; osVersion: string | null } | null;
}

export interface ConnectCloudFailure {
  ok: false;
  code: string | null;
  message: string;
  hint: string | null;
  cleanupUnconfirmed: boolean;
}

export function parseConnectCloudOutput(
  stdout: string,
  fallbackSessionName: string,
): ConnectCloudSuccess | ConnectCloudFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      ok: false,
      code: null,
      message: 'agent-device connect cloud returned invalid JSON.',
      hint: null,
      cleanupUnconfirmed: true,
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      code: null,
      message: 'agent-device connect cloud returned an unexpected reply.',
      hint: null,
      cleanupUnconfirmed: true,
    };
  }
  if (parsed.success === true && isRecord(parsed.data)) {
    const data = parsed.data;
    const sessionId =
      typeof data.cloudSessionId === 'string' && data.cloudSessionId.trim() ? data.cloudSessionId.trim() : '';
    if (!sessionId) {
      return {
        ok: false,
        code: null,
        message: 'agent-device connect cloud succeeded without returning a cloudSessionId.',
        hint: null,
        cleanupUnconfirmed: true,
      };
    }
    const sessionName =
      typeof data.session === 'string' && data.session.trim() ? data.session.trim() : fallbackSessionName;
    const vendor = typeof data.vendor === 'string' && data.vendor.trim() ? data.vendor.trim() : null;
    const deadlineAt =
      typeof data.deadlineAt === 'string' && Number.isFinite(Date.parse(data.deadlineAt)) ? data.deadlineAt : null;
    const rawDevice = isRecord(data.grantedDevice) ? data.grantedDevice : null;
    const grantedDevice = rawDevice
      ? {
          model: typeof rawDevice.model === 'string' && rawDevice.model.trim() ? rawDevice.model.trim() : null,
          osVersion:
            typeof rawDevice.osVersion === 'string' && rawDevice.osVersion.trim() ? rawDevice.osVersion.trim() : null,
        }
      : null;
    return { ok: true, sessionId, sessionName, vendor, deadlineAt, grantedDevice };
  }
  const error = isRecord(parsed.error) ? parsed.error : null;
  const details = isRecord(error?.details) ? error.details : null;
  const cleanup = typeof details?.cleanup === 'string' ? details.cleanup : null;
  const code = typeof error?.code === 'string' && error.code.trim() ? error.code.trim() : null;
  const message = typeof error?.message === 'string' && error.message.trim() ? error.message.trim() : null;
  const structuredError = parsed.success === false && code !== null && message !== null;
  return {
    ok: false,
    code,
    message: message ?? 'DeviceRouter connect failed.',
    hint: typeof error?.hint === 'string' && error.hint.trim() ? error.hint.trim() : null,
    cleanupUnconfirmed: !structuredError || (cleanup !== null && /unconfirmed/i.test(cleanup)),
  };
}

export function parseDisconnectCloudOutput(
  stdout: string,
): { ok: true; released: boolean } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: 'agent-device disconnect returned invalid JSON' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: 'agent-device disconnect returned an unexpected reply' };
  }
  if (parsed.success !== true || !isRecord(parsed.data)) {
    const error = isRecord(parsed.error) ? parsed.error : null;
    const message =
      typeof error?.message === 'string' && error.message.trim() ? error.message.trim() : 'disconnect failed';
    return { ok: false, reason: message };
  }
  const data = parsed.data;
  if (data.forgotten === true) {
    return { ok: false, reason: 'local state was cleared without confirming broker release' };
  }
  if (data.connected !== false) {
    return { ok: false, reason: 'agent-device still reports the session as connected' };
  }
  if (data.released === false) {
    return { ok: false, reason: 'broker release was not confirmed' };
  }
  return { ok: true, released: data.released === true };
}
