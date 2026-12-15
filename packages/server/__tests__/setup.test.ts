import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { PassThrough } from 'node:stream';
import { readSetupJournal, type SetupCapability, type SetupJournal } from '@stim-cli/core/state';
import type { PairedDevice } from '../src/registry.ts';
import { writeSetupJournal, pruneSetupJournals } from '../src/setup-journal.ts';
import {
  confirmSetup,
  defaultSetupDeps,
  discardTypedAhead,
  parseSetupArgs,
  runSetup,
  setupClaim,
  setupVersionDecision,
  type SetupDeps,
} from '../src/setup.ts';
import { tailscaleInstall } from '@stim-cli/transport-tailscale';
import type { InstalledService } from '../src/service-plist.ts';

const now = Date.parse('2026-10-06T12:00:00Z');
const ticketBytes = Buffer.alloc(32, 7);
const ticket = ticketBytes.toString('base64url');
const args = ['--expires', '2026-10-06T12:30:00Z', '--build'];
const options = parseSetupArgs(args, now, ticket);
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-setup-'));
  process.env.STIM_HOME = home;
});
afterEach(() => {
  delete process.env.STIM_HOME;
  rmSync(home, { recursive: true, force: true });
});

function record(capability: SetupCapability, overrides: Partial<PairedDevice> = {}): PairedDevice {
  return {
    id: capability === 'build' ? 'build-id' : 'host-id',
    name: 'Client machine',
    publicKey: 'client-key',
    pairedAt: new Date(now).toISOString(),
    lastSeenAt: null,
    capabilities: [capability],
    setupJournal: options.journal,
    ...overrides,
  };
}

const health =
  (host: { screenRecording: boolean; accessibility: boolean }): SetupDeps['health'] =>
  async () => ({
    version: '1.16.0',
    stim: '1.16.0',
    stimHome: home,
    protocol: 2,
    stimBuild: 'digest',
    host: { name: 'Stim Host', ...host },
  });

