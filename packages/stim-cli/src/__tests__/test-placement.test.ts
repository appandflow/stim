import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signalLedGroup } from '../engine/slot-command.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { BuildHost } from '../job/offload/host.ts';
import { TestRuns } from '../job/offload/test-host.ts';
import { testPlacement } from '../offload/test-client.ts';
import { makeExecutor } from './_factories.ts';

const loaded = 'all 2 test slots busy';

test.each([
  ['local stays here even when loaded', { selected: 'local', saturation: loaded }, { where: 'local', note: null }],
  ['auto stays here while this machine is not loaded', { selected: 'auto' }, { where: 'local', note: null }],
  [
    'auto goes remote when loaded, and may come back',
    { selected: 'auto', saturation: loaded },
    { where: 'remote', fallback: true, note: expect.stringContaining(loaded) },
  ],
  [
    'remote goes remote first, and may come back',
    { selected: 'remote' },
    { where: 'remote', fallback: true, note: null },
  ],
  ['remote-only never comes back', { selected: 'remote-only' }, { where: 'remote', fallback: false, note: null }],
  ['a machine name never comes back', { selected: 'mini' }, { where: 'remote', fallback: false, note: null }],
  [
    'a nested run stays here when loaded',
    { selected: 'auto', saturation: loaded, nested: true },
    { where: 'local', note: expect.stringContaining('another stim test run') },
  ],
  [
    'a run with services stays here under remote',
    { selected: 'remote', services: true },
    { where: 'local', note: expect.stringContaining('services') },
  ],
  [
    'a Bun project stays here under remote',
    { selected: 'remote', bun: () => true },
    { where: 'local', note: expect.stringContaining('Bun') },
  ],
  [
    'a nested run under remote-only is refused',
    { selected: 'remote-only', nested: true },
    { where: 'refused', message: expect.stringContaining('another stim test run') },
  ],
  [
    'a run with services on a machine test.remote names is refused, naming the setting',
    { selected: 'mini', services: true, source: 'test.remote' },
    { where: 'refused', message: expect.stringContaining('test.remote mini') },
  ],
] as const)('%s', (_name, input, expected) => {
  expect(
    testPlacement({ source: '--remote', nested: false, services: false, bun: () => false, saturation: null, ...input }),
  ).toEqual(expected);
});

test('TestRuns.offer checks the worker PATH for cargo and nextest on Rust offers', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-test-offer-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { maxLoadPerCore: 1000 } }));
  vi.stubEnv('STIM_HOME', home);
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const stub = (name: string) => {
    const file = join(bin, `${name}${ext}`);
    writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
    if (process.platform !== 'win32') chmodSync(file, 0o755);
  };
  const make = (env: NodeJS.ProcessEnv) => {
    const host = new BuildHost({ worker: '', env, limits: { minFreeBytes: 0 } });
    const session = host.session('laptop', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
    return new TestRuns({ host, session, client: 'laptop', worker: [], send: () => {} });
  };
  try {
    const runs = make({ PATH: bin, ...(process.platform === 'win32' ? { PATHEXT: '.CMD;.EXE' } : {}) });
    expect(runs.offer({ repo: 'app', kind: 'js' })).toEqual({ result: { declined: null } });
    expect(runs.offer({ repo: 'app', kind: 'rust' })).toEqual({ result: { declined: 'cargo not on PATH' } });
    stub('cargo');
    expect(runs.offer({ repo: 'app', kind: 'rust' })).toEqual({ result: { declined: null } });
    expect(runs.offer({ repo: 'app', kind: 'rust', runner: 'nextest' })).toEqual({
      result: { declined: 'cargo-nextest not on PATH' },
    });
    stub('cargo-nextest');
    expect(runs.offer({ repo: 'app', kind: 'rust', runner: 'nextest' })).toEqual({ result: { declined: null } });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

test('signalLedGroup on Windows terminates the process tree with taskkill only when the leader is still running or verified', () => {
  const calls: { file: string; args: readonly string[] }[] = [];
  setExecutor(
    makeExecutor({
      runFileQuiet: (file, args) => {
        calls.push({ file, args });
        return '';
      },
    }),
  );
  try {
    expect(signalLedGroup({ pid: 4242, processToken: null }, 'SIGTERM', true, 'win32')).toBe(true);
    expect(calls).toEqual([{ file: expect.stringMatching(/taskkill\.exe$/i), args: ['/PID', '4242', '/T', '/F'] }]);
    calls.length = 0;
    expect(signalLedGroup({ pid: 4242, processToken: null }, 'SIGTERM', false, 'win32')).toBe(false);
    expect(calls).toEqual([]);
  } finally {
    resetExecutor();
  }
});
