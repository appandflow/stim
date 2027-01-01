import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withAmbientContext } from '@stim-cli/core';
import { afterEach, describe, expect, it } from 'vitest';
import { resetExecutor, setExecutor } from '../exec.ts';
import { resolveEndpoint } from '../offload/tailnet.ts';
import { probeTailscaleStatusAsync, rawTailscaleStatusAsync, tailscaleStatusAsync } from '../tailscale-status.ts';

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
});
