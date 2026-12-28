import { DESKTOP_API } from '@stim-cli/core/protocol';
import { describe, expect, it } from 'vitest';
import { health, reading, service, setup } from './_server-setup.ts';
import {
  classifyServers,
  type InstalledServerService,
  type ServerSetup,
  parseProcessRows,
  parseServerProcesses,
  serverSetupFindings,
} from '../diagnostics/server-setup.ts';

const PS = `
    1     0 /sbin/launchd
29063     1 /Applications/Stim.app/Contents/MacOS/StimDesktop
29421 29063 /Applications/Stim.app/Contents/Resources/stim-server/bin/node /Applications/Stim.app/Contents/Resources/stim-server/node_modules/@stim-cli/server/dist/stim-server.mjs --port 7787
40100     1 /Users/me/Library/Application Support/Stim/Stim Host.app/Contents/MacOS/stim-host run /Users/me/.nvm/versions/node/v22.22.2/bin/node /Users/me/Library/Application Support/Stim/services/dev.stim.server/versions/1.40.0/node_modules/@stim-cli/server/dist/stim-server.mjs --port 7788 --path-prepend /opt/homebrew/bin
40110 40100 /Users/me/.nvm/versions/node/v22.22.2/bin/node /Users/me/Library/Application Support/Stim/services/dev.stim.server/versions/1.40.0/node_modules/@stim-cli/server/dist/stim-server.mjs --port 7788 --path-prepend /opt/homebrew/bin
50200  4000 node --no-warnings /Users/me/.nvm/versions/node/v22.22.2/bin/stim-server --port 7790
50300  4000 /Users/me/.nvm/versions/node/v22.22.2/bin/node /Users/me/.nvm/versions/node/v22.22.2/bin/stim-server --share --port 54011
50400  4000 /Users/me/.nvm/versions/node/v22.22.2/bin/node /Users/me/.nvm/versions/node/v22.22.2/bin/stim-server service update --release 1.41.0
50500  4000 tail -f /Users/me/.stim/server/share-server.log
50600  4000 vim /Users/me/Developer/stim/packages/server/bin/stim-server.ts
`;

describe('parseServerProcesses', () => {
  it('discovers router and dist serve processes without counting other CLI invocations', () => {
    const router = '/Users/me/Stim CLI/bin/stim.mjs';
    const cli = '/Users/me/stim/dist/cli.mjs';
    const ps = [
      `800 1 node ${router} serve --share --port=54011`,
      `801 1 node ${cli} serve --service`,
      `802 1 node ${router} service update --release 1.41.0`,
      `803 1 node ${cli}`,
      `804 1 node ${router} serve --help`,
      `805 1 node ${cli} serve --version`,
      '806 1 node /Users/me/other/cli.mjs serve',
    ].join('\n');
    expect(parseServerProcesses(ps).map(({ pid, script, port, share }) => ({ pid, script, port, share }))).toEqual([
      { pid: 800, script: router, port: 54011, share: true },
      { pid: 801, script: cli, port: 7787, share: false },
    ]);
  });

  it('does not count an npx wrapper or a shell wrapper, and reads --port=<n>', () => {
    const ps = [
      '700 1 /usr/local/bin/node /usr/local/lib/node_modules/npm/bin/npm-cli.js exec stim-server --port 7791',
      '701 700 node /Users/me/.npm/_npx/abc/node_modules/.bin/stim-server --port 7791',
      '710 1 sh -c node /Users/me/bin/stim-server --port 7792',
      '720 1 node /Users/me/bin/stim-server --port=7793',
    ].join('\n');
    expect(parseServerProcesses(ps).map(({ pid, port }) => ({ pid, port }))).toEqual([
      { pid: 701, port: 7791 },
      { pid: 720, port: 7793 },
    ]);
  });

  it('reads only node processes that run the server without a subcommand', () => {
    expect(parseServerProcesses(PS).map(({ pid, port, share }) => ({ pid, port, share }))).toEqual([
      { pid: 29421, port: 7787, share: false },
      { pid: 40110, port: 7788, share: false },
      { pid: 50200, port: 7790, share: false },
      { pid: 50300, port: 54011, share: true },
    ]);
  });
});

