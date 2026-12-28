import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { planServe } from '@stim-cli/transport-tailscale';
import {
  applyServeEnvironment,
  parseEnvAssignment,
  parseInstalledPlist,
  renderPlist,
  argumentsWithScript,
  signatureProblem,
  stuckShimPid,
  validateServeEnvironment,
  type ServiceSpec,
} from '../src/service-plist.ts';
import { installService, statusLines, uninstallService, type ServiceStatus } from '../src/service.ts';
import type { WorkerRootUsage } from '../src/worker-areas.ts';
import type { KeepAwakeStatus } from '../src/keep-awake.ts';
import { serviceManager } from '../src/service-manager.ts';
import { releaseClaim, tryAcquireClaim } from '@stim-cli/core/ownership-claim';
import { permissionPanes } from '@stim-cli/core/state';
import { installHostApp, unpackRelease } from '../src/stim-host.ts';

const SPEC: ServiceSpec = {
  label: 'dev.stim.server',
  host: null,
  node: '/opt/homebrew/bin/node',
  script: '/Users/me/stim & co/node_modules/stim/bin/stim.mjs',
  port: 7787,
  env: ['GEM_HOME=/gems', 'LANG=en_US.UTF-8', 'EXPO_TOKEN=s3cr&t<x>==y'],
  pathPrepend: ['/gems/bin'],
  environment: { STIM_HOME: '/tmp/scratch home', SHELL: '/bin/zsh' },
  logPath: '/Users/me/Library/Logs/Stim/dev.stim.server.log',
  workingDirectory: '/Users/me',
  serve: { port: 7443, created: true },
};

