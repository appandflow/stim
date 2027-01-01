import type { ServeRoute } from '@stim-cli/core/protocol';
import { accessSync, constants } from 'node:fs';
import { delimiter, join, win32 } from 'node:path';
import { isJsonObject, portOf, runTailscale } from './shared.ts';
import { planServe } from './serve-plan.ts';

const MAC_APP_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const TIMEOUT_MS = 3000;
const STATUS_TIMEOUT_MS = 5000;
// `tailscale status --json` lists every peer, which passes execFile's default 1 MiB on a large tailnet.
const STATUS_MAX_BUFFER = 16 * 1024 * 1024;

export interface TailnetIdentity {
  kind: 'tailnet';
  nodeId: string;
  nodeName: string;
  user: string;
}

/** The tailnet-only HTTPS port the setup command serves stim-server on. */
const SERVE_PORT = 7443;

export type TailscaleState =
  | { state: 'running'; ips: string[]; dnsName: string | null; hostName: string | null }
  | { state: 'not-running'; backendState: string }
  | { state: 'unavailable'; reason: string };

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findTailscale(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  isExecutable: (path: string) => boolean = executable,
): string | null {
  const name = platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir && isExecutable(join(dir, name))) return join(dir, name);
  }
  const installed =
    platform === 'win32'
      ? win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe')
      : MAC_APP_BINARY;
  return isExecutable(installed) ? installed : null;
}

export type TailscaleInstall = 'app' | 'cli' | 'none';

export function tailscaleInstall(
  env: NodeJS.ProcessEnv,
  isExecutable: (path: string) => boolean = executable,
): TailscaleInstall {
  if (isExecutable(MAC_APP_BINARY)) return 'app';
  return (env.PATH ?? '').split(delimiter).some((dir) => dir && isExecutable(join(dir, 'tailscale'))) ? 'cli' : 'none';
}

export type TailscaleStatusProbe =
  | { state: Extract<TailscaleState, { state: 'running' }>; raw: Record<string, unknown> }
  | { state: Extract<TailscaleState, { state: 'not-running' }>; raw: null }
  | { state: Extract<TailscaleState, { state: 'unavailable' }>; raw: null; notFound?: true };

function parseTailscaleStatus(value: unknown): TailscaleStatusProbe {
  if (!isJsonObject(value) || typeof value.BackendState !== 'string')
    return {
      state: { state: 'unavailable', reason: '`tailscale status --json` printed no BackendState' },
      raw: null,
    };
  if (value.BackendState !== 'Running')
    return { state: { state: 'not-running', backendState: value.BackendState }, raw: null };
  const self = isJsonObject(value.Self) ? value.Self : {};
  const ips = Array.isArray(value.TailscaleIPs) ? value.TailscaleIPs.filter((ip) => typeof ip === 'string') : [];
  const dnsName = typeof self.DNSName === 'string' && self.DNSName ? self.DNSName.replace(/\.$/, '') : null;
  const hostName = typeof self.HostName === 'string' && self.HostName ? self.HostName : null;
  return { state: { state: 'running', ips, dnsName, hostName }, raw: value };
}

type StatusRead = { failed: string; notFound?: true } | { status: unknown };

