import { findTailscale, probeTailscaleStatus, type TailscaleState, type TailscaleStatusProbe } from './tailscale.ts';

export interface TailscaleSnapshot {
  binary: string | null;
  state: TailscaleState;
}

export interface TailscaleMonitor {
  current(): TailscaleSnapshot;
  /** The last running `tailscale status --json` payload seen while Tailscale stays running, or null. */
  rawStatus?(): Record<string, unknown> | null;
  onChange(listener: (snapshot: TailscaleSnapshot, previous: TailscaleSnapshot) => void): () => void;
  stop(): void;
}

export interface TailscaleMonitorOptions {
  env: NodeJS.ProcessEnv;
  initial: TailscaleSnapshot;
  initialRaw?: Record<string, unknown> | null;
  find?: (env: NodeJS.ProcessEnv) => string | null;
  read?: (binary: string | null, env: NodeJS.ProcessEnv) => Promise<TailscaleState>;
  probe?: (binary: string | null, env: NodeJS.ProcessEnv) => Promise<TailscaleStatusProbe>;
  backoffMs?: number;
  maxMs?: number;
}

const STATUS_TIMEOUT_MS = 10_000;
const MISSES_BEFORE_DOWN = 3;

function sameState(a: TailscaleState, b: TailscaleState): boolean {
  if (a.state !== b.state) return false;
  if (a.state === 'running' && b.state === 'running') {
    return (
      a.dnsName === b.dnsName &&
      a.hostName === b.hostName &&
      a.ips.length === b.ips.length &&
      a.ips.every((ip, i) => ip === b.ips[i])
    );
  }
  if (a.state === 'not-running' && b.state === 'not-running') return a.backendState === b.backendState;
  return true;
}

export function watchTailscale(options: TailscaleMonitorOptions): TailscaleMonitor {
  const find = options.find ?? findTailscale;
  const backoffMs = options.backoffMs ?? 2000;
  const maxMs = options.maxMs ?? 30_000;
  const listeners = new Set<(snapshot: TailscaleSnapshot, previous: TailscaleSnapshot) => void>();
  let snapshot = options.initial;
  let lastRaw: Record<string, unknown> | null =
    options.initial.state.state === 'running' ? (options.initialRaw ?? null) : null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let misses = 0;
  let silent = 0;

  const schedule = () => {
    if (stopped) return;
    const wait =
      snapshot.state.state === 'running' && silent === 0
        ? maxMs
        : Math.min(backoffMs * 2 ** Math.max(misses, silent), maxMs);
    timer = setTimeout(() => void check(), wait);
    timer.unref();
  };

  async function readNext(
    binary: string | null,
  ): Promise<{ state: TailscaleState; raw: Record<string, unknown> | null }> {
    if (options.probe) return options.probe(binary, options.env);
    if (options.read) return { state: await options.read(binary, options.env), raw: null };
    return probeTailscaleStatus(binary, options.env, STATUS_TIMEOUT_MS);
  }

  async function check(): Promise<void> {
    try {
      const binary = snapshot.binary ?? find(options.env);
      const { state, raw } = await readNext(binary);
      if (stopped) return;
      if (state.state === 'unavailable' && snapshot.state.state === 'running' && ++silent < MISSES_BEFORE_DOWN) return;
      silent = 0;
      misses = state.state === 'running' ? 0 : misses + 1;
      if (state.state === 'running') {
        if (raw) lastRaw = raw;
      } else {
        lastRaw = null;
      }
      if (binary !== snapshot.binary || !sameState(state, snapshot.state)) {
        const previous = snapshot;
        snapshot = { binary, state };
        for (const listener of listeners) listener(snapshot, previous);
      }
    } catch (error) {
      console.error(`stim-server: checking Tailscale failed: ${(error as Error).message}`);
    } finally {
      schedule();
    }
  }

  schedule();
  return {
    current: () => snapshot,
    rawStatus: () => lastRaw,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
