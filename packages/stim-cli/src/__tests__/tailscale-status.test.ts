import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withAmbientContext } from '@stim-cli/core';
import { afterEach, describe, expect, it } from 'vitest';
import { resetExecutor, setExecutor } from '../exec.ts';
import { resolveEndpoint } from '../offload/tailnet.ts';
import {
  forgetTailscaleStatus,
  probeTailscaleStatusAsync,
  rawTailscaleStatus,
  rawTailscaleStatusAsync,
  tailscaleStatus,
  tailscaleStatusAsync,
} from '../tailscale-status.ts';
import { testContext } from './_context.ts';

const RUNNING = {
  BackendState: 'Running',
  TailscaleIPs: ['100.64.0.1'],
  Self: { DNSName: 'laptop.tail.ts.net.', HostName: 'laptop' },
  Peer: {
    mini: {
      ID: 'node-mini',
      DNSName: 'mini.tail.ts.net.',
      TailscaleIPs: ['100.64.0.7'],
    },
  },
};

afterEach(() => resetExecutor());

describe('CLI tailscale status probes', () => {
  it('retries once on a transient timeout on the found binary and succeeds without falling back to the app binary', async () => {
    const calls: string[] = [];
    setExecutor({
      runFileAsync: async (file: string) => {
        calls.push(file);
        if (calls.length === 1) {
          throw Object.assign(new Error('Command timed out after 5000ms: tailscale status --json'), {
            code: 'ETIMEDOUT',
          });
        }
        return JSON.stringify(RUNNING);
      },
    });

    expect(await resolveEndpoint({ machine: 'mini' })).toEqual({
      url: 'wss://100.64.0.7:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(calls).toEqual(['tailscale', 'tailscale']);
  });

  it('reports transient probe errors instead of Tailscale is not running when retries still fail', async () => {
    setExecutor({
      runFileAsync: async () => {
        throw Object.assign(new Error('Command timed out after 5000ms: tailscale status --json'), {
          code: 'ETIMEDOUT',
        });
      },
    });

    expect(await probeTailscaleStatusAsync()).toEqual({
      kind: 'unavailable',
      reason: '`tailscale status --json` failed: it timed out',
    });
    expect(await resolveEndpoint({ machine: 'mini' })).toBe('`tailscale status --json` failed: it timed out');
    expect(await tailscaleStatusAsync()).toBeNull();
  });

  it('reports malformed status output as a probe error rather than Tailscale is not running', async () => {
    setExecutor({
      runFileAsync: async () => 'The Tailscale GUI failed to start',
    });
    expect(await resolveEndpoint({ machine: 'mini' })).toBe(
      '`tailscale status --json` printed output that is not JSON',
    );
  });

  it('reports Tailscale is not running without retrying when BackendState is Stopped or no binary exists', async () => {
    const stoppedCalls: string[] = [];
    setExecutor({
      runFileAsync: async (file: string) => {
        stoppedCalls.push(file);
        throw Object.assign(new Error('Command failed: tailscale status --json'), {
          status: 1,
          stdout: JSON.stringify({ BackendState: 'Stopped' }),
          stderr: '',
        });
      },
    });

    expect(await resolveEndpoint({ machine: 'mini' })).toBe('Tailscale is not running');
    expect(await rawTailscaleStatusAsync()).toEqual({ BackendState: 'Stopped' });
    expect(stoppedCalls).toEqual(['tailscale', 'tailscale']);

    const missingCalls: string[] = [];
    setExecutor({
      runFileAsync: async (file: string) => {
        missingCalls.push(file);
        throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
      },
    });
    expect(await resolveEndpoint({ machine: 'mini' })).toBe('Tailscale is not running');
    expect(missingCalls).toEqual(['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
  });

  it.skipIf(process.platform === 'win32')(
    'reads status payloads larger than 1 MiB from the real executor',
    async () => {
      resetExecutor();
      const dir = mkdtempSync(join(tmpdir(), 'stim-cli-tailscale-large-'));
      const bin = join(dir, 'tailscale');
      writeFileSync(
        bin,
        `#!${process.execPath}
console.log(JSON.stringify({
  BackendState: 'Running',
  TailscaleIPs: ['100.64.0.1'],
  Self: { DNSName: 'laptop.tail.ts.net.', HostName: 'laptop' },
  Peer: {
    mini: { ID: 'node-mini', DNSName: 'mini.tail.ts.net.', TailscaleIPs: ['100.64.0.7'] },
    pad: { ID: 'pad', DNSName: 'pad.tail.ts.net.', TailscaleIPs: ['100.64.0.99'], Note: 'x'.repeat(2 * 1024 * 1024) },
  },
}));
`,
        { mode: 0o755 },
      );
      const context = {
        home: dir,
        buildCache: null,
        projectRoot: dir,
        cwd: dir,
        runId: 'tailscale-large',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
        signal: new AbortController().signal,
        output: () => {},
      };
      try {
        await withAmbientContext(context, async () => {
          expect(await tailscaleStatusAsync()).toMatchObject({ BackendState: 'Running' });
          expect(await resolveEndpoint({ machine: 'mini' })).toEqual({
            url: 'wss://100.64.0.7:7443',
            servername: 'mini.tail.ts.net',
            host: 'mini.tail.ts.net:7443',
          });
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('deduplicates concurrent and sequential tailscale status calls within one StimContext and shares with sync reads', async () => {
    let resolveProbe!: (value: string) => void;
    let asyncCalls = 0;
    let syncCalls = 0;
    setExecutor({
      runFileAsync: () => {
        asyncCalls++;
        return new Promise<string>((resolve) => {
          resolveProbe = resolve;
        });
      },
      runFileQuiet: () => {
        syncCalls++;
        return JSON.stringify(RUNNING);
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      const a = tailscaleStatusAsync();
      const b = resolveEndpoint({ machine: 'mini' });
      const c = rawTailscaleStatusAsync();

      expect(asyncCalls).toBe(1);
      resolveProbe(JSON.stringify(RUNNING));

      expect(await a).toEqual(RUNNING);
      expect(await b).toEqual({
        url: 'wss://100.64.0.7:7443',
        servername: 'mini.tail.ts.net',
        host: 'mini.tail.ts.net:7443',
      });
      expect(await c).toEqual(RUNNING);
      expect(tailscaleStatus()).toEqual(RUNNING);
      expect(rawTailscaleStatus()).toEqual(RUNNING);
    });

    expect(asyncCalls).toBe(1);
    expect(syncCalls).toBe(0);
  });

  it('shares a sync tailscaleStatus result with subsequent async callers in the same StimContext', async () => {
    let syncCalls = 0;
    let asyncCalls = 0;
    setExecutor({
      runFileQuiet: () => {
        syncCalls++;
        return JSON.stringify(RUNNING);
      },
      runFileAsync: async () => {
        asyncCalls++;
        return JSON.stringify(RUNNING);
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      expect(tailscaleStatus()).toEqual(RUNNING);
      expect(await tailscaleStatusAsync()).toEqual(RUNNING);
      expect(await resolveEndpoint({ machine: 'mini' })).toEqual({
        url: 'wss://100.64.0.7:7443',
        servername: 'mini.tail.ts.net',
        host: 'mini.tail.ts.net:7443',
      });
    });

    expect(syncCalls).toBe(1);
    expect(asyncCalls).toBe(0);
  });

  it('does not share cached tailscale status across separate StimContexts', async () => {
    let calls = 0;
    setExecutor({
      runFileAsync: async () => {
        calls++;
        return JSON.stringify({
          ...RUNNING,
          Peer: {
            mini: {
              ID: `node-mini-${calls}`,
              DNSName: 'mini.tail.ts.net.',
              TailscaleIPs: [`100.64.0.${calls}`],
            },
          },
        });
      },
    });

    const first = await withAmbientContext(testContext(), () => resolveEndpoint({ machine: 'mini' }));
    const second = await withAmbientContext(testContext(), () => resolveEndpoint({ machine: 'mini' }));

    expect(first).toEqual({
      url: 'wss://100.64.0.1:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(second).toEqual({
      url: 'wss://100.64.0.2:7443',
      servername: 'mini.tail.ts.net',
      host: 'mini.tail.ts.net:7443',
    });
    expect(calls).toBe(2);
  });

  it('re-probes on fresh:true, forgetTailscaleStatus, changed env, or after a transient failure', async () => {
    let calls = 0;
    setExecutor({
      runFileAsync: async () => {
        calls++;
        if (calls <= 2) {
          throw Object.assign(new Error('Command timed out after 5000ms: tailscale status --json'), {
            code: 'ETIMEDOUT',
          });
        }
        return JSON.stringify({
          ...RUNNING,
          Self: { DNSName: `laptop-${calls}.tail.ts.net.`, HostName: `laptop-${calls}` },
        });
      },
    });

    const context = testContext({ env: { ...process.env, TS_SOCKET: '/tmp/a.sock' } });
    await withAmbientContext(context, async () => {
      expect(await probeTailscaleStatusAsync()).toEqual({
        kind: 'unavailable',
        reason: '`tailscale status --json` failed: it timed out',
      });
      expect(calls).toBe(2);

      const first = await tailscaleStatusAsync();
      expect(first).toMatchObject({ Self: { HostName: 'laptop-3' } });
      expect(await tailscaleStatusAsync()).toEqual(first);
      expect(calls).toBe(3);

      const refreshed = await tailscaleStatusAsync(undefined, { fresh: true });
      expect(refreshed).toMatchObject({ Self: { HostName: 'laptop-4' } });
      expect(calls).toBe(4);

      forgetTailscaleStatus(context);
      const afterForget = await tailscaleStatusAsync();
      expect(afterForget).toMatchObject({ Self: { HostName: 'laptop-5' } });
      expect(calls).toBe(5);

      context.env = { ...context.env, TS_SOCKET: '/tmp/b.sock' };
      const afterEnvChange = await tailscaleStatusAsync();
      expect(afterEnvChange).toMatchObject({ Self: { HostName: 'laptop-6' } });
      expect(calls).toBe(6);
    });
  });

  it('does not let a cancelled caller abort or poison another caller sharing an in-flight probe', async () => {
    let resolveProbe!: (value: string) => void;
    const signals: (AbortSignal | undefined)[] = [];
    let calls = 0;
    setExecutor({
      runFileAsync: (_file, _args, opts) => {
        calls++;
        signals.push(opts.signal);
        return new Promise<string>((resolve) => {
          resolveProbe = resolve;
        });
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      const cancelled = new AbortController();
      const kept = new AbortController();

      const first = probeTailscaleStatusAsync(cancelled.signal);
      const second = probeTailscaleStatusAsync(kept.signal);
      expect(calls).toBe(1);

      cancelled.abort(new Error('first cancelled'));
      await expect(first).rejects.toThrow('first cancelled');
      expect(signals[0]?.aborted).toBe(false);

      resolveProbe(JSON.stringify(RUNNING));
      expect(await second).toEqual({ kind: 'running', status: RUNNING });
      expect(await tailscaleStatusAsync()).toEqual(RUNNING);
      expect(calls).toBe(1);
    });
  });

  it('aborts and evicts an in-flight probe when its sole caller cancels so a later call starts fresh', async () => {
    let calls = 0;
    const aborted: boolean[] = [];
    setExecutor({
      runFileAsync: (_file, _args, opts) => {
        calls++;
        if (calls === 1) {
          return new Promise<string>((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => {
              aborted.push(true);
              reject(opts.signal?.reason);
            });
          });
        }
        return Promise.resolve(JSON.stringify(RUNNING));
      },
    });

    const context = testContext();
    await withAmbientContext(context, async () => {
      const controller = new AbortController();
      const first = probeTailscaleStatusAsync(controller.signal);
      controller.abort(new Error('sole caller cancelled'));
      await expect(first).rejects.toThrow('sole caller cancelled');
      expect(aborted).toEqual([true]);

      expect(await probeTailscaleStatusAsync()).toEqual({ kind: 'running', status: RUNNING });
      expect(calls).toBe(2);
    });
  });
});