describe('service plist', () => {
  it('reads --env KEY=VALUE from the arguments of a plist written before values moved to EnvironmentVariables', () => {
    const legacy = parseInstalledPlist({
      Label: SPEC.label,
      ProgramArguments: [SPEC.node, SPEC.script, '--port', '7787', '--env', 'GEM_HOME=/gems', '--env', 'OPTS=a=b'],
      EnvironmentVariables: { STIM_HOME: '/tmp/scratch home' },
    });
    expect(legacy?.env).toEqual(['GEM_HOME=/gems', 'OPTS=a=b']);
  });

  describe.skipIf(process.platform !== 'darwin')('with plutil', () => {
    it.each([null, '/Users/me/Applications/Stim Host Dev.app/Contents/MacOS/stim-host'])(
      'reads back the launcher and server arguments for host %s',
      (host) => {
        const dir = mkdtempSync(join(tmpdir(), 'stim-service-plist-'));
        try {
          const file = join(dir, 'job.plist');
          writeFileSync(file, renderPlist({ ...SPEC, host }));
          const json = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
          expect(json).toMatchObject({
            Label: SPEC.label,
            RunAtLoad: true,
            KeepAlive: true,
            ThrottleInterval: 30,
            ProcessType: 'Interactive',
          });
          expect(parseInstalledPlist(json)).toEqual({
            label: SPEC.label,
            host,
            node: SPEC.node,
            script: SPEC.script,
            port: 7787,
            env: SPEC.env,
            pathPrepend: SPEC.pathPrepend,
            stimHome: '/tmp/scratch home',
            logPath: SPEC.logPath,
            managed: true,
            serve: { port: 7443, created: true },
            previousScript: null,
            processType: json.ProcessType,
            programArguments: [
              ...(host ? [host, 'run'] : []),
              SPEC.node,
              SPEC.script,
              ...json.ProgramArguments.slice(host ? 4 : 2),
            ],
          });
          const next =
            '/Users/me/Library/Application Support/Stim/services/dev.stim.server/versions/2.0.0-0123456789abcdef/node_modules/stim/bin/stim.mjs';
          const installed = parseInstalledPlist(json)!;
          execFileSync('plutil', [
            '-replace',
            'ProgramArguments',
            '-json',
            JSON.stringify(argumentsWithScript(installed, next)),
            file,
          ]);
          execFileSync('plutil', ['-replace', 'StimService.PreviousScript', '-string', SPEC.script, file]);
          const switched = parseInstalledPlist(
            JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })),
          );
          expect(switched).toEqual({
            ...installed,
            script: next,
            previousScript: SPEC.script,
            programArguments: argumentsWithScript(installed, next),
          });
          const without = join(dir, 'plain.plist');
          writeFileSync(without, renderPlist({ ...SPEC, serve: null }));
          execFileSync('plutil', ['-lint', without]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  });
});

describe('serve environment', () => {
  it('applies --env after the base and prepends directories in order', () => {
    const result = applyServeEnvironment(
      { PATH: '/usr/bin', LANG: 'C', KEEP: '1' },
      ['LANG=en_US.UTF-8'],
      ['/a', '/b'],
    );
    expect(result).toEqual({ PATH: ['/a', '/b', '/usr/bin'].join(delimiter), LANG: 'en_US.UTF-8', KEEP: '1' });
  });

  it('takes a bare --env KEY from the environment launchd gave the process', () => {
    const base = { PATH: '/usr/bin', EXPO_TOKEN: 'from-login-shell' };
    const source = { EXPO_TOKEN: 's3cret', OTHER: 'x' };
    expect(applyServeEnvironment(base, ['EXPO_TOKEN', 'MISSING'], [], source)).toEqual({
      PATH: '/usr/bin',
      EXPO_TOKEN: 's3cret',
    });
  });

  it('rejects malformed entries and STIM_HOME', () => {
    expect(parseEnvAssignment('NOEQUALS')).toContain('KEY=VALUE');
    expect(validateServeEnvironment(['1BAD=x'], [])).toContain('KEY=VALUE');
    expect(validateServeEnvironment(['STIM_HOME=/x'], [])).toContain('STIM_HOME');
    expect(validateServeEnvironment([], ['relative/dir'])).toContain('absolute');
    expect(validateServeEnvironment(['A=b\u0001'], [])).toContain('control');
    expect(validateServeEnvironment(['A=b'], ['/abs'])).toBeNull();
  });
});

describe('service install checks', () => {
  describe.skipIf(process.platform !== 'darwin')('on macOS', () => {
    it('refuses to uninstall a label while another install or uninstall holds its claim', async () => {
      const home = mkdtempSync(join(tmpdir(), 'stim-service-claim-'));
      const previous = process.env.HOME;
      process.env.HOME = home;
      try {
        mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
        writeFileSync(join(home, 'Library', 'LaunchAgents', 'dev.stim.claimed.plist'), renderPlist(SPEC));
        const held = tryAcquireClaim({
          root: join(home, 'Library', 'Application Support', 'Stim', 'services', 'dev.stim.claimed', 'update.claims'),
          mode: 'exclusive',
        });
        expect(held.acquired).toBeDefined();
        await expect(uninstallService('dev.stim.claimed')).rejects.toThrow(
          'An install or uninstall of dev.stim.claimed is running',
        );
        releaseClaim(held.acquired);
      } finally {
        if (previous === undefined) delete process.env.HOME;
        else process.env.HOME = previous;
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  it('accepts only an npm signature report that vouches for every package', () => {
    expect(signatureProblem('{"invalid":[],"missing":[]}')).toBeNull();
    expect(
      signatureProblem(
        JSON.stringify({ invalid: [{ name: 'stim', version: '1.14.0', code: 'EINTEGRITYSIGNATURE' }], missing: [] }),
      ),
    ).toContain('invalid registry signatures or attestations: stim@1.14.0');
    expect(signatureProblem(JSON.stringify({ invalid: [], missing: [{ name: 'ws', version: '8.0.0' }] }))).toContain(
      'without registry signatures: ws@8.0.0',
    );
    expect(signatureProblem('npm ERR! audit signatures failed')).toContain('did not print a JSON report');
    const failure = signatureProblem(
      JSON.stringify({
        error: { code: 'ETARGET', summary: 'No matching version found for stim@99.0.0.', detail: 'Pick a version.' },
      }),
    );
    expect(failure).toContain('No matching version found for stim@99.0.0.');
    expect(failure).toContain('Pick a version.');
    expect(signatureProblem('', 'npm error first\nnpm error found no installed dependencies to audit')).toContain(
      'npm error found no installed dependencies to audit',
    );
  });
});

describe('a service job blocked before node starts', () => {
  const shim = '/Users/me/.stim/engine/bin/stimd';
  const ps = (...rows: string[]) => rows.join('\n');

  it.each([
    [
      'Stim Host still waits on its shim child',
      ps(`  100     1 /Apps/stim-host run ${shim} --service`, `  101   100 /bin/sh ${shim} --service --port 7787`),
      101,
    ],
    ['the systemd job is the shim itself', ps(`  100     1 /bin/sh ${shim} --service --port 7787`), 100],
    ["the shim already exec'd node", ps(`  101   100 /usr/bin/node /x/dist/cli.mjs __stimd --service`), null],
    ['the shim belongs to another job', ps(`  201   200 /bin/sh ${shim} --service`), null],
    ['a different script shares the prefix', ps(`  101   100 /bin/sh ${shim}2 --service`), null],
  ])('%s', (_name, output, expected) => {
    expect(stuckShimPid(output, 100, shim)).toBe(expected);
  });
});

describe('service status permissions', () => {
  const status: ServiceStatus = {
    label: SPEC.label,
    manager: 'launchd',
    installed: true,
    plist: '/Users/me/Library/LaunchAgents/dev.stim.server.plist',
    loaded: false,
    state: null,
    pid: null,
    runs: null,
    lastExitCode: null,
    port: SPEC.port,
    listener: null,
    health: null,
    serve: null,
    logPath: SPEC.logPath,
    node: SPEC.node,
    script: SPEC.script,
    previousScript: null,
    host: {
      app: '/Users/me/Applications/Stim Host Dev.app',
      name: 'Stim Host Dev',
      screenRecording: true,
      accessibility: false,
    },
    envNames: [],
    pathPrepend: [],
    stimBuild: { service: null, cli: null, match: null },
    stimd: null,
    followsEngine: null,
    stale: null,
    linger: null,
    stuckShim: null,
  };

  const line = (lines: string[], prefix: string) => lines.find((each) => each.startsWith(`  ${prefix}`)) ?? '';

  it('keeps unreported grants unknown instead of claiming access was denied', () => {
    const lines = statusLines(
      { ...status, host: { ...status.host!, screenRecording: null, accessibility: null } },
      permissionPanes(14),
    );
    expect(line(lines, 'Screen Recording:')).toContain('unknown');
    expect(line(lines, 'Accessibility:')).toContain('unknown');
  });

  it("names a stimd that holds the home on another port than the service's, and a unit pinned to one build", () => {
    const lines = statusLines(
      { ...status, stimd: { pid: 41, port: 35679 }, followsEngine: false },
      permissionPanes(27),
    );
    expect(line(lines, 'stimd:')).toContain(`pid 41 holds this Stim home and serves port 35679, not port ${SPEC.port}`);
    expect(line(lines, 'engine:')).toContain('stim service install');
    const served = statusLines(
      { ...status, stimd: { pid: 41, port: SPEC.port }, followsEngine: true },
      permissionPanes(27),
    );
    expect(line(served, 'stimd:')).toBe('');
    expect(line(served, 'engine:')).toBe('');
  });

  it('prints why the unit is stale with the install that fixes it, and nothing for a current one', () => {
    const stale = { reason: 'its unit sets no KillMode=', remedy: 'run `stim service install --port 7787` once' };
    expect(line(statusLines({ ...status, stale }, permissionPanes(27)), 'stale:')).toBe(
      '  stale: its unit sets no KillMode=; run `stim service install --port 7787` once',
    );
    expect(line(statusLines(status, permissionPanes(27)), 'stale:')).toBe('');
  });

  it('reports a server that listens but cannot read its Stim home as degraded, not ok', () => {
    const health = {
      startup: { state: 'ready' as const },
      version: '1',
      stim: '1',
      stimHome: '/h',
      tailscale: null,
      route: null,
      keepAwake: null,
      workerRoot: null,
    };
    expect(line(statusLines({ ...status, health }, permissionPanes(27)), 'health:')).toMatch(/^ {2}health: ok,/);
    const degraded = { ...health, startup: { state: 'degraded' as const, reason: 'A read did not finish.' } };
    expect(line(statusLines({ ...status, health: degraded }, permissionPanes(27)), 'health:')).toMatch(
      /^ {2}health: degraded.*A read did not finish\./,
    );
    const pending = { ...health, startup: { state: 'pending' as const } };
    expect(line(statusLines({ ...status, health: pending }, permissionPanes(27)), 'health:')).toMatch(
      /^ {2}health: starting/,
    );
  });

  it('prints what can lock a hosting Mac with the command that turns it off, and nothing otherwise', () => {
    const health = {
      startup: { state: 'ready' as const },
      version: '1',
      stim: '1',
      stimHome: '/h',
      tailscale: null,
      route: null,
      keepAwake: null,
      workerRoot: null,
    };
    const lines = (screenLock?: NonNullable<ServiceStatus['health']>['screenLock']) =>
      statusLines(
        { ...status, health: { ...health, ...(screenLock ? { screenLock } : {}) } },
        permissionPanes(27),
      ).filter((each) => each.startsWith('  screen lock:'));
    const off = { disableScreenLock: true, askForPassword: null, idleTimeSeconds: 0, displaySleepMinutes: 0 };
    expect(lines({ ...off, displaySleepMinutes: 10 })).toEqual([
      '  screen lock: the display sleeps after 10 idle minutes; if this Mac may stay unlocked, turn that off with `sudo pmset -a displaysleep 0`',
    ]);
    expect(lines(off)).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it('reports whether the keep-awake assertion is held, and why not', () => {
    const health = {
      startup: { state: 'ready' as const },
      version: '1',
      stim: '1',
      stimHome: '/h',
      tailscale: null,
      route: null,
      workerRoot: null,
    };
    const keepAwakeLine = (keepAwake: KeepAwakeStatus | null) =>
      line(statusLines({ ...status, health: { ...health, keepAwake } }, permissionPanes(27)), 'keep awake:');
    expect(keepAwakeLine({ setting: true, held: true, pid: 4242 })).toBe('  keep awake: held (caffeinate pid 4242)');
    expect(keepAwakeLine({ setting: true, held: false, reason: 'unsupported' })).toContain('only macOS supports it');
    expect(keepAwakeLine({ setting: true, held: false, reason: 'not-listening' })).toContain('no tailnet or local');
    expect(keepAwakeLine(null)).toBe('');
  });

  it('reports the measured worker root size, and says when it has not been measured', () => {
    const workerRootLine = (workerRoot: WorkerRootUsage | null) =>
      line(
        statusLines(
          {
            ...status,
            health: {
              startup: { state: 'ready' },
              version: '1',
              stim: '1',
              stimHome: '/h',
              tailscale: null,
              route: null,
              keepAwake: null,
              workerRoot,
            },
          },
          permissionPanes(27),
        ),
        'worker root:',
      );
    expect(workerRootLine(null)).toBe('  worker root: size not measured');
    expect(
      workerRootLine({
        path: '/Volumes/SSD/worker',
        bytes: 383.5 * 1024 ** 3,
        measuredAt: new Date(Date.now() - 2.5 * 3_600_000).toISOString(),
      }),
    ).toBe('  worker root: /Volumes/SSD/worker, 383.5 GB, measured 2 h ago');
  });

  it('points a node-first service at reinstalling', () => {
    expect(statusLines({ ...status, host: null }, permissionPanes(27)).join('\n')).toContain(
      '`stim service install` again',
    );
  });
});

describe('host app', () => {
  describe.skipIf(process.platform !== 'darwin')('install', () => {
    let home: string;
    let previousHome: string | undefined;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'stim-host-home-'));
      previousHome = process.env.HOME;
      process.env.HOME = home;
    });
    afterEach(() => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    });

    it('keeps an identical bundle, removes abandoned builds and refuses a bundle it does not own', async () => {
      const sources = join(import.meta.dirname, '..', 'host');
      const applications = join(home, 'Applications');
      const first = await installHostApp(sources, null);
      expect(first).toMatchObject({ bundleId: 'dev.stim.host.dev', replaced: true });
      execFileSync('codesign', ['--verify', '--strict', first.app]);
      const abandoned = join(applications, '.Stim Host Dev.app.999999.tmp-x');
      mkdirSync(abandoned);
      expect((await installHostApp(sources, null)).replaced).toBe(false);
      expect(readdirSync(applications)).toEqual(['Stim Host Dev.app']);
      writeFileSync(
        join(first.app, 'Contents', 'Info.plist'),
        '<plist><dict><key>CFBundleIdentifier</key><string>com.example.other</string></dict></plist>',
      );
      await expect(installHostApp(sources, null)).rejects.toThrow(/not a Stim Host Dev bundle/);
    }, 120_000);

    it('refuses a release zip that does not match the pin or lacks the Developer ID signature', async () => {
      const app = join(home, 'build', 'Stim Host.app');
      mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
      execFileSync('cp', ['/usr/bin/true', join(app, 'Contents', 'MacOS', 'stim-host')]);
      writeFileSync(
        join(app, 'Contents', 'Info.plist'),
        readFileSync(join(import.meta.dirname, '..', 'host', 'Info.plist')),
      );
      execFileSync('codesign', ['--force', '--sign', '-', app]);
      const archive = join(home, 'StimHost.zip');
      execFileSync('ditto', ['-c', '-k', '--keepParent', app, archive]);
      const zip = readFileSync(archive);
      const sha256 = createHash('sha256').update(zip).digest('hex');
      const unpack = (pin: string) => unpackRelease(zip, pin, mkdtempSync(join(home, 'unpack-')));
      await expect(unpack('0'.repeat(64))).rejects.toThrow(/SHA-256/);
      await expect(unpack(sha256)).rejects.toThrow(/not signed by App & Flow's Developer ID/);
    });
  });
});

it('keeps --env values out of the server arguments and escapes them in EnvironmentVariables', () => {
  const plist = renderPlist(SPEC);
  const [, afterArguments = ''] = plist.split('<key>ProgramArguments</key>');
  const [programArguments = '', afterArray = ''] = afterArguments.split('</array>');
  expect(programArguments).toContain('<string>EXPO_TOKEN</string>');
  expect(programArguments).not.toContain('s3cr');
  expect(programArguments).not.toContain('GEM_HOME=');
  expect(afterArray).toContain('<key>EXPO_TOKEN</key>\n\t\t<string>s3cr&amp;t&lt;x&gt;==y</string>');
  expect(afterArray).toContain('<key>GEM_HOME</key>\n\t\t<string>/gems</string>');
});

it('refuses a Funnel route and an unreadable config, and never plans to create over them', () => {
  expect(planServe({ state: 'funneled', ports: [443], port: 7444 }, 7787, null)).toMatchObject({
    refusal: expect.stringContaining('Funnel'),
  });
  expect(planServe({ state: 'unknown', reason: 'it timed out', port: 7443 }, 7787, null)).toMatchObject({
    refusal: expect.stringContaining('not changing the route'),
  });
});

describe.skipIf(process.platform !== 'darwin')('managed unit conversion', () => {
  it("converts all recorded managed units and preserves each unit's options and route", async () => {
    const home = mkdtempSync(join(tmpdir(), 'stim-service-convert-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('STIM_HOME', join(home, 'state'));
    const manager = serviceManager();
    const running = new Set<string>();
    vi.spyOn(manager, 'job').mockImplementation(async (label) =>
      running.has(label) ? { state: 'running', pid: process.pid, runs: 1, lastExitCode: null } : null,
    );
    vi.spyOn(manager, 'start').mockImplementation(async (label) => {
      running.add(label);
      return { ok: true, stdout: '', stderr: '' };
    });
    vi.spyOn(manager, 'host').mockResolvedValue(null);
    vi.spyOn(manager, 'sessionNotes').mockResolvedValue([]);
    vi.stubGlobal('fetch', async (url: string) => {
      const port = Number(new URL(url).port);
      if (!running.has(`dev.stim.convert${port}`)) throw new Error('not listening');
      return new Response(JSON.stringify({ server: 'stim-server', version: '1.42.0', startup: { state: 'ready' } }));
    });
    const records = Array.from([7790, 7791], (port): ServiceSpec => ({
      ...SPEC,
      label: `dev.stim.convert${port}`,
      port,
      script: join(home, 'old', 'stim-server.mjs'),
      env: [`TOOL_PORT=${port}`],
      pathPrepend: [join(home, `tools-${port}`)],
      environment: port === 7790 ? { STIM_HOME: join(home, `state-${port}`) } : {},
      serve: { port: port + 100, created: port === 7790 },
    }));
    try {
      for (const record of records) {
        mkdirSync(manager.root(record.label), { recursive: true });
        mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
        const old = renderPlist(record).replace('\t\t<string>serve</string>\n\t\t<string>--service</string>\n', '');
        writeFileSync(manager.file(record.label), old);
      }
      await installService();
      for (const record of records) {
        const installed = await manager.read(record.label);
        expect(installed).toMatchObject({
          label: record.label,
          port: record.port,
          env: record.env,
          pathPrepend: record.pathPrepend,
          stimHome: record.environment.STIM_HOME ?? null,
          serve: record.serve,
          managed: true,
        });
        expect(installed?.script).toMatch(/\/stim\.mjs$/);
        expect(installed?.programArguments.slice(2, 4)).toEqual(['serve', '--service']);
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