function fixture(overrides: Partial<SetupDeps> = {}) {
  let time = now;
  let installClaim = false;
  let version = '1.16.0';
  const records: PairedDevice[] = [];
  const client = { spends: true };
  const stored: SetupCapability[][] = [];
  let secretLive = false;
  const snapshots: SetupJournal[] = [];
  const stdout: string[] = [],
    stderr: string[] = [];
  const actions: string[] = [];
  const installed: InstalledService = {
    label: 'dev.stim.server',
    host: '/Stim Host.app/Contents/MacOS/stim-host',
    node: '/node',
    script: '/server.mjs',
    port: 7787,
    env: [],
    pathPrepend: [],
    stimHome: home,
    logPath: '/log',
    managed: true,
    serve: { port: 7447, created: false },
    previousScript: null,
    programArguments: [],
  };
  const deps: SetupDeps = {
    platform: 'darwin',
    ticket,
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    tty: false,
    stdout: (line) => {
      stdout.push(line);
    },
    stderr: (line) => {
      stderr.push(line);
    },
    confirm: async () => false,
    permissionWait: async (ms) => {
      time += ms;
      return false;
    },
    preflight: async () => ({ dnsName: 'worker.ts.net' }),
    fingerprint: () => 'server-fingerprint',
    firewall: async () => null,
    claim: setupClaim,
    write: (hash, journal) => {
      writeSetupJournal(hash, journal);
      snapshots.push(structuredClone(journal));
    },
    prune: pruneSetupJournals,
    withInstallClaim: async (_label, work) => {
      installClaim = true;
      try {
        return await work();
      } finally {
        installClaim = false;
      }
    },
    installed: async () => installed,
    health: async () => ({
      version,
      stim: '1.16.0',
      stimHome: home,
      protocol: 2,
      stimBuild: 'digest',
      host: { name: 'Stim Host', screenRecording: true, accessibility: true },
    }),
    build: () => ({ version, stimBuild: 'digest' }),
    install: async (_versions, source) => {
      expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'server')?.state).toBe('running');
      expect(source).toEqual({ release: '1.16.0' });
      actions.push('install');
      return { script: '/server.mjs', build: { version: '1.16.0', stimBuild: 'digest' }, dir: '/versions' };
    },
    select: async () => {
      actions.push('select');
      version = '1.16.0';
      return 'Updated';
    },
    installHost: async () => {
      actions.push('host');
      return {
        app: '/Stim Host.app',
        executable: '/Stim Host.app/Contents/MacOS/stim-host',
        name: 'Stim Host',
        bundleId: 'dev.stim.host',
        replaced: false,
        adHoc: false,
      };
    },
    installJob: async (_opts, setup) => {
      expect(installClaim).toBe(true);
      expect(setup?.requestPermissions).toBe(false);
      actions.push('service');
      return [];
    },
    stale: async () => null,
    route: async () => ({ state: 'routed', port: 7447 }),
    prepareRoute: async () => ({ record: { port: 7447, created: false }, create: null }),
    recordRoute: async () => {},
    createRoute: async () => {
      actions.push('route');
    },
    watchRecords: () => () => {},
    records: () => {
      expect(installClaim).toBe(false);
      return records;
    },
    storeSecret: (secret, capabilities, expiresAt) => {
      expect(secret.equals(ticketBytes)).toBe(true);
      expect(expiresAt).toBe(options.expiresAt);
      stored.push(capabilities);
      secretLive = true;
      if (client.spends) records.push(...capabilities.map((c) => record(c)));
    },
    dropSecret: (journal) => {
      expect(journal).toBe(options.journal);
      secretLive = false;
    },
    panes: async () => ({ screen: 'Screen & System Audio Recording', control: 'Device Control and Data Access' }),
    requestPermissions: async () => {
      actions.push('permissions');
    },
    openPane: async (pane) => {
      actions.push(pane);
    },
    toolchain: async () => ({
      stimBuild: 'digest',
      arch: 'arm64',
      xcode: '27',
      simulatorSdk: '27',
      macosSdk: '27',
      cocoapods: '1.16',
      runtimes: ['iOS-27'],
      jdk: '17',
      androidSdk: { ndk: ['27'], buildTools: ['36'], platforms: ['36'] },
    }),
    node: '/node',
    versions: () => '/versions',
    stimBuild: 'digest',
    ...overrides,
  };
  return { deps, records, client, stored, secretLive: () => secretLive, stdout, stderr, actions, snapshots };
}

test('preflight refusal has no claim, journal or install effects', async () => {
  const f = fixture({
    preflight: async () => {
      throw new Error('Tailscale is not running');
    },
  });
  expect(await runSetup(args, '1.16.0', f.deps)).toBe(1);
  expect(readdirSync(home)).toEqual([]);
  expect(f.actions).toEqual([]);
});

test('plain setup prints the install that fixes a stale LaunchAgent it keeps running', async () => {
  const remedy = 'run `env -u STIM_HOME stim service install --port 7787` once when no build runs';
  const f = fixture({ stale: async () => ({ reason: "its plist does not start the engine's stimd shim", remedy }) });
  expect(await runSetup([...args, '--yes'], '1.16.0', f.deps)).toBe(0);
  expect(f.stdout.join('\n')).toContain(remedy);
});

test('setup finishes when the stale check cannot read launchd', async () => {
  const f = fixture({
    stale: async () => {
      throw new Error('launchctl print dev.stim.server failed: Operation not permitted');
    },
  });
  expect(await runSetup([...args, '--yes'], '1.16.0', f.deps)).toBe(0);
});

test('build and device-host are offered through one stored secret and a rerun never offers either again', async () => {
  const f = fixture();
  const both = [...args, '--device-host', '--yes', '--json'];
  expect(await runSetup(both, '1.16.0', f.deps)).toBe(0);
  expect(f.stored).toEqual([['build', 'device-host']]);
  expect(JSON.parse(f.stdout[0]!).granted.map((g: { id: string }) => g.id)).toEqual(['build-id', 'host-id']);
  expect(await runSetup([...args, '--device-host'], '1.16.0', f.deps)).toBe(0);
  expect(f.stored).toHaveLength(1);
  expect(f.stdout.some((line) => line.includes('already approved'))).toBe(true);
});