async function readStatus(binary: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<StatusRead> {
  const { error, stdout, stderr } = await runTailscale(binary, env, ['status', '--json'], {
    timeout: timeoutMs,
    maxBuffer: STATUS_MAX_BUFFER,
  });
  if (error) {
    if (!error.killed && stdout.trim()) {
      try {
        const status: unknown = JSON.parse(stdout);
        if (isJsonObject(status) && typeof status.BackendState === 'string') return { status };
      } catch {}
    }
    const notFound = error.code === 'ENOENT' ? true : undefined;
    const detail = error.killed ? 'it timed out' : stderr.trim().split('\n')[0] || error.message.split('\n')[0]!;
    return { failed: detail, ...(notFound ? { notFound } : {}) };
  }
  try {
    const status: unknown = JSON.parse(stdout);
    return { status };
  } catch {
    return { status: undefined };
  }
}

export async function probeTailscaleStatus(
  binary: string | null,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = STATUS_TIMEOUT_MS,
): Promise<TailscaleStatusProbe> {
  if (!binary)
    return {
      state: { state: 'unavailable', reason: 'the tailscale command was not found' },
      raw: null,
      notFound: true,
    };
  const read = await readStatus(binary, env, timeoutMs);
  if ('failed' in read)
    return {
      state: { state: 'unavailable', reason: `\`tailscale status --json\` failed: ${read.failed}` },
      raw: null,
      ...(read.notFound ? { notFound: true } : {}),
    };
  if (read.status === undefined)
    return {
      state: { state: 'unavailable', reason: '`tailscale status --json` printed output that is not JSON' },
      raw: null,
    };
  return parseTailscaleStatus(read.status);
}

export async function readRawTailscaleStatus(
  binary: string | null,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = STATUS_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  return (await probeTailscaleStatus(binary, env, timeoutMs)).raw;
}

export async function readTailscaleStatus(
  binary: string | null,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = STATUS_TIMEOUT_MS,
): Promise<TailscaleState> {
  return (await probeTailscaleStatus(binary, env, timeoutMs)).state;
}

/**
 * How the node's `tailscale serve` config reaches stim-server's loopback port: `routed` on a
 * tailnet-only HTTPS port, `funneled` when a route to it is on a Funnel port and so public,
 * `missing` with the free port the setup command would use, or `unknown` when the config was
 * unreadable.
 */
export type { ServeRoute } from '@stim-cli/core/protocol';

function reaches(address: unknown, target: number, hosts: Set<string>): URL | null {
  if (typeof address !== 'string') return null;
  let url: URL;
  try {
    url = new URL(address.includes('://') ? address : `tcp://${address}`);
  } catch {
    return null;
  }
  return hosts.has(url.hostname) && url.port === String(target) ? url : null;
}

/**
 * Reads `tailscale serve status --json`, an ipn.ServeConfig: `TCP` maps a port to `{ HTTPS }` or
 * `{ TCPForward }`, `Web` maps `<host>:<port>` to `{ Handlers: { <mount>: { Proxy } } }`,
 * `AllowFunnel` maps `<host>:<port>` to true, and `Foreground` holds the same shape per
 * foreground session. `Services` maps named Tailscale Services, which serve on their own
 * addresses and so never route this node's port. Any handler or TCP forward that reaches the
 * server on a Funnel port exposes it; only a `/` HTTP proxy on an HTTPS port is a route a client
 * can use.
 */
function parseServeStatus(value: unknown, target: number, ips: string[]): ServeRoute {
  if (!isJsonObject(value)) return { state: 'unknown', reason: 'it printed no serve config', port: SERVE_PORT };
  if (
    Object.keys(value).length &&
    !['TCP', 'Web', 'Services', 'AllowFunnel', 'Foreground'].some((field) => field in value)
  ) {
    return { state: 'unknown', reason: 'it printed an unrecognized serve config', port: SERVE_PORT };
  }
  if (
    ['TCP', 'Web', 'Services', 'AllowFunnel', 'Foreground'].some(
      (field) => value[field] !== undefined && !isJsonObject(value[field]),
    )
  ) {
    return { state: 'unknown', reason: 'it printed a malformed serve config', port: SERVE_PORT };
  }
  const hosts = new Set([
    '127.0.0.1',
    'localhost',
    '[::1]',
    '0.0.0.0',
    '[::]',
    ...ips.map((ip) => (ip.includes(':') ? `[${ip}]` : ip)),
  ]);
  const configs = [value, ...(isJsonObject(value.Foreground) ? Object.values(value.Foreground) : [])].filter(
    isJsonObject,
  );
  if (isJsonObject(value.Foreground) && configs.length !== 1 + Object.keys(value.Foreground).length) {
    return { state: 'unknown', reason: 'it printed a malformed foreground config', port: SERVE_PORT };
  }
  const used = new Set<number>();
  const funneled = new Set<number>();
  const reaching = new Set<number>();
  const routes = new Set<number>();
  for (const config of configs) {
    if (['TCP', 'Web', 'AllowFunnel'].some((field) => config[field] !== undefined && !isJsonObject(config[field]))) {
      return { state: 'unknown', reason: 'it printed a malformed serve config', port: SERVE_PORT };
    }
    const tcp = isJsonObject(config.TCP) ? config.TCP : {};
    for (const [port, listener] of Object.entries(tcp)) {
      used.add(Number(port));
      if (isJsonObject(listener) && reaches(listener.TCPForward, target, hosts)) reaching.add(Number(port));
    }
    for (const [hostPort, allowed] of Object.entries(isJsonObject(config.AllowFunnel) ? config.AllowFunnel : {})) {
      if (allowed === true) funneled.add(portOf(hostPort));
    }
    for (const [hostPort, web] of Object.entries(isJsonObject(config.Web) ? config.Web : {})) {
      const port = portOf(hostPort);
      const listener = tcp[String(port)];
      const https = isJsonObject(listener) && listener.HTTPS === true;
      const handlers = isJsonObject(web) && isJsonObject(web.Handlers) ? web.Handlers : {};
      for (const [mount, handler] of Object.entries(handlers)) {
        const url = isJsonObject(handler) ? reaches(handler.Proxy, target, hosts) : null;
        if (!url) continue;
        reaching.add(port);
        if (https && mount === '/' && url.protocol === 'http:' && url.pathname === '/') routes.add(port);
      }
    }
  }
  let free = SERVE_PORT;
  while (used.has(free) || funneled.has(free)) free++;
  const exposed = [...reaching].filter((port) => funneled.has(port)).toSorted((a, b) => a - b);
  if (exposed.length) return { state: 'funneled', ports: exposed, port: free };
  const tailnet = [...routes].toSorted((a, b) => a - b);
  if (tailnet.length) return { state: 'routed', port: tailnet.includes(SERVE_PORT) ? SERVE_PORT : tailnet[0]! };
  return { state: 'missing', port: free };
}

export async function serveRoute(
  binary: string | null,
  env: NodeJS.ProcessEnv,
  target: number,
  ips: string[],
  timeoutMs: number = TIMEOUT_MS,
): Promise<ServeRoute> {
  if (!binary) return { state: 'unknown', reason: 'the tailscale command was not found', port: SERVE_PORT };
  const { error, stdout } = await runTailscale(binary, env, ['serve', 'status', '--json'], { timeout: timeoutMs });
  if (error)
    return {
      state: 'unknown',
      reason: error.killed ? 'it timed out' : error.message.split('\n')[0]!,
      port: SERVE_PORT,
    };
  try {
    return parseServeStatus(stdout.trim() ? JSON.parse(stdout) : {}, target, ips);
  } catch {
    return { state: 'unknown', reason: 'it printed output that is not JSON', port: SERVE_PORT };
  }
}

export function tailnetEndpoint(dnsName: string, port: number): string {
  return port === 443 ? `wss://${dnsName}` : `wss://${dnsName}:${port}`;
}

export function serveCommand(port: number, target: number): string {
  return `tailscale serve --bg --https=${port} http://127.0.0.1:${target}`;
}

export async function setupServeRoute(
  binary: string | null,
  env: NodeJS.ProcessEnv,
  target: number,
  state: TailscaleState,
): Promise<ServeRoute> {
  if (!binary || state.state !== 'running' || !state.dnsName) {
    throw new Error('Start Tailscale on this machine before setting up the phone connection.');
  }
  const route = await serveRoute(binary, env, target, state.ips);
  const plan = planServe(route, target, null);
  if ('refusal' in plan) throw new Error(plan.refusal.replace('run install again', 'retry setup'));
  if (!plan.create) return route;
  const created = await runTailscale(
    binary,
    env,
    ['serve', '--bg', `--https=${plan.record.port}`, `http://127.0.0.1:${target}`],
    { timeout: 10_000 },
  );
  if (created.error) {
    const detail = [created.stdout.trim(), created.stderr.trim()].filter(Boolean).join('\n');
    throw new Error(
      `Phone connection setup ${created.error.killed ? 'timed out' : 'failed'}. ${detail || created.error.message}\nIf Tailscale asks to enable HTTPS, approve its browser setup and try again.`,
    );
  }
  const verified = await serveRoute(binary, env, target, state.ips);
  if (verified.state !== 'routed') {
    throw new Error(
      `Phone connection could not be verified (${verified.state === 'unknown' ? verified.reason : verified.state}). Check Tailscale and try again.`,
    );
  }
  return verified;
}

/** Reads `tailscale whois --json`: the peer's node (`Node.StableID`, `Node.Name`) and user (`UserProfile.LoginName`). */
function parseWhois(value: unknown): TailnetIdentity | null {
  if (!isJsonObject(value) || !isJsonObject(value.Node)) return null;
  const { StableID, Name } = value.Node;
  const login = isJsonObject(value.UserProfile) ? value.UserProfile.LoginName : undefined;
  if (typeof StableID !== 'string' || !StableID) return null;
  return {
    kind: 'tailnet',
    nodeId: StableID,
    nodeName: typeof Name === 'string' ? Name.replace(/\.$/, '') : '',
    user: typeof login === 'string' ? login : '',
  };
}

export async function whois(
  binary: string | null,
  env: NodeJS.ProcessEnv,
  ip: string,
): Promise<TailnetIdentity | null> {
  if (!binary) return null;
  const { error, stdout } = await runTailscale(binary, env, ['whois', '--json', ip], {
    timeout: TIMEOUT_MS,
    kill: false,
  });
  if (error) return null;
  try {
    return parseWhois(JSON.parse(stdout));
  } catch {
    return null;
  }
}
