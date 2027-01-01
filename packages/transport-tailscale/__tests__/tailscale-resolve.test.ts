import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tailscaleTransport, watchTailscale, type TailscaleState, type TailscaleStatusProbe } from '../index.ts';

const RUNNING_STATE: TailscaleState = {
  state: 'running',
  ips: ['100.64.0.1'],
  dnsName: 'laptop.tail.ts.net',
  hostName: 'laptop',
};

const rawWithPeers = (peers: Record<string, { id: string; dnsName: string; ip: string }>) => ({
  BackendState: 'Running',
  TailscaleIPs: ['100.64.0.1'],
  Self: { DNSName: 'laptop.tail.ts.net.', HostName: 'laptop' },
  Peer: Object.fromEntries(
    Object.entries(peers).map(([key, peer]) => [
      key,
      { ID: peer.id, DNSName: `${peer.dnsName}.`, TailscaleIPs: [peer.ip] },
    ]),
  ),
});

const RUNNING_MINI = rawWithPeers({ mini: { id: 'node-mini', dnsName: 'mini.tail.ts.net', ip: '100.64.0.8' } });
const RUNNING_PROBE: TailscaleStatusProbe = { state: RUNNING_STATE, raw: RUNNING_MINI };
const TIMED_OUT_PROBE: TailscaleStatusProbe = {
  state: { state: 'unavailable', reason: '`tailscale status --json` failed: it timed out' },
  raw: null,
};
const STOPPED_PROBE: TailscaleStatusProbe = {
  state: { state: 'not-running', backendState: 'Stopped' },
  raw: null,
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.clearAllTimers());

describe('tailscaleTransport.resolve transient status resilience', () => {
  it('reuses fresh cached status across resolves and forces a refresh when a peer is missing from cache', async () => {
    const withStudio = rawWithPeers({
      mini: { id: 'node-mini', dnsName: 'mini.tail.ts.net', ip: '100.64.0.8' },
      studio: { id: 'node-studio', dnsName: 'studio.tail.ts.net', ip: '100.64.0.9' },
    });
    const probe = vi
      .fn<() => Promise<TailscaleStatusProbe>>()
      .mockResolvedValueOnce(RUNNING_PROBE)
      .mockResolvedValueOnce({ state: RUNNING_STATE, raw: withStudio });
    const transport = tailscaleTransport({
      env: {},
      snapshot: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      probe,
    });

    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      url: 'wss://100.64.0.8:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      url: 'wss://100.64.0.8:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(probe).toHaveBeenCalledTimes(1);

    expect(await transport.resolve({ name: 'studio:7443', credential: { machine: 'studio' } })).toEqual({
      url: 'wss://100.64.0.9:7443',
      servername: 'studio.tail.ts.net',
      host: 'studio.tail.ts.net:7443',
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('falls back to the monitor and last-known-good status when a live probe times out transiently', async () => {
    const updatedMini = rawWithPeers({ mini: { id: 'node-mini', dnsName: 'mini.tail.ts.net', ip: '100.64.0.18' } });
    const monitorProbe = vi
      .fn<() => Promise<TailscaleStatusProbe>>()
      .mockResolvedValueOnce({ state: RUNNING_STATE, raw: updatedMini })
      .mockResolvedValue(TIMED_OUT_PROBE);
    const monitor = watchTailscale({
      env: {},
      initial: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      initialRaw: RUNNING_MINI,
      probe: monitorProbe,
      backoffMs: 1000,
      maxMs: 30_000,
    });
    const transportProbe = vi.fn<() => Promise<TailscaleStatusProbe>>().mockResolvedValue(TIMED_OUT_PROBE);
    const transport = tailscaleTransport({
      env: {},
      snapshot: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      monitor,
      initialRaw: RUNNING_MINI,
      probe: transportProbe,
    });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      url: 'wss://100.64.0.8:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(transportProbe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(monitor.rawStatus?.()).toEqual(updatedMini);
    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      url: 'wss://100.64.0.18:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(transportProbe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      url: 'wss://100.64.0.18:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(transportProbe).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it('retries once on a cold-start transient failure and reports the probe reason if both attempts fail', async () => {
    const recoveredProbe = vi
      .fn<() => Promise<TailscaleStatusProbe>>()
      .mockResolvedValueOnce(TIMED_OUT_PROBE)
      .mockResolvedValueOnce(RUNNING_PROBE);
    const recovered = tailscaleTransport({
      env: {},
      snapshot: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      probe: recoveredProbe,
    });
    expect(await recovered.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      url: 'wss://100.64.0.8:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(recoveredProbe).toHaveBeenCalledTimes(2);

    const failingProbe = vi.fn<() => Promise<TailscaleStatusProbe>>().mockResolvedValue(TIMED_OUT_PROBE);
    const failing = tailscaleTransport({
      env: {},
      snapshot: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      probe: failingProbe,
    });
    expect(await failing.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      unresolved: '`tailscale status --json` failed: it timed out',
    });
    expect(failingProbe).toHaveBeenCalledTimes(2);
  });

  it('clears cached status and reports Tailscale is not running when Tailscale genuinely stops', async () => {
    const probe = vi
      .fn<() => Promise<TailscaleStatusProbe>>()
      .mockResolvedValueOnce(RUNNING_PROBE)
      .mockResolvedValueOnce(STOPPED_PROBE);
    const transport = tailscaleTransport({
      env: {},
      snapshot: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      probe,
    });

    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toMatchObject({
      url: 'wss://100.64.0.8:7443',
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      unresolved: 'Tailscale is not running',
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('drops cached status immediately when the monitor observes Tailscale stopped', async () => {
    const monitorProbe = vi.fn<() => Promise<TailscaleStatusProbe>>().mockResolvedValue(STOPPED_PROBE);
    const monitor = watchTailscale({
      env: {},
      initial: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      initialRaw: RUNNING_MINI,
      probe: monitorProbe,
      backoffMs: 1000,
      maxMs: 5000,
    });
    const transportProbe = vi.fn<() => Promise<TailscaleStatusProbe>>().mockResolvedValue(STOPPED_PROBE);
    const transport = tailscaleTransport({
      env: {},
      snapshot: { binary: '/usr/bin/tailscale', state: RUNNING_STATE },
      monitor,
      initialRaw: RUNNING_MINI,
      probe: transportProbe,
    });

    await vi.advanceTimersByTimeAsync(5000);
    expect(monitor.current().state).toEqual({ state: 'not-running', backendState: 'Stopped' });
    expect(monitor.rawStatus?.()).toBeNull();
    expect(await transport.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      unresolved: 'Tailscale is not running',
    });
    monitor.stop();
  });

  it('distinguishes thrown probe errors from stopped status when using a caller status callback', async () => {
    const errored = tailscaleTransport({
      env: {},
      snapshot: { binary: null, state: { state: 'unavailable', reason: 'caller' } },
      status: async () => {
        throw new Error('`tailscale status --json` failed: it timed out');
      },
    });
    expect(await errored.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      unresolved: '`tailscale status --json` failed: it timed out',
    });

    const stopped = tailscaleTransport({
      env: {},
      snapshot: { binary: null, state: { state: 'unavailable', reason: 'caller' } },
      status: () => ({ BackendState: 'Stopped' }),
    });
    expect(await stopped.resolve({ name: 'mini:7443', credential: { machine: 'mini' } })).toEqual({
      unresolved: 'Tailscale is not running',
    });
  });
});