const testArgs = ['--expires', '2026-10-06T12:30:00Z', '--test'];

const testHealth: SetupDeps['health'] = async () => ({
  version: '1.16.0',
  stim: '1.16.0',
  stimHome: home,
  protocol: 2,
  stimBuild: 'digest',
  busy: { builds: 0, hostedSessions: 0, tests: 0 },
});

test('approving tests asks its own question, stores only test and checks no build tools', async () => {
  const questions: string[] = [];
  const f = fixture({
    tty: true,
    health: testHealth,
    confirm: async (question) => {
      questions.push(question);
      return true;
    },
    toolchain: async () => {
      throw new Error('a test approval must not check build tools');
    },
  });
  expect(await runSetup(testArgs, '1.16.0', f.deps)).toBe(0);
  expect(await runSetup([...testArgs, '--verbose'], '1.16.0', { ...f.deps, records: () => [] })).toBe(2);
  expect(questions).toEqual([
    'Approve the machine holding this ticket to run any command it sends on this Mac, as this user, with no sandbox? [Y/n] ',
    'Let the machine holding this setup ticket run any command it sends on this Mac, as this user, with no sandbox? [Y/n] ',
  ]);
  expect(f.stored[0]).toEqual(['test']);
  expect(readSetupJournal(options.journal)?.steps.some((step) => step.id.startsWith('tools'))).toBe(false);
});

test('an app server that predates test approval is refused for --test with its update remedy', async () => {
  const old = fixture({
    installed: async () => null,
    health: async () => ({ version: '1.16.0', protocol: 2, stim: '1.16.0', stimHome: home, stimBuild: 'digest' }),
  });
  expect(await runSetup([...testArgs, '--yes'], '1.16.0', old.deps)).toBe(1);
  expect(old.stored).toEqual([]);
  const server = readSetupJournal(options.journal)?.steps.find((s) => s.id === 'server');
  expect(server?.detail).toContain('predates test approval');
  expect(server?.fix).toContain('update Stim Desktop');
  const current = fixture({ installed: async () => null, health: testHealth });
  expect(await runSetup([...testArgs, '--yes'], '1.16.0', current.deps)).toBe(0);
  expect(current.stored).toEqual([['test']]);
});

const settingsArgs = ['--expires', '2026-10-06T12:30:00Z', '--settings'];

test('approving settings stores only settings, checks no build tools, and refuses a server that predates it', async () => {
  const questions: string[] = [];
  const f = fixture({
    tty: true,
    health: async () => ({
      version: '1.16.0',
      stim: '1.16.0',
      stimHome: home,
      protocol: 2,
      stimBuild: 'digest',
      settingsWrites: true,
    }),
    confirm: async (question) => {
      questions.push(question);
      return true;
    },
    toolchain: async () => {
      throw new Error('a settings approval must not check build tools');
    },
  });
  expect(await runSetup(settingsArgs, '1.16.0', f.deps)).toBe(0);
  expect(questions).toEqual([expect.stringContaining('change the Stim settings of')]);
  expect(f.stored).toEqual([['settings']]);
  const old = fixture({ installed: async () => null, health: testHealth });
  expect(await runSetup([...settingsArgs, '--yes'], '1.16.0', old.deps)).toBe(1);
  expect(old.stored).toEqual([]);
  const server = readSetupJournal(options.journal)?.steps.find((s) => s.id === 'server');
  expect(server?.detail).toContain('predates settings approval');
});

test('on Linux, setup approves --test', async () => {
  const f = fixture({ platform: 'linux', health: testHealth });
  expect(await runSetup([...testArgs, '--yes'], '1.16.0', f.deps)).toBe(0);
  expect(f.stored).toEqual([['test']]);
});

