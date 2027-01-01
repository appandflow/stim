import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  probeTailscaleStatus,
  readRawTailscaleStatus,
  readTailscaleStatus,
  serveRoute,
  whois,
} from '../src/tailscale.ts';

const APP_CLI = `#!/usr/bin/env node
const term = process.env.TERM;
if (!term) {
  console.log('The Tailscale GUI failed to start: The operation could not be completed. (Tailscale.CLIError error 3.)');
  process.exit(0);
}
if (process.argv[2] === 'whois') {
  console.log(JSON.stringify({ Node: { StableID: 'node-' + term, Name: 'laptop.tail.ts.net.' }, UserProfile: { LoginName: 'a@b.c' } }));
} else if (process.argv[2] === 'serve') {
  console.log('{}');
} else {
  console.log(JSON.stringify({ BackendState: 'Running', TailscaleIPs: ['100.64.0.1'], Self: { DNSName: term + '.tail.ts.net.', HostName: 'mac' } }));
}
`;

describe.skipIf(process.platform === 'win32')('Tailscale status on a large tailnet', () => {
  let dir: string;
  let binary: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'stim-tailscale-large-'));
    binary = join(dir, 'tailscale');
    // Larger than Node's default 1 MiB execFile maxBuffer, as a tailnet with many peers prints.
    writeFileSync(
      binary,
      `#!/usr/bin/env node
console.log(JSON.stringify({ BackendState: 'Running', TailscaleIPs: ['100.64.0.1'], Self: { DNSName: 'mac.tail.ts.net.' }, Peer: { p: 'x'.repeat(2 * 1024 * 1024) } }));
`,
    );
    chmodSync(binary, 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the whole status', async () => {
    const env = { PATH: process.env.PATH };
    expect(await readRawTailscaleStatus(binary, env)).toMatchObject({ BackendState: 'Running' });
    expect(await readTailscaleStatus(binary, env)).toMatchObject({ state: 'running', dnsName: 'mac.tail.ts.net' });
  });
});

describe.skipIf(process.platform === 'win32')('Tailscale CLI environment', () => {
  let dir: string;
  let binary: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'stim-tailscale-env-'));
    binary = join(dir, 'tailscale');
    writeFileSync(binary, APP_CLI);
    chmodSync(binary, 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('runs every call with a TERM when the service environment has none, as the Tailscale.app CLI needs', async () => {
    const env = { PATH: process.env.PATH };
    expect(await whois(binary, env, '100.64.0.2')).toMatchObject({ nodeId: 'node-dumb' });
    expect(await readTailscaleStatus(binary, env)).toMatchObject({ state: 'running', dnsName: 'dumb.tail.ts.net' });
    expect(await readRawTailscaleStatus(binary, env)).toMatchObject({ BackendState: 'Running' });
    expect(await serveRoute(binary, env, 7787, [])).toMatchObject({ state: 'missing' });
  });
});

describe.skipIf(process.platform === 'win32')('probeTailscaleStatus failure classification', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'stim-tailscale-probe-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function script(name: string, body: string): string {
    const file = join(dir, name);
    writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  }

  it('distinguishes timeouts and non-JSON output from genuine stopped state', async () => {
    const env = { PATH: process.env.PATH };
    const slow = script('slow', 'setTimeout(() => {}, 10_000);');
    const stopped = script('stopped', 'console.log(JSON.stringify({ BackendState: "Stopped" })); process.exit(1);');
    const broken = script('broken', 'console.log("not json");');

    expect(await probeTailscaleStatus(slow, env, 100)).toEqual({
      state: { state: 'unavailable', reason: '`tailscale status --json` failed: it timed out' },
      raw: null,
    });
    expect(await probeTailscaleStatus(stopped, env, 1000)).toEqual({
      state: { state: 'not-running', backendState: 'Stopped' },
      raw: null,
    });
    expect(await probeTailscaleStatus(broken, env, 1000)).toEqual({
      state: { state: 'unavailable', reason: '`tailscale status --json` printed output that is not JSON' },
      raw: null,
    });
  });
});
