import type { ServeRoute } from '@stim-cli/core/protocol';
import { peerEndpoint } from '@stim-cli/core/state';
import { isIP } from 'node:net';
import type { Transport, TransportInput, TransportWatchEvent } from '@stim-cli/transport';
import packageJson from './package.json' with { type: 'json' };
import { createTailscaleStatusCache } from './src/status-cache.ts';
import {
  findTailscale,
  probeTailscaleStatus,
  serveRoute,
  setupServeRoute,
  whois,
  type TailscaleStatusProbe,
} from './src/tailscale.ts';
import { watchTailscale, type TailscaleMonitor, type TailscaleSnapshot } from './src/tailscale-monitor.ts';

export {
  addFunnelRoute,
  freeFunnelPort,
  funnelPorts,
  holdsFunnelRoute,
  readServeConfig,
  removeFunnelRoute,
  type FunnelRoute,
} from './src/funnel.ts';
export { planServe, type ServeRecord } from './src/serve-plan.ts';
export {
  createTailscaleStatusCache,
  type TailscaleRawStatusResult,
  type TailscaleStatusCache,
} from './src/status-cache.ts';
export {
  findTailscale,
  probeTailscaleStatus,
  readRawTailscaleStatus,
  readTailscaleStatus,
  serveCommand,
  serveRoute,
  tailnetEndpoint,
  tailscaleInstall,
  type TailnetIdentity,
  type TailscaleInstall,
  type TailscaleState,
  type TailscaleStatusProbe,
} from './src/tailscale.ts';
export { watchTailscale, type TailscaleMonitor, type TailscaleSnapshot } from './src/tailscale-monitor.ts';

export const id = 'tailscale';

/** This package's manifest, for a host that bundles the package and cannot read its package.json beside it. */
export const manifest: { stimPlugin: { kinds: { transport: number } } } = packageJson;

/**
 * The Tailscale transport, plus what stim-server still reads from Tailscale directly: the snapshot behind the
 * `tailscale` and `route` fields of `/health` and the raw status that pins paired machines. `expose` adds a
 * tailnet-only `tailscale serve` route to the port when none reaches it, and never enables Funnel.
 */
export interface TailscaleTransport extends Transport {
  id: typeof id;
  snapshot(): TailscaleSnapshot;
  monitor: TailscaleMonitor | null;
  rawStatus(): Promise<unknown>;
  resolve: NonNullable<Transport['resolve']>;
  expose: NonNullable<Transport['expose']>;
  serveRoute(target: number, timeoutMs?: number): Promise<ServeRoute>;
}

export function isTailscaleTransport(transport: Transport): transport is TailscaleTransport {
  return transport.id === id && 'snapshot' in transport && typeof transport.snapshot === 'function';
}

function runningAddresses({ state }: TailscaleSnapshot): string[] {
  return state.state === 'running' ? state.ips : [];
}

export function tailscaleTransport({
  env,
  snapshot,
  monitor = null,
  status,
  initialRaw = null,
  probe,
}: {
  env: NodeJS.ProcessEnv;
  snapshot: TailscaleSnapshot;
  monitor?: TailscaleMonitor | null;
  /** Reads the running `tailscale status --json`, or null; defaults to this transport's own `tailscale` call. */
  status?: () => unknown;
  initialRaw?: Record<string, unknown> | null;
  probe?: (binary: string | null, env: NodeJS.ProcessEnv) => Promise<TailscaleStatusProbe>;
}): TailscaleTransport {
  const now = () => monitor?.current() ?? snapshot;
  const statusCache = status
    ? null
    : createTailscaleStatusCache({
        binary: () => now().binary,
        env,
        monitor,
        ...(probe ? { probe } : {}),
        initialRaw: snapshot.state.state === 'running' ? initialRaw : null,
      });
  const rawStatus = async () => {
    if (!statusCache) return status?.();
    const read = await statusCache.read();
    return read.kind === 'running' ? read.raw : null;
  };
  return {
    id,
    monitor,
    snapshot: now,
    ...(monitor && {
      bindAddresses: () => runningAddresses(monitor.current()),
      watch: (listener: (event: TransportWatchEvent) => void) =>
        monitor.onChange((current) => listener({ addresses: runningAddresses(current) })),
    }),
    async identify({ address }) {
      if (!isIP(address)) return null;
      const identity = await whois(now().binary, env, address);
      return identity && { id: identity.nodeId, name: identity.nodeName, user: identity.user };
    },
    rawStatus,
    async resolve({ name }) {
      const [peer = '', port = ''] = name.split(':');
      if (!peer || !/^\d{1,5}$/.test(port)) return { unresolved: `${name} is not a peer name and port` };
      const portNumber = Number(port);
      if (!statusCache) {
        let current: unknown;
        try {
          current = await status?.();
        } catch (error) {
          return { unresolved: error instanceof Error ? error.message : String(error) };
        }
        const found = peerEndpoint(peer, portNumber, current);
        return typeof found === 'string' ? { unresolved: found } : found;
      }
      const read = await statusCache.read();
      if (read.kind === 'stopped') return { unresolved: 'Tailscale is not running' };
      if (read.kind === 'unavailable') return { unresolved: read.reason };
      const first = peerEndpoint(peer, portNumber, read.raw);
      if (typeof first !== 'string') return first;
      if (!read.fromCache) return { unresolved: first };
      const refreshed = await statusCache.read({ force: true });
      if (refreshed.kind === 'stopped') return { unresolved: 'Tailscale is not running' };
      if (refreshed.kind === 'unavailable') return { unresolved: refreshed.reason };
      const second = peerEndpoint(peer, portNumber, refreshed.raw);
      return typeof second === 'string' ? { unresolved: second } : second;
    },
    serveRoute(target, timeoutMs) {
      const { binary, state } = now();
      return serveRoute(binary, env, target, state.state === 'running' ? state.ips : [], timeoutMs);
    },
    expose({ port }) {
      const { binary, state } = now();
      return setupServeRoute(binary, env, port, state);
    },
    close: () => monitor?.stop(),
  };
}

export async function createTransport({ env }: TransportInput): Promise<TailscaleTransport> {
  const binary = findTailscale(env);
  const { state, raw } = await probeTailscaleStatus(binary, env);
  const monitor = watchTailscale({ env, initial: { binary, state }, initialRaw: raw });
  return tailscaleTransport({ env, snapshot: { binary, state }, monitor, initialRaw: raw });
}