test.each(['win32', 'linux'] as const)(
  '%s hosting approval runs desktop apps under this user without granting build access',
  async (platform) => {
    const questions: string[] = [];
    const f = fixture({
      platform,
      tty: true,
      confirm: async (question) => {
        questions.push(question);
        return true;
      },
    });
    expect(await runSetup(['--expires', '2026-10-06T12:30:00Z', '--device-host'], '1.16.0', f.deps)).toBe(0);
    expect(f.stored).toEqual([['device-host']]);
    expect(questions.join(' ')).toContain('without a sandbox');
    expect(f.stdout.some((line) => /Session 0.*Run only when user is logged on/.test(line))).toBe(platform === 'win32');
  },
);

test('Windows hosting reports the scheduled task desktop requirement in JSON without macOS permissions', async () => {
  const f = fixture({ platform: 'win32' });
  expect(await runSetup([...args, '--device-host', '--yes', '--json'], '1.16.0', f.deps)).toBe(0);
  const { warnings } = JSON.parse(f.stdout.join(''));
  expect(warnings).toContainEqual(expect.stringContaining('Session 0'));
  expect(warnings).not.toContainEqual(expect.stringContaining('macOS permission'));
});

test('on Windows, setup approves --test', async () => {
  const f = fixture({ platform: 'win32', health: testHealth });
  expect(await runSetup([...testArgs, '--yes'], '1.16.0', f.deps)).toBe(0);
  expect(f.stored).toEqual([['test']]);
});

test('a declined capability is left out of the stored secret', async () => {
  const f = fixture({ tty: true, confirm: async (question) => question.includes('build') });
  expect(await runSetup([...args, '--device-host'], '1.16.0', f.deps)).toBe(1);
  expect(f.stored).toEqual([['build']]);
  expect(readSetupJournal(options.journal)?.granted).toEqual([{ capability: 'build', id: 'build-id' }]);
});

test('a setup claim blocks another run and names its exact removal command', async () => {
  const release = setupClaim();
  try {
    const f = fixture();
    expect(await runSetup([...args, '--yes'], '1.16.0', f.deps)).toBe(1);
    expect(f.actions).toEqual([]);
    expect(f.stderr.join('\n')).toContain('setup.claims');
    expect(f.stderr.join('\n')).toContain(process.platform === 'win32' ? 'Remove-Item -Force -LiteralPath' : 'rm -f');
    expect(readSetupJournal(options.journal)).toBeNull();
  } finally {
    release();
  }
});

test.each([
  ['1.16.0-rc.1', '1.16.0-rc.1', 'reuse'],
  ['1.16.0-rc.1', '1.16.0-rc.2', 'update'],
  ['1.16.0-rc.2', '1.16.0-rc.1', 'reuse'],
])('managed RC %s targeting %s retains full version ordering', (current, desired, expected) => {
  expect(setupVersionDecision({ version: current, protocol: 2, running: true }, desired, true)).toBe(expected);
});

test('refuses to reuse a running server that cannot record a settings approval', () => {
  const running = { version: '1.16.0', protocol: 2, running: true };
  expect(setupVersionDecision(running, '1.16.0', false, false, true)).toBe('no-settings');
  expect(setupVersionDecision({ ...running, settings: true }, '1.16.0', false, false, true)).toBe('reuse');
  expect(setupVersionDecision(running, '1.16.0', false, false, false)).toBe('reuse');
});

const APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

test.each([
  ['the Mac app is present', [APP, '/opt/bin/tailscale'], 'app'],
  ['only a PATH command is present', ['/opt/bin/tailscale'], 'cli'],
  ['no binary is present', [], 'none'],
  ['a tailscale outside PATH is ignored', ['/other/tailscale'], 'none'],
])('Tailscale install when %s', (_name, present, expected) => {
  expect(
    tailscaleInstall({ PATH: ['/usr/bin', '', '/opt/bin'].join(delimiter) }, (path) =>
      present.includes(path.replaceAll('\\', '/')),
    ),
  ).toBe(expected);
});

