import { probeTailscaleStatus, type TailscaleStatusProbe } from './tailscale.ts';
import type { TailscaleMonitor } from './tailscale-monitor.ts';

const FRESH_STATUS_MS = 15_000;
const STALE_FALLBACK_MS = 5 * 60_000;

export type TailscaleRawStatusResult =
  | { kind: 'running'; raw: Record<string, unknown>; fromCache: boolean }
  | { kind: 'stopped' }
  | { kind: 'unavailable'; reason: string };

export interface TailscaleStatusCache {
  read(options?: { force?: boolean }): Promise<TailscaleRawStatusResult>;
}

export interface TailscaleStatusCacheOptions {
  binary: () => string | null;
  env: NodeJS.ProcessEnv;
  monitor?: TailscaleMonitor | null;
  probe?: (binary: string | null, env: NodeJS.ProcessEnv) => Promise<TailscaleStatusProbe>;
  initialRaw?: Record<string, unknown> | null;
  freshMs?: number;
  staleFallbackMs?: number;
}

export function createTailscaleStatusCache({
  binary,
  env,
  monitor = null,
  probe = probeTailscaleStatus,
  initialRaw = null,
  freshMs = FRESH_STATUS_MS,
  staleFallbackMs = STALE_FALLBACK_MS,
}: TailscaleStatusCacheOptions): TailscaleStatusCache {
  let cached: { raw: Record<string, unknown>; at: number } | null = initialRaw
    ? { raw: initialRaw, at: Date.now() }
    : null;
  let seenMonitorRaw: Record<string, unknown> | null = monitor?.rawStatus?.() ?? null;
  if (seenMonitorRaw && !cached) cached = { raw: seenMonitorRaw, at: Date.now() };
  let inflight: Promise<TailscaleStatusProbe> | null = null;

  const syncMonitor = () => {
    if (!monitor) return;
    if (monitor.current().state.state !== 'running') {
      cached = null;
      seenMonitorRaw = null;
      return;
    }
    const monitorRaw = monitor.rawStatus?.() ?? null;
    if (monitorRaw && monitorRaw !== seenMonitorRaw) {
      seenMonitorRaw = monitorRaw;
      cached = { raw: monitorRaw, at: Date.now() };
    }
  };

  const runProbe = (bin: string): Promise<TailscaleStatusProbe> => {
    if (!inflight) {
      inflight = probe(bin, env).finally(() => {
        inflight = null;
      });
    }
    return inflight;
  };

  const settle = (result: TailscaleStatusProbe): TailscaleRawStatusResult | null => {
    if (result.raw !== null) {
      cached = { raw: result.raw, at: Date.now() };
      return { kind: 'running', raw: result.raw, fromCache: false };
    }
    if (result.state.state === 'not-running' || ('notFound' in result && result.notFound)) {
      cached = null;
      return { kind: 'stopped' };
    }
    return null;
  };

  return {
    async read(options) {
      syncMonitor();
      if (!options?.force && cached && Date.now() - cached.at < freshMs) {
        return { kind: 'running', raw: cached.raw, fromCache: true };
      }
      const bin = binary();
      if (!bin) {
        cached = null;
        return { kind: 'stopped' };
      }
      let result = await runProbe(bin);
      const settled = settle(result);
      if (settled) return settled;

      syncMonitor();
      const monitorRunning = monitor?.current().state.state === 'running';
      if (cached && (monitorRunning || Date.now() - cached.at < staleFallbackMs)) {
        return { kind: 'running', raw: cached.raw, fromCache: false };
      }

      result = await runProbe(bin);
      const retried = settle(result);
      if (retried) return retried;
      return {
        kind: 'unavailable',
        reason: result.state.state === 'unavailable' ? result.state.reason : 'Tailscale status probe failed',
      };
    },
  };
}