describe('classifyServers', () => {
  it('names the starter: the service job, the bundled Desktop server, `stim share`, or a person', () => {
    const rows = parseProcessRows(PS);
    const kinds = classifyServers(parseServerProcesses(PS), rows, [service()]).map(({ pid, kind, label }) => ({
      pid,
      kind,
      label,
    }));
    expect(kinds).toEqual([
      { pid: 29421, kind: 'desktop', label: undefined },
      { pid: 40110, kind: 'service', label: 'dev.stim.server' },
      { pid: 50200, kind: 'manual', label: undefined },
      { pid: 50300, kind: 'share', label: undefined },
    ]);
  });
});

const codes = (value: ServerSetup) => serverSetupFindings(value).map((finding) => finding.code);

describe('serverSetupFindings', () => {
  it('keeps the service when Desktop and a manual server also serve the home, and says how to stop the rest', () => {
    const [finding] = serverSetupFindings(
      setup({
        servers: [
          reading({}),
          reading({ pid: 200, port: 7787, kind: 'desktop', label: undefined }),
          reading({ pid: 300, port: 7790, kind: 'manual', label: undefined }),
        ],
      }),
    );
    expect(finding).toMatchObject({ code: 'server-multiple', level: 'cost' });
    expect(finding?.fix).toContain('Keep pid 100, the dev.stim.server service');
    expect(finding?.fix).toContain('-stimEngine <package dir>');
    expect(finding?.fix).toContain('`kill 300`');
  });

  it('keeps the server that holds the local socket when no service is installed', () => {
    const [finding] = serverSetupFindings(
      setup({
        services: [],
        servers: [
          reading({ pid: 200, port: 7787, kind: 'desktop', label: undefined }),
          reading({ pid: 300, port: 7790, kind: 'manual', label: undefined }),
        ],
        local: { port: 7790, version: '1.41.0', desktopApi: 0 },
      }),
    );
    expect(finding?.fix).toContain('Keep pid 300');
  });

  it('does not count servers of different Stim homes or a `stim share` server as one home served twice', () => {
    expect(
      codes(
        setup({
          servers: [
            reading({}),
            reading({
              pid: 300,
              port: 7790,
              kind: 'manual',
              label: undefined,
              health: health({ stimHome: '/tmp/scratch' }),
            }),
            reading({ pid: 400, port: 54011, kind: 'share', label: undefined }),
          ],
        }),
      ),
    ).toEqual(['server-home', 'server-leftover']);
  });

  it('suggests a service update for an older service server and an app update for the bundled one', () => {
    const findings = serverSetupFindings(
      setup({
        servers: [
          reading({ health: health({ stim: '1.40.0' }) }),
          reading({
            pid: 200,
            port: 7787,
            kind: 'desktop',
            label: undefined,
            health: health({ stim: '1.40.0', stimHome: '/Users/me/other' }),
          }),
        ],
      }),
    );
    const versions = findings.filter((each) => each.code === 'server-version');
    expect(versions[0]?.fix).toBe(
      "Run `STIM_HOME=/Users/me/.stim stim service install --port 7788`. The service does not run the engine's stimd shim, so `stim engine update` does not move it.",
    );
    expect(versions[1]?.fix).toContain('Update Stim Desktop');
  });

  it('reinstalls a 1.x service with its options and the migration guide, and moves an engine service with the engine', () => {
    const old = service({ label: 'worker' });
    old.installed = {
      ...old.installed,
      label: 'worker',
      env: ['ANDROID_HOME=/opt/android', 'SECRET_TOKEN=hunter2'],
      pathPrepend: ['/opt/homebrew/bin', '/Users/me/My Tools'],
    };
    const [legacy] = serverSetupFindings(
      setup({
        version: '2.0.0',
        services: [old],
        servers: [reading({ label: 'worker', health: health({ stim: '1.40.0' }) })],
      }),
    );
    expect(legacy?.fix).toBe(
      "Follow https://stim.appandflow.com/docs/migrate-to-2#for-agents first. At its services step, once active work has drained, run `STIM_HOME=/Users/me/.stim stim service install --label worker --port 7788 --path-prepend /opt/homebrew/bin --path-prepend '/Users/me/My Tools' --env ANDROID_HOME=<value> --env SECRET_TOKEN=<value>`, with each <value> set to what the service sets now. The service does not run the engine's stimd shim, so `stim engine update` does not move it.",
    );
    expect(legacy?.fix).not.toContain('hunter2');
    const defaultHome = service();
    defaultHome.installed = { ...defaultHome.installed, stimHome: null };
    const fromScratchShell = serverSetupFindings(
      setup({
        stimHome: '/tmp/scratch-home',
        services: [defaultHome],
        servers: [reading({ health: health({ stim: '1.40.0' }) })],
      }),
    ).find((each) => each.code === 'server-version');
    expect(fromScratchShell?.fix).toContain('`env -u STIM_HOME stim service install --port 7788`');
    const portless = service();
    portless.installed = { ...portless.installed, port: null };
    const [unknownPort] = serverSetupFindings(
      setup({ services: [portless], servers: [reading({ health: health({ stim: '1.40.0' }) })] }),
    );
    expect(unknownPort?.fix).toContain('stim service install --port 7788');
    const shim = service();
    shim.installed = { ...shim.installed, node: null, script: '/Users/me/.stim/engine/bin/stimd' };
    const [engine] = serverSetupFindings(
      setup({ version: '2.1.0', services: [shim], servers: [reading({ health: health({ stim: '2.0.0' }) })] }),
    );
    expect(engine?.fix).toBe('Run `stim engine update` there, or `stim engine use 2.1.0` for exactly this version.');
  });

  it('asks to update the CLI when the server is newer', () => {
    const [finding] = serverSetupFindings(setup({ servers: [reading({ health: health({ stim: '1.42.0' }) })] }));
    expect(finding?.fix).toContain('npm install --global stim@1.42.0');
  });

  it('shows both homes and the reinstall command for a service on another home', () => {
    const [finding] = serverSetupFindings(
      setup({ servers: [reading({ health: health({ stimHome: '/Users/me/.stim-work' }) })] }),
    );
    expect(finding?.code).toBe('server-home');
    expect(finding?.detail).toContain('/Users/me/.stim-work');
    expect(finding?.fix).toContain('STIM_HOME=/Users/me/.stim stim service install --port 7788');
  });

  describe('service state', () => {
    const down = (job: InstalledServerService['job'], script: string | null = service().installed.script) =>
      serverSetupFindings(
        setup({
          services: [service({ job, installed: { ...service().installed, script } })],
          servers: [],
        }),
      );

    it('reports a loaded job that keeps exiting, with the log and the engine rollback when it runs the engine', () => {
      const [finding] = down(
        { state: 'spawn scheduled', pid: null, runs: 14, lastExitCode: '1' },
        '/Users/me/.stim/engine/bin/stimd',
      );
      expect(finding).toMatchObject({ code: 'server-service-crash', level: 'cost' });
      expect(finding?.detail).toContain('14 times');
      expect(finding?.fix).toContain('dev.stim.server.log');
      expect(finding?.fix).toContain('stim engine rollback');
    });

    it('does not call a service that has never exited a crash while its health is slow to answer', () => {
      expect(
        serverSetupFindings(
          setup({
            services: [service({ job: { state: 'running', pid: 100, runs: 1, lastExitCode: '(never exited)' } })],
            servers: [reading({ health: null })],
          }),
        ),
      ).toEqual([]);
    });

    it('names the systemd drop-in that stops a service from moving onto the engine shim', () => {
      const [finding] = serverSetupFindings(
        setup({
          services: [service({ override: '/home/me/.config/systemd/user/x.service.d/o.conf sets ExecStart=' })],
        }),
      );
      expect(finding).toMatchObject({ code: 'server-service-override', level: 'note' });
      expect(finding?.detail).toContain('o.conf');
    });

    it('tells a stale LaunchAgent to install once with its own options', () => {
      const { label, installed } = service();
      const stale = {
        label,
        installed: { ...installed, env: ['TOKEN=secret'], pathPrepend: ['/opt/jdk bin'] },
        reason: 'its plist sets ProcessType Standard',
      };
      const [finding] = serverSetupFindings(setup({ staleServices: [stale] }));
      expect(finding).toMatchObject({ code: 'server-service-stale', level: 'note' });
      expect(finding?.fix).toContain(
        "STIM_HOME=/Users/me/.stim stim service install --port 7788 --path-prepend '/opt/jdk bin' --env TOKEN=<value>",
      );
      expect(finding?.fix).not.toContain('secret');
      expect(serverSetupFindings(setup())).toEqual([]);
    });

    it('keeps the crash finding next to the drop-in note, and says nothing for a unit already on the shim', () => {
      const override = 'x.service.d/o.conf sets ExecStart=';
      const crashed = down(null);
      expect(crashed.map((finding) => finding.code)).toEqual(['server-service-crash']);
      const both = serverSetupFindings(setup({ services: [service({ job: null, override })], servers: [] }));
      expect(both.map((finding) => finding.code)).toEqual(['server-service-override', 'server-service-crash']);
      const shim = service({ override });
      shim.installed = { ...shim.installed, script: '/home/me/.stim/engine/bin/stimd' };
      expect(serverSetupFindings(setup({ services: [shim] }))).toEqual([]);
    });

    it('names a launcher stuck before node starts instead of a crash, with the action for an external volume', () => {
      const stuck = (script: string) =>
        serverSetupFindings(
          setup({
            services: [
              service({
                job: { state: 'running', pid: 100, runs: 13, lastExitCode: '137' },
                installed: {
                  ...service().installed,
                  host: '/Users/me/Applications/Stim Host.app/Contents/MacOS/stim-host',
                  script: '/Users/me/.stim/engine/bin/stimd',
                },
                stuckShim: { pid: 101, script },
              }),
            ],
            servers: [],
          }),
        );
      const [volume] = stuck('/Volumes/SSD/stim/engine/bin/stimd');
      expect(volume).toMatchObject({ code: 'server-service-crash', level: 'cost' });
      expect(volume?.title).toContain('stuck before its server starts');
      expect(volume?.detail).toContain('101');
      expect(volume?.fix).toContain('Give Stim Host Full Disk Access');
      expect(volume?.fix).toContain('launchctl kickstart -k');
      const [internal] = stuck('/Users/me/.stim/engine/bin/stimd');
      expect(internal?.detail).toContain('/Users/me/.stim/engine/bin/stimd has not returned');
      expect(internal?.fix).not.toContain('Full Disk Access');
    });

    it('reports an installed service with no job', () => {
      const [finding] = down(null);
      expect(finding?.title).toContain('installed but not running');
      expect(finding?.fix).toContain('launchctl bootstrap');
    });

    it('notes a running service that restarted but is healthy now, and ignores one with a clean exit', () => {
      const flapping = serverSetupFindings(
        setup({ services: [service({ job: { state: 'running', pid: 100, runs: 5, lastExitCode: '1' } })] }),
      );
      expect(flapping[0]).toMatchObject({ code: 'server-service-crash', level: 'note' });
      expect(
        serverSetupFindings(
          setup({ services: [service({ job: { state: 'running', pid: 100, runs: 5, lastExitCode: '0' } })] }),
        ),
      ).toEqual([]);
    });
  });

  it('lists servers started by hand with their home and port, without stopping them', () => {
    const leftover = serverSetupFindings(
      setup({
        servers: [
          reading({}),
          reading({
            pid: 300,
            port: 7790,
            kind: 'manual',
            label: undefined,
            health: health({ stimHome: '/tmp/scratch' }),
          }),
        ],
      }),
    ).find((each) => each.code === 'server-leftover');
    expect(leftover?.detail).toContain('pid 300');
    expect(leftover?.detail).toContain('Stim home /tmp/scratch');
    expect(leftover?.detail).toContain('port 7790');
  });

  it('lists a server of another Stim home as a leftover even while another home has two servers', () => {
    const findings = serverSetupFindings(
      setup({
        servers: [
          reading({}),
          reading({ pid: 200, port: 7787, kind: 'desktop', label: undefined }),
          reading({
            pid: 300,
            port: 7790,
            kind: 'manual',
            label: undefined,
            health: health({ stimHome: '/tmp/scratch' }),
          }),
        ],
      }),
    );
    expect(findings.map((each) => each.code)).toContain('server-multiple');
    expect(findings.find((each) => each.code === 'server-leftover')?.detail).toContain('pid 300');
  });

  it('notes two builds that report one version', () => {
    const [finding] = serverSetupFindings(
      setup({ build: 'aaaa1111', servers: [reading({ health: health({ stimBuild: 'bbbb2222' }) })] }),
    );
    expect(finding).toMatchObject({ code: 'server-version', level: 'note' });
    expect(finding?.detail).toContain('bbbb2222 and aaaa1111');
    expect(
      serverSetupFindings(
        setup({ build: 'aaaa1111', servers: [reading({ health: health({ stimBuild: 'aaaa1111' }) })] }),
      ),
    ).toEqual([]);
  });

  describe('keep awake', () => {
    const asleep = { setting: false, held: false, reason: 'off' };
    it('flags a Mac that serves approved build clients with keep-awake off', () => {
      const value = setup({
        clients: { build: 2, deviceHost: 1 },
        servers: [reading({ health: health({ keepAwake: asleep }) })],
      });
      expect(codes(value)).toEqual(['server-keep-awake']);
    });

    it('ignores a server of another Stim home, whose clients are not counted here', () => {
      const value = setup({
        clients: { build: 1, deviceHost: 0 },
        servers: [reading({ health: health({ stimHome: '/tmp/scratch', keepAwake: asleep }) })],
      });
      expect(codes(value)).not.toContain('server-keep-awake');
    });

    it.each([
      [
        'no approved clients',
        { clients: { build: 0, deviceHost: 0 }, servers: [reading({ health: health({ keepAwake: asleep }) })] },
      ],
      [
        'an assertion held',
        {
          clients: { build: 1, deviceHost: 0 },
          servers: [reading({ health: health({ keepAwake: { setting: true, held: true } }) })],
        },
      ],
      ['a server that predates the field', { clients: { build: 1, deviceHost: 0 } }],
      [
        'Linux, where keep-awake does not apply',
        {
          platform: 'linux' as const,
          clients: { build: 1, deviceHost: 0 },
          servers: [reading({ health: health({ keepAwake: asleep }) })],
        },
      ],
    ])('is quiet with %s', (_name, over) => {
      expect(codes(setup(over))).toEqual([]);
    });
  });

  describe('screen lock', () => {
    const screenLock = { disableScreenLock: null, askForPassword: true, idleTimeSeconds: 300, displaySleepMinutes: 0 };
    const hosting = (over: object) =>
      setup({ servers: [reading({ health: health({ deviceHost: { screenLock: { ...screenLock, ...over } } }) })] });

    it('lists only the commands for what can lock this hosting Mac, for the user to run', () => {
      const [finding, ...rest] = serverSetupFindings(hosting({}));
      expect(rest).toEqual([]);
      expect(finding).toMatchObject({ code: 'server-screen-lock', level: 'note' });
      expect(finding?.fix).toMatch(/^Tell the user, and do not change these yourself/);
      for (const command of [
        'defaults write com.apple.loginwindow DisableScreenLock -bool true',
        'defaults -currentHost write com.apple.screensaver idleTime -int 0',
        'defaults write com.apple.screensaver askForPassword -int 0',
      ])
        expect(finding?.fix).toContain(`\`${command}\``);
      expect(finding?.fix).not.toContain('pmset');
    });

    it('is quiet once the screen lock is off and the display stays on', () => {
      expect(codes(hosting({ disableScreenLock: true }))).toEqual([]);
    });
  });

  describe('Desktop write authority', () => {
    it('flags a service server on the local socket without desktopApi, with the update command', () => {
      const [finding] = serverSetupFindings(
        setup({
          version: '1.42.0',
          servers: [reading({ health: health({ stim: '1.42.0' }) })],
          local: { port: 7788, version: '1.40.0', desktopApi: 0 },
        }),
      );
      expect(finding).toMatchObject({ code: 'server-desktop-authority', level: 'cost' });
      expect(finding?.fix).toBe('Run `stim engine update` to move it past 1.40.0.');
    });

    it('does not flag Desktop-keyed servers or servers that send desktopApi', () => {
      const local = { port: 7788, version: '1.41.0', desktopApi: 0 };
      expect(codes(setup({ servers: [reading({ kind: 'desktop', label: undefined })], local }))).toEqual([]);
      expect(codes(setup({ local: { ...local, desktopApi: DESKTOP_API } }))).toEqual([]);
    });
  });
});