test('Desktop reuse installs no release or LaunchAgent and refuses an old app before waiting', async () => {
  const f = fixture({ installed: async () => null });
  expect(await runSetup([...args, '--yes'], '1.16.0', f.deps)).toBe(0);
  expect(f.actions).toEqual(['host']);
  const old = fixture({
    installed: async () => null,
    health: async () => ({ version: '1.20.2', protocol: 1, stim: '1.20.2', stimHome: home }),
  });
  expect(await runSetup([...args, '--yes'], '1.16.0', old.deps)).toBe(1);
  expect(old.stored).toEqual([]);
  expect(old.actions).toEqual([]);
  const fix = readSetupJournal(options.journal)?.steps.find((s) => s.id === 'server')?.fix;
  expect(fix).toContain('update Stim Desktop');
  expect(fix).toContain('npm install --global stim@1.16.0 and restart the server');
});

test('Funnel refuses before approval and records the off command', async () => {
  const f = fixture({ route: async () => ({ state: 'funneled', port: 7444, ports: [7443] }) });
  expect(await runSetup([...args, '--yes'], '1.16.0', f.deps)).toBe(1);
  expect(f.actions).toEqual(['host', 'service']);
  expect(f.stored).toEqual([]);
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'route')).toMatchObject({
    state: 'failed',
    fix: 'tailscale funnel --https=7443 off',
  });
});

test('a worker without Tailscale sets up on the local network, prints its key fingerprint and warns about the firewall', async () => {
  const noRoute = async () => {
    throw new Error('a local network setup must not touch tailscale serve');
  };
  const reused = fixture().deps.health;
  const f = fixture({
    preflight: async () => ({ dnsName: null, lan: true }),
    health: async (port) => {
      const found = await reused(port);
      return found && { ...found, lan: { addresses: ['10.0.0.92'], port: 7787 } };
    },
    firewall: async () => true,
    route: noRoute,
    prepareRoute: noRoute,
    createRoute: noRoute,
  });
  expect(await runSetup([...args, '--yes', '--json'], '1.16.0', f.deps)).toBe(0);
  const output = JSON.parse(f.stdout.join('\n'));
  expect(output).toMatchObject({
    ok: true,
    route: { state: 'local-network', dnsName: null },
    lan: ['ws://10.0.0.92:7787'],
    fingerprint: 'server-fingerprint',
    granted: [{ capability: 'build', id: 'build-id' }],
  });
  expect(output.warnings).toEqual([expect.stringMatching(/^The macOS firewall is on: when macOS asks whether \/node/)]);
  expect(
    f.snapshots.some((j) =>
      j.steps.some((s) => s.id === 'approve' && s.detail?.includes('server key fingerprint, server-fingerprint')),
    ),
  ).toBe(true);
});

test('a local network setup whose server listens on no local address refuses before storing the ticket', async () => {
  const f = fixture({ preflight: async () => ({ dnsName: null, lan: true }) });
  expect(await runSetup([...args, '--yes', '--json'], '1.16.0', f.deps)).toBe(1);
  expect(f.stored).toEqual([]);
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'lan')).toMatchObject({
    state: 'failed',
    detail: expect.stringContaining('server.lanAddresses'),
  });
});

test('a timed-out permission opens its settings pane, reports the lost feature, and keeps a partial-success journal', async () => {
  const f = fixture({ health: health({ screenRecording: false, accessibility: true }) });
  expect(await runSetup([...args, '--device-host', '--yes'], '1.16.0', f.deps)).toBe(3);
  expect(f.actions.filter((a) => a === 'Privacy_ScreenCapture')).toHaveLength(1);
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'permissions.screenRecording')).toMatchObject({
    state: 'pending',
    detail: 'pending: viewing hosted simulators will not work.',
  });
});

test.each(['linux', 'win32'] as const)(
  'on %s, setup approves builds under its user service without Stim Host or Apple tools',
  async (platform) => {
    const f = fixture({
      platform,
      installed: async () => ({
        label: 'dev.stim.server',
        host: null,
        node: '/node',
        script: '/server.mjs',
        port: 7787,
        env: [],
        pathPrepend: [],
        stimHome: home,
        protocol: 2,
        logPath: '/log',
        managed: true,
        serve: { port: 7447, created: false },
        previousScript: null,
        programArguments: [],
      }),
      installJob: async (_opts, setup) => {
        expect(setup?.host).toBeNull();
        f.actions.push('service');
        return [];
      },
      toolchain: async () => ({
        stimBuild: 'digest',
        arch: 'x64',
        xcode: null,
        simulatorSdk: null,
        macosSdk: null,
        cocoapods: null,
        runtimes: [],
        jdk: '17',
        androidSdk: { ndk: ['27'], buildTools: ['36'], platforms: ['36'] },
      }),
    });
    expect(await runSetup([...args, '--yes', '--json'], '1.16.0', f.deps)).toBe(0);
    expect(f.actions).toEqual(['service']);
    expect(f.stored).toEqual([['build']]);
    const output = JSON.parse(f.stdout.join(''));
    expect(output.warnings).not.toContainEqual(expect.stringContaining('Session 0'));
    expect(
      output.tools.filter((t: { state: string }) => t.state !== 'present').map((t: { tool: string }) => t.tool),
    ).toEqual(['Xcode', 'iOS runtime', 'CocoaPods']);
    expect(readSetupJournal(options.journal)?.steps.some((s) => s.id === 'host')).toBe(false);
  },
);

test('a newer managed server stays installed and a different Stim build produces partial success', async () => {
  const f = fixture({
    health: async () => ({ version: '1.17.0', protocol: 2, stim: '1.17.0', stimHome: home, stimBuild: 'new-digest' }),
  });
  expect(await runSetup([...args, '--yes', '--json'], '1.16.0', f.deps)).toBe(3);
  expect(f.actions).toEqual(['host', 'service']);
  expect(JSON.parse(f.stdout[0]!).server).toEqual({ version: '1.17.0', stimBuild: 'new-digest' });
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'tools.Stim build')?.state).toBe('pending');
});

test('an older managed server moves the engine to the setup version', async () => {
  let upgraded = false;
  const f = fixture({
    health: async () => ({
      version: upgraded ? '1.16.0' : '1.15.0',
      stim: '1.16.0',
      stimHome: home,
      protocol: 2,
      stimBuild: 'digest',
    }),
    select: async (version) => {
      expect(version).toBe('1.16.0');
      upgraded = true;
      return 'The engine now runs build 0123456789ab.';
    },
  });
  expect(await runSetup([...args, '--yes'], '1.16.0', f.deps)).toBe(0);
  expect(upgraded).toBe(true);
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'server')?.title).toBe('stim-server 1.16.0');
});

test('approval cannot outlive the ticket while a terminal question is open', async () => {
  const f = fixture({ tty: true });
  f.deps.confirm = async (_question, timeout) => {
    await f.deps.sleep(timeout);
    return true;
  };
  expect(await runSetup(args, '1.16.0', f.deps)).toBe(2);
  expect(f.stored).toEqual([]);
});

test('terminal permission skip names the unavailable feature without changing TCC or failing the grant', async () => {
  const f = fixture({
    tty: true,
    health: health({ screenRecording: true, accessibility: false }),
    permissionWait: async () => true,
  });
  expect(await runSetup([...args, '--device-host', '--yes', '--json'], '1.16.0', f.deps)).toBe(3);
  expect(JSON.parse(f.stdout[0]!).granted).toHaveLength(2);
  expect(JSON.parse(f.stdout[0]!).permissions).toEqual({ screenRecording: 'granted', deviceControl: 'skipped' });
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'permissions.deviceControl')?.detail).toContain(
    'controlling hosted simulators will not work',
  );
});

test('journal write failure stops installation, releases the claim, and still emits one failed JSON result', async () => {
  const f = fixture({
    write: () => {
      throw new Error('disk full');
    },
  });
  expect(await runSetup([...args, '--yes', '--json'], '1.16.0', f.deps)).toBe(1);
  expect(f.actions).toEqual([]);
  expect(f.stdout).toHaveLength(1);
  expect(JSON.parse(f.stdout[0]!).ok).toBe(false);
  expect(f.stderr.join('\n')).toContain('disk full');
  const release = setupClaim();
  release();
});

test.each(['no record', "another run's record", 'missing capability'])(
  'noninteractive setup with %s refuses before any installation or claim',
  async (kind) => {
    const f = fixture();
    if (kind !== 'no record')
      f.records.push(record('build', kind === 'missing capability' ? {} : { setupJournal: 'other' }));
    expect(await runSetup(kind === 'missing capability' ? [...args, '--device-host'] : args, '1.16.0', f.deps)).toBe(1);
    expect(f.actions).toEqual([]);
    expect(f.stored).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
  },
);

test('the later noninteractive guard refuses an approval revoked during installation', async () => {
  const f = fixture();
  f.records.push(record('build'));
  f.deps.installHost = async () => {
    f.records.length = 0;
    return {
      app: '/Stim Host.app',
      executable: '/Stim Host.app/Contents/MacOS/stim-host',
      name: 'Stim Host',
      bundleId: 'dev.stim.host',
      replaced: false,
      adHoc: false,
    };
  };
  expect(await runSetup(args, '1.16.0', f.deps)).toBe(1);
  expect(f.stored).toEqual([]);
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'approve')?.state).toBe('failed');
});

test('a route rollback failure records the exact removal remedy', async () => {
  const f = fixture({
    route: async () => ({ state: 'missing', port: 7449 }),
    prepareRoute: async () => ({
      record: { port: 7449, created: true },
      create: ['serve', '--bg', '--https=7449', 'http://127.0.0.1:7787'],
    }),
    createRoute: async (command) => {
      if (command.at(-1) === 'off') throw new Error('tailscale unavailable');
    },
  });
  expect(await runSetup([...args, '--yes'], '1.16.0', f.deps)).toBe(1);
  expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'route')).toMatchObject({
    state: 'failed',
    fix: 'tailscale serve --https=7449 --set-path=/ off',
  });
  expect(f.stdout.join('\n')).toContain('tailscale serve --https=7449 --set-path=/ off');
});

test.each(['SIGINT', 'close'] as const)(
  'a readline %s interrupt aborts the question, completes the journal and releases the claim',
  async (event) => {
    const stream = new PassThrough();
    const input = createInterface({ input: stream, output: new PassThrough() });
    const f = fixture({
      tty: true,
      confirm: (question, timeout) => {
        const result = confirmSetup(input, question, timeout);
        setImmediate(() => (event === 'close' ? input.close() : input.emit('SIGINT')));
        return result;
      },
    });
    expect(await runSetup(args, '1.16.0', f.deps)).toBe(1);
    expect(f.stored).toEqual([]);
    expect(readSetupJournal(options.journal)).toMatchObject({ done: true, exit: 1 });
    expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === 'approve')).toMatchObject({
      state: 'failed',
      detail: 'interrupted',
    });
    const release = setupClaim();
    release();
    stream.destroy();
  },
);

test.each([
  [false, '? [Y/n]'],
  [true, 'on this Mac)? [Y/n]'],
])(
  'the approval question defaults to Yes and names that it runs project code here (concise=%s)',
  async (concise, tail) => {
    const questions: string[] = [];
    const f = fixture({
      tty: true,
      confirm: async (question) => {
        questions.push(question);
        return false;
      },
    });
    const extra = concise ? [] : ['--verbose'];
    expect(await runSetup([...args, ...extra], '1.16.0', f.deps)).toBe(1);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(tail);
    expect(questions[0]).not.toContain('[y/N]');
    expect(concise ? questions[0] : f.stderr.concat(f.stdout).join('\n')).toContain('runs its');
  },
);

test('an Enter pressed before the question is discarded on a terminal and left alone without one', async () => {
  const tty = Object.assign(new PassThrough(), { isTTY: true });
  tty.write('\n');
  const discarded = discardTypedAhead(tty);
  await vi.runAllTimersAsync();
  await discarded;
  expect(tty.read()).toBeNull();
  const pipe = new PassThrough();
  pipe.write('y\n');
  await discardTypedAhead(pipe);
  expect(pipe.read()?.toString()).toBe('y\n');
});

test('a question timeout returns no answer rather than an interrupt refusal', async () => {
  const input = createInterface({ input: new PassThrough(), output: new PassThrough() });
  const answer = confirmSetup(input, 'Approve? ', 1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(answer).resolves.toBe(false);
});

test.each(['install', 'approval wait', 'tools'])(
  'an injected interrupt during %s fails the running step and finishes without waiting for work',
  async (during) => {
    const controller = new AbortController();
    const interrupt = () => {
      controller.abort();
      return new Promise<never>(() => {});
    };
    let closed = false;
    const f = fixture({
      signal: controller.signal,
      watchRecords: () => () => {
        closed = true;
      },
    });
    const active = during === 'install' ? 'server' : during === 'tools' ? 'tools' : 'approve';
    if (during === 'install') {
      f.deps.installed = async () => null;
      f.deps.health = async () => null;
      f.deps.install = interrupt;
    } else if (during === 'tools') f.deps.toolchain = interrupt;
    else {
      f.client.spends = false;
      f.deps.sleep = interrupt;
    }
    expect(await runSetup([...args, '--yes', '--json'], '1.16.0', f.deps)).toBe(1);
    expect(f.stored).toEqual(during === 'install' ? [] : [['build']]);
    expect(f.secretLive()).toBe(false);
    expect(closed).toBe(during !== 'install');
    expect(readSetupJournal(options.journal)).toMatchObject({ done: true, exit: 1 });
    expect(readSetupJournal(options.journal)?.steps.find((s) => s.id === active)).toMatchObject({
      state: 'failed',
      detail: 'interrupted',
    });
    expect(f.stdout).toHaveLength(1);
    expect(JSON.parse(f.stdout[0]!).ok).toBe(false);
    const release = setupClaim();
    release();
  },
);

test('a color terminal shows a refusal once, on stdout, and clears its running line before the question', async () => {
  const raw: string[] = [];
  const f = fixture({
    tty: true,
    display: { tty: true, color: true, raw: (t) => void raw.push(t) },
    confirm: async () => {
      expect(raw.at(-1)).toBe('\r\u001b[2K');
      return false;
    },
  });
  expect(await runSetup(args.slice(), '1.16.0', f.deps)).toBe(1);
  expect(f.stderr.join('\n')).not.toContain('approval refused');
  expect(f.stdout.join('\n')).toContain('build refused');
});

test('a registry hint completes only this ticket grant before the next approval repair', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const defaults = defaultSetupDeps();
  let changed = () => {};
  let closed = false;
  let entered = () => {};
  const sleeping = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = fixture({
    now: () => Date.now(),
    sleep: (ms, signal) => {
      entered();
      return defaults.sleep(ms, signal);
    },
    watchRecords: (notify) => {
      changed = notify;
      return () => {
        closed = true;
      };
    },
  });
  f.client.spends = false;
  let finished = false;
  const pending = runSetup([...args, '--yes'], '1.16.0', f.deps).then((code) => {
    finished = true;
    return code;
  });
  try {
    await sleeping;
    f.records.push(record('build', { setupJournal: 'another-ticket' }));
    changed();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toBe(false);
    f.records.push(record('build'));
    changed();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toBe(true);
    expect(closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBe(0);
    vi.clearAllTimers();
  }
});

test.each([
  ['', true],
  ['y', true],
  ['YES', true],
  ['n', false],
  ['N', false],
  ['no', false],
  ['maybe', false],
])('a terminal answer %j to the approval question is %s', async (answer, approved) => {
  const stream = new PassThrough();
  const input = createInterface({ input: stream, output: new PassThrough() });
  const result = confirmSetup(input, 'Approve? [Y/n] ', 1000);
  stream.write(`${answer}\n`);
  await expect(result).resolves.toBe(approved);
  stream.destroy();
});
