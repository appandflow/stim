import { writeWorkspaceState } from '../workspace/workspace-state.ts';
import { createStim } from '../api.ts';
import * as stimdClient from '../daemon/client.ts';
import { readClaimSet, releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import * as claims from '../ownership-claim.ts';
import * as workspaceLocks from '../engine/workspace-process-lock.ts';
import assert from 'node:assert';
import * as chromeLookup from '../web/chrome.ts';
import * as browserCdp from '../web/cdp.ts';
import * as browserProfile from '../web/profile.ts';
import type { CdpEvent } from '../web/cdp.ts';
import { getExecutor, resetExecutor, setExecutor, type Executor } from '../exec.ts';
import { makeExecutor } from './_factories.ts';
import { detachedHelper } from './_detached-helper.ts';
import { settingsGuide } from '../workspace/settings.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCreatedDevices, recordCreatedDevice } from '../devices/created-devices.ts';
import { BROWSER_LOCK, teardownOwnedBrowser } from '../devices/teardown.ts';
import * as teardown from '../devices/teardown.ts';
import { getNamedPort, clearNamedPorts, reserveBrowserPort } from '../named-ports.ts';
import { captureProcessToken, inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import * as processIdentity from '../process-identity.ts';
import { observeBrowser } from '../stimd/logs/web.ts';
import * as webObserver from '../stimd/logs/web.ts';
import * as activity from '../devices/activity.ts';
import { createOwnedStreams } from '../stimd/logs/owned.ts';
import { environmentState, withWebFacts } from '../status.ts';
import webCommand, { runWeb } from '../commands/web.ts';
import { runCli } from '../cli/define-op.ts';
import { launchOwnedBrowser } from '../web/runtime.ts';
import { chromeArgs, findChrome } from '../web/chrome.ts';
import { consoleRecord, exceptionRecord, logEntryRecord, networkFailureRecord } from '../web/events.ts';
import { INPUT_BINDING, INPUT_STARTED, parseInputBatch, webAgentRecords } from '../web/input.ts';
import { createNdjsonWriter, type NdjsonRecord } from '../ndjson.ts';
import * as ndjson from '../ndjson.ts';
import { resolveWebUrl, webLaunchRemedy, webLaunchVerdict, webServePlan } from '../web/launch.ts';
import { NOT_OURS_FOREIGN_CWD } from '../metro.ts';
import {
  clearWebRecord,
  latestPageLoad,
  readWebPage,
  readWebRecord,
  webFacts,
  webFactsAsync,
  webClaimRoot,
  webProfileDir,
  webLogFile,
  writeWebRecord,
  type WebRecord,
} from '../web/state.ts';
import { getProject, upsertProject } from '../workspace/config.ts';
import { workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { workspaceInUse } from '../workspace/in-use.ts';
import { staleBrowserProfiles } from '../commands/gc/ledger.ts';
import { testContext } from './_context.ts';
import { withAmbientContext } from '@stim-cli/core';
import * as webState from '../web/state.ts';
import { waitForPid } from './_pid-file.ts';

let home: string;
let root: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-web-')));
  root = join(home, 'app');
  mkdirSync(root);
  process.env.STIM_HOME = join(home, 'stim');
});

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {}
  }
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

describe('web Metro pin', () => {
  beforeEach(() => {
    setExecutor(makeExecutor());
    upsertProject(root, { settings: { web: { url: 'http://localhost:{port:metro}/' } } });
  });

  afterEach(() => {
    resetExecutor();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test('an invalid pin returns a structured refusal before Chrome lookup or reservation', async () => {
    vi.stubEnv('STIM_METRO_PORT', '80');
    const chrome = vi.spyOn(chromeLookup, 'findChrome').mockReturnValue(null);

    const result = await runWeb({ root, headed: false, note: () => {} });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'STIM_BAD_ARG', remedy: `Run \`${settingsGuide('metro.port')}\` for the shape it takes.` },
    });
    expect(chrome).not.toHaveBeenCalled();
    expect(getProject(root)?.metroPort).toBe(null);
  });

  test('a changed pin refuses with the old live supervisor reservation intact', async () => {
    vi.stubEnv('STIM_METRO_PORT', '25062');
    upsertProject(root, { metroPort: 8082 });
    writeWorkspaceState(root, {
      supervisor: {
        pid: process.pid,
        processToken: captureProcessToken(process.pid),
        port: 8082,
        mode: 'bare-inproc',
        startedAt: 'T',
      },
    });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue('/chrome');
    const launch = vi.fn<Executor['spawn']>();
    setExecutor(makeExecutor({ spawn: launch }));

    const result = await runWeb({ root, headed: false, note: () => {} });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'STIM_BAD_ARG', remedy: expect.stringContaining('stim stop') },
    });
    expect(getProject(root)?.metroPort).toBe(8082);
    expect(launch).not.toHaveBeenCalled();
  });

  test('a page without Metro ignores an invalid pin', async () => {
    vi.stubEnv('STIM_METRO_PORT', '80');
    upsertProject(root, { settings: { web: { url: 'http://localhost:8901/' } } });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue(null);

    const result = await runWeb({ root, headed: false, note: () => {} });

    expect(result).toMatchObject({ ok: false, error: { code: 'STIM_WEB_NO_CHROME' } });
    expect(getProject(root)?.metroPort).toBe(null);
  });

  test('a pin reserved by another workspace returns a structured refusal without launching', async () => {
    vi.stubEnv('STIM_METRO_PORT', '25062');
    upsertProject(join(home, 'other'), { metroPort: 25062 });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue('/chrome');
    const launch = vi.fn<Executor['spawn']>();
    setExecutor(makeExecutor({ spawn: launch }));

    const result = await runWeb({ root, headed: false, note: () => {} });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'STIM_BAD_ARG',
        message: expect.stringContaining('already reserved'),
        remedy: 'Give each workspace its own metro.port, in the workspace layer or the environment.',
      },
    });
    expect(launch).not.toHaveBeenCalled();
    expect(getProject(root)?.metroPort).toBe(null);
    expect(getProject(join(home, 'other'))?.metroPort).toBe(25062);
  });
});

describe('selected web runtime preparation', () => {
  afterEach(() => {
    resetExecutor();
    vi.restoreAllMocks();
  });

  test.each([
    { manifest: { name: 'tools' }, expo: false, code: 'STIM_WEB_NO_URL' },
    { manifest: { dependencies: { expo: '*' } }, expo: true, code: 'STIM_WEB_DEPS_MISSING' },
  ])('keeps the $code refusal before browser launch', async ({ manifest, expo, code }) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    if (expo) writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { name: 'fixture', slug: 'fixture' } }));
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue('/chrome');
    const launch = vi.fn<Executor['spawn']>();
    setExecutor(makeExecutor({ spawn: launch }));

    const result = await runWeb({ root, headed: false, note: () => {} });

    expect(result).toMatchObject({ ok: false, error: { code } });
    expect(launch).not.toHaveBeenCalled();
    expect(getProject(root)?.metroPort).toBe(null);
    expect(readWebRecord(root)).toBeNull();
  });
});

describe('Chrome launch', () => {
  test('uses the Stim profile and the reserved port, and adds certificate and window flags only when asked', () => {
    const args = chromeArgs({
      profile: '/stim/web/profile',
      port: 8901,
      headless: true,
      ignoreCertificateErrors: false,
      viewport: 'desktop',
    });
    expect(args).toEqual(expect.arrayContaining(['--user-data-dir=/stim/web/profile', '--remote-debugging-port=8901']));
    expect(args).toContain('--headless');
    expect(args).not.toContain('--ignore-certificate-errors');
    const headed = chromeArgs({
      profile: '/p',
      port: 1,
      headless: false,
      ignoreCertificateErrors: true,
      viewport: 'phone',
    });
    expect(headed).not.toContain('--headless');
    expect(headed).toContain('--ignore-certificate-errors');
    expect(headed).toContain('--window-size=390,844');
  });

  test('prefers an installed app bundle, then Chrome or Chromium on PATH, else none', () => {
    const onPath = (names: Record<string, string>) => (name: string) => names[name] ?? null;
    const chromium = join('/Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium');
    expect(
      findChrome({
        host: 'darwin',
        exists: (path) => path === chromium,
        findExecutable: onPath({ 'google-chrome': '/usr/bin/google-chrome' }),
      }),
    ).toBe(chromium);
    expect(
      findChrome({ host: 'linux', exists: () => true, findExecutable: onPath({ chromium: '/usr/bin/chromium' }) }),
    ).toBe('/usr/bin/chromium');
    expect(findChrome({ host: 'linux', exists: () => false, findExecutable: () => null })).toBeNull();
  });
});

test('gc names a ledgered browser profile whose directory is gone, never one on a missing volume', () => {
  const gone = '/stim/workspaces/a/web/profile';
  const kept = '/stim/workspaces/b/web/profile';
  const unmounted = '/Volumes/Off/stim/workspaces/c/web/profile';
  const ledger = {
    ios: new Set<string>(),
    android: new Set<string>(),
    web: new Set([gone, kept, unmounted]),
    apksim: new Set<string>(),
    systemImages: new Set<string>(),
  };
  const present = new Set(['/stim/workspaces', kept]);
  expect(staleBrowserProfiles(ledger, (path) => present.has(path))).toEqual([{ kind: 'web', id: gone }]);
});

test.skipIf(process.platform === 'win32')(
  'gc keeps the ledger entry of a workspace linked to a missing volume (symlink creation needs privileges on win32)',
  () => {
    const workspaces = join(home, 'workspaces');
    mkdirSync(workspaces);
    symlinkSync(join(home, 'unmounted', 'ws'), join(workspaces, 'ws'));
    const profile = join(workspaces, 'ws', 'web', 'profile');
    const ledger = {
      ios: new Set<string>(),
      android: new Set<string>(),
      web: new Set([profile]),
      apksim: new Set<string>(),
      systemImages: new Set<string>(),
    };
    expect(staleBrowserProfiles(ledger)).toEqual([]);
  },
);

describe('web.url', () => {
  test('fills named ports and the Metro port, and refuses {port:metro} without a reservation', async () => {
    const namedPort = async (label: string) => ({ web: 8900, api: 8901 })[label as 'web' | 'api'];
    expect(
      await resolveWebUrl('https://localhost:{port:web}/apps/groups/?api={port:api}&m={port:metro}', {
        metroPort: 8081,
        namedPort,
      }),
    ).toBe('https://localhost:8900/apps/groups/?api=8901&m=8081');
    await expect(resolveWebUrl('http://localhost:{port:metro}/', { metroPort: null, namedPort })).rejects.toThrow(
      /Metro port/,
    );
  });
});

describe('browser port', () => {
  test('is a managed allocation users cannot take, stop or release', async () => {
    const free = { isFree: async () => true };
    await expect(getNamedPort(root, 'web-cdp', free)).rejects.toThrow(/managed by stim web/);
    const cdp = await reserveBrowserPort(root, free);
    const web = await getNamedPort(root, 'web', free);
    expect(web).not.toBe(cdp);
    await clearNamedPorts(realpathSync(root), { log: () => {} });
    expect(getProject(realpathSync(root))?.ports).toEqual({ 'web-cdp': cdp });
  });
});

describe('page logs', () => {
  test('console calls keep their level and render object previews', () => {
    expect(
      consoleRecord({
        type: 'warning',
        args: [
          { type: 'string', value: 'count' },
          { type: 'number', value: 2 },
          { type: 'object', preview: { properties: [{ name: 'platform', type: 'string', value: 'web' }] } },
          { type: 'object', subtype: 'array', preview: { properties: [{ name: '0', type: 'number', value: '1' }] } },
        ],
      }),
    ).toEqual({ src: 'client', platform: 'web', level: 'warn', msg: 'count 2 {platform: "web"} [1]' });
  });

  test('an uncaught exception is a client error with 1-based frames', () => {
    const record = exceptionRecord({
      exceptionDetails: {
        text: 'Uncaught',
        exception: { type: 'object', subtype: 'error', description: 'Error: boom\n    at f (app.js:1:2)' },
        stackTrace: {
          callFrames: [{ functionName: 'f', url: 'http://localhost:8081/app.js', lineNumber: 0, columnNumber: 1 }],
        },
      },
    });
    expect(record).toMatchObject({ src: 'client', level: 'error', msg: 'Uncaught Error: boom' });
    expect(record.stack).toEqual([{ file: 'http://localhost:8081/app.js', line: 1, column: 2, fn: 'f' }]);
  });

  test('browser network log entries are dropped because the Network domain reports them', () => {
    expect(
      logEntryRecord({ entry: { source: 'network', level: 'error', text: 'Failed to load resource' } }),
    ).toBeNull();
    expect(logEntryRecord({ entry: { source: 'security', level: 'error', text: 'CSP' } })).toMatchObject({
      src: 'device',
      level: 'error',
    });
  });

  test('a failed document is an error, a 404 subresource a warning, a canceled request debug', () => {
    const base = { url: 'http://x/', method: 'GET' };
    expect(networkFailureRecord({ ...base, document: true, errorText: 'net::ERR_CONNECTION_REFUSED' })).toMatchObject({
      level: 'error',
      event: 'web_document_failed',
    });
    expect(networkFailureRecord({ ...base, document: false, status: 404 })).toMatchObject({ level: 'warn' });
    expect(networkFailureRecord({ ...base, document: true, errorText: 'x', canceled: true })).toMatchObject({
      level: 'debug',
      event: 'web_request_canceled',
    });
  });
});

describe('agent input', () => {
  test('becomes agent records for the page target, dropping malformed actions and counting lost ones', () => {
    const batch = parseInputBatch(
      JSON.stringify({
        actions: [
          { command: 'click', at: 1000, target: 'button "Save"', x: 10, y: 20 },
          { command: 'type', at: 2000, target: 'input#email[type=email]', characters: 12 },
          { command: 'press', at: 3000, target: null, key: 'Enter', count: 2 },
          { command: 'scroll', at: 4000, deltaX: 0, deltaY: -480, x: 5, y: 5 },
          { command: 'click', at: 'soon' },
          { command: 'hover', at: 5000 },
        ],
        dropped: 3,
      }),
    );
    const records = webAgentRecords(batch, 'TARGET', 'playwright', 9000);
    expect(records.map((record) => [record.ts, record.command, record.msg])).toEqual([
      [1000, 'click', 'Clicked button "Save"'],
      [2000, 'type', 'Typed 12 characters into input#email[type=email]'],
      [3000, 'press', 'Pressed Enter x2'],
      [4000, 'scroll', 'Scrolled up 480px'],
      [9000, 'input', '3 more input events were not recorded'],
    ]);
    for (const record of records) {
      expect(record).toMatchObject({
        src: 'agent',
        event: 'agent_action',
        platform: 'web',
        deviceId: 'TARGET',
        driver: 'playwright',
      });
    }
    expect(parseInputBatch('not json')).toEqual({ actions: [], dropped: 0 });
  });
});

describe('latest page load', () => {
  const line = (record: object) => JSON.stringify({ ts: 1, src: 'device', platform: 'web', ...record });
  const navigation = (url: string) => line({ event: 'web_navigation', url, marker: true, msg: `navigating to ${url}` });

  test('a failed document or a crash after the navigation fails the page with the log message', () => {
    const refused = networkFailureRecord({
      url: 'http://a/',
      method: 'GET',
      document: true,
      errorText: 'net::ERR_CONNECTION_REFUSED',
    });
    expect(latestPageLoad([navigation('http://a/'), line(refused)])).toEqual({
      url: 'http://a/',
      state: 'failed',
      error: 'GET http://a/ failed: net::ERR_CONNECTION_REFUSED',
    });
    expect(
      latestPageLoad([
        navigation('http://a/'),
        line({ event: 'web_page_loaded' }),
        line({ event: 'web_page_crashed', msg: 'the page renderer crashed (crashed)' }),
      ]),
    ).toMatchObject({ state: 'failed', error: 'the page renderer crashed (crashed)' });
    expect(latestPageLoad([navigation('http://a/'), line(refused), navigation('http://a/')])).toEqual({
      url: 'http://a/',
      state: 'loading',
    });
  });

  test('finds the navigation behind more console output than a log tail holds', () => {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    const chatter = Array.from({ length: 5000 }, (_, i) => line({ src: 'client', msg: `tick ${i} ${'x'.repeat(80)}` }));
    writeFileSync(
      join(workspaceLogsDir(root), 'web.ndjson'),
      [navigation('http://a/'), line({ event: 'web_page_loaded' }), ...chatter, ''].join('\n'),
    );
    expect(readWebPage(root)).toEqual({ url: 'http://a/', state: 'loaded' });
  });

  test('reports the newest in-app route since the navigation, and none from before it', () => {
    const route = (url: string) => line({ event: 'web_route', url, msg: `route changed to ${url}` });
    const lines = [
      navigation('http://a/'),
      line({ event: 'web_page_loaded' }),
      route('http://a/one'),
      route('http://a/two'),
    ];
    expect(latestPageLoad(lines)).toEqual({ url: 'http://a/', state: 'loaded', route: 'http://a/two' });
    expect(latestPageLoad([...lines, route('http://a/')])).toEqual({ url: 'http://a/', state: 'loaded' });
    expect(latestPageLoad([...lines, navigation('http://a/settings')])).toEqual({
      url: 'http://a/settings',
      state: 'loading',
    });
  });
});

describe('launched', () => {
  const at = (event: string, ts: number, extra = {}) => ({ src: 'device', platform: 'web', event, ts, ...extra });
  const verdict = (
    records: NdjsonRecord[],
    opts: { since?: number; expectBundle?: boolean; elapsedMs?: number } = {},
  ) => webLaunchVerdict({ records, since: 10, expectBundle: false, elapsedMs: 0, ...opts });

  test('a failed document decides unverified at once; otherwise it waits, then reports Metro bundling', () => {
    const refused = [at('web_document_failed', 20, { msg: 'GET http://localhost:8900/ failed' })];
    expect(verdict(refused)).toEqual({
      launched: 'unverified',
      kind: 'document-failed',
      reason: 'GET http://localhost:8900/ failed',
    });
    const started = [at('web_document_response', 20, { status: 200 })];
    expect(verdict(started, { expectBundle: true, elapsedMs: 19_999 })).toBeNull();
    const metroRecords = [{ src: 'metro', msg: 'Web Bundling index.ts 40%', ts: 15 }];
    expect(
      webLaunchVerdict({ records: started, metroRecords, since: 10, expectBundle: true, elapsedMs: 20_000 })?.launched,
    ).toBe('bundling');
  });

  test('the remedy follows what the page reported instead of assuming nothing listens', () => {
    const failed = (msg: string) => verdict([at('web_document_failed', 20, { msg })])!;
    const https = {
      url: 'https://localhost:8900/apps/groups/',
      template: 'https://localhost:{port:web}/apps/groups/',
      usesMetro: false,
      serve: 'Start the web dev server on that port',
    };
    const http = {
      ...https,
      url: 'http://localhost:8900/apps/groups/',
      template: 'http://localhost:{port:web}/apps/groups/',
    };
    expect(webLaunchRemedy(failed('GET x failed: net::ERR_CERT_AUTHORITY_INVALID'), https)).toContain(
      '`stim settings set web.ignoreCertificateErrors true --scope workspace`',
    );
    expect(webLaunchRemedy(failed('GET x failed: net::ERR_SSL_PROTOCOL_ERROR'), https)).toContain(
      "`stim settings set web.url 'http://localhost:{port:web}/apps/groups/' --scope workspace`",
    );
    expect(webLaunchRemedy(failed('GET x failed: net::ERR_EMPTY_RESPONSE'), http)).toContain(
      "`stim settings set web.url 'https://localhost:{port:web}/apps/groups/' --scope workspace`",
    );
    expect(webLaunchRemedy(failed('GET x failed: HTTP 404'), https)).toContain('base path');
    expect(webLaunchRemedy(failed('GET x failed: HTTP 500'), https)).toContain('failed to serve');
    expect(webLaunchRemedy(failed('GET x failed: net::ERR_CONNECTION_REFUSED'), https)).toMatch(/^Nothing served/);
    const loading = verdict([at('web_document_response', 20, { status: 200 })], { elapsedMs: 60_000 })!;
    expect(webLaunchRemedy(loading, https)).toContain('cold dev server');
  });

  test('on Metro, an unserved page points at stim start; an HTTP error or a missing bundle at the Metro build', () => {
    const metro = {
      url: 'http://localhost:8081/',
      template: null,
      usesMetro: true,
      serve: "Start this workspace's Metro with `stim start`",
    };
    const refused = verdict([at('web_document_failed', 20, { msg: 'GET x failed: net::ERR_CONNECTION_REFUSED' })])!;
    expect(webLaunchRemedy(refused, metro)).toContain('`stim start`, then run `stim web` again');
    const silent = verdict([], { elapsedMs: 20_000 })!;
    expect(webLaunchRemedy(silent, metro)).toContain('`stim start`');
    expect(webLaunchRemedy(silent, { ...metro, serve: null })).toContain('Metro may have failed');
    const failed = verdict([at('web_document_failed', 20, { msg: 'GET x failed: HTTP 500' })])!;
    expect(webLaunchRemedy(failed, metro)).toContain('Metro may have failed');
    const answered = verdict([at('web_document_response', 20, { status: 200 })], {
      expectBundle: true,
      elapsedMs: 20_000,
    })!;
    expect(webLaunchRemedy(answered, metro)).toContain('Metro may have failed');
  });
});

describe('what serves the page', () => {
  const plan = (opts: Partial<Parameters<typeof webServePlan>[0]>) =>
    webServePlan({ usesMetro: true, metro: { missing: true }, supervisorHeld: false, missingWebPackages: [], ...opts });

  test('an empty Metro port needs stim start, after the missing web packages', () => {
    expect(plan({})).toEqual({ serve: "Start this workspace's Metro with `stim start`", foreign: null });
    expect(plan({ missingWebPackages: ['react-dom'] }).serve).toMatch(/^Run `npx expo install .*` and `stim start`$/);
    expect(plan({ usesMetro: false }).serve).toContain('stim ports get web');
  });

  test('a running Metro or a starting supervisor serves the page', () => {
    const running = { metro: { pid: 7, leader: 7, cwd: '/app' } };
    expect(plan({ metro: running, missingWebPackages: ['react-dom'] })).toEqual({ serve: null, foreign: null });
    const unresponsive = { notOurs: "pid 7 on port 8084 does not answer Metro's /status", kind: 'unresponsive' };
    expect(plan({ metro: unresponsive, supervisorHeld: true })).toEqual({ serve: null, foreign: null });
  });

  test('another process on the port is foreign, and the remedy frees the port the way stim start will', () => {
    const unresponsive = { notOurs: "pid 7 on port 8084 does not answer Metro's /status", kind: 'unresponsive' };
    expect(plan({ metro: unresponsive }).foreign?.remedy).toMatch(/^Run `stim start`, which reserves a free/);
    const stranger = { notOurs: 'pid 7 on port 8084 runs from /other, outside /app', kind: NOT_OURS_FOREIGN_CWD };
    expect(plan({ metro: stranger, supervisorHeld: true }).foreign?.remedy).toMatch(
      /^Run `stim stop` and follow its output, then `stim start`/,
    );
  });
});

function nodeProcess(script: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
  children.push(child);
  return child;
}

async function ownedBrowser(): Promise<WebRecord> {
  const supervisor = nodeProcess("process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);");
  const chrome = nodeProcess('setInterval(() => {}, 1000);');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const profile = webProfileDir(realpathSync(root));
  mkdirSync(profile, { recursive: true });
  symlinkSync(`${hostname()}-${chrome.pid}`, join(profile, 'SingletonLock'));
  writeFileSync(join(profile, 'SingletonCookie'), '');
  const record: WebRecord = {
    pid: supervisor.pid!,
    processToken: captureProcessToken(supervisor.pid!)!,
    chromeProcess: { pid: chrome.pid!, processToken: captureProcessToken(chrome.pid!)! },
    chrome: '/Applications/Chrome',
    headless: true,
    viewport: 'desktop',
    ignoreCertificateErrors: false,
    cdpPort: 8950,
    profile,
    url: 'http://localhost:8900/',
    startedAt: new Date().toISOString(),
  };
  upsertProject(realpathSync(root), { ports: { 'web-cdp': 8950 } });
  writeWebRecord(realpathSync(root), record);
  return record;
}

describe.skipIf(process.platform === 'win32')('selected configured-URL runtime', () => {
  beforeEach(() => {
    vi.spyOn(stimdClient, 'observeOwnedWeb').mockResolvedValue(null);
  });

  afterEach(() => {
    resetExecutor();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function fakeChrome(seen: { env?: NodeJS.ProcessEnv; detached?: boolean }) {
    return makeExecutor({
      spawn: (_file, _args, options) => {
        seen.env = options?.env;
        seen.detached = options?.detached;
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options ?? {});
        children.push(child);
        return child;
      },
    });
  }

  test('launches Chrome with the caller environment and its own claim, then navigates once stimd observes it', async () => {
    upsertProject(root, { settings: { web: { url: 'http://localhost:8901/launched' } } });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue('/fixture/chrome');
    vi.stubEnv('STIM_TEST_CALLER', 'caller');
    const seen: { env?: NodeJS.ProcessEnv; detached?: boolean } = {};
    setExecutor(fakeChrome(seen));
    vi.spyOn(stimdClient, 'observeOwnedWeb').mockImplementation(async (workspace) => {
      const record = readWebRecord(workspace);
      assert(record);
      writeWebRecord(workspace, { ...record, targetId: 'owned-page', version: 'Chrome/1' });
      return null;
    });
    const navigations: unknown[] = [];
    let emit = (_event: CdpEvent) => {};
    let observerClosed = () => {};
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method, params) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Runtime.enable')
          emit({
            method: 'Runtime.consoleAPICalled',
            sessionId: 'owned-session',
            params: { type: 'log', timestamp: 1, args: [{ type: 'string', value: 'launch output' }] },
          });
        if (method === 'Target.getTargetInfo') return { targetInfo: { url: 'about:blank' } };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        if (method === 'Page.navigate') navigations.push(params?.url);
        return {};
      },
      onEvent: (listener) => {
        emit = listener;
      },
      onClose: (listener) => {
        observerClosed = listener;
      },
      close: () => {
        observerClosed();
      },
    });
    const result = await withAmbientContext(testContext({ runId: 'web-initiator' }), () =>
      launchOwnedBrowser(
        {
          url: 'http://localhost:8901/launched',
          config: { chrome: '/fixture/chrome', headless: true, viewport: 'desktop', ignoreCertificateErrors: false },
        },
        { root, note: () => {} },
      ),
    );
    assert(result.ok);
    const chrome = result.record.chromeProcess;
    assert(chrome);
    expect(readWebRecord(root)?.runId).toBe('web-initiator');
    const observer = observeBrowser(root, result.record, chrome);
    await observer.attached;
    await observer.close();
    const output = readFileSync(webLogFile(root), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(output).toContainEqual(expect.objectContaining({ msg: 'launch output', runId: 'web-initiator' }));
    const reused = await withAmbientContext(testContext({ runId: 'web-retry' }), () =>
      launchOwnedBrowser(
        {
          url: 'http://localhost:8901/reused',
          config: { chrome: '/fixture/chrome', headless: true, viewport: 'desktop', ignoreCertificateErrors: false },
        },
        { root, note: () => {} },
      ),
    );
    assert(reused.ok);
    expect(reused).toMatchObject({ reused: true, record: { runId: 'web-initiator' } });
    expect(result.record).toMatchObject({ pid: chrome.pid, processToken: chrome.processToken, targetId: 'owned-page' });
    expect(inspectProcessIdentity(chrome)).toBe('same');
    expect(seen).toMatchObject({ detached: true, env: expect.objectContaining({ STIM_TEST_CALLER: 'caller' }) });
    expect(readClaimSet(webClaimRoot(root)).live.map((holder) => holder.owner.pid)).toEqual([chrome.pid]);
    expect(navigations).toEqual(['http://localhost:8901/launched', 'http://localhost:8901/reused']);
    expect((await teardownOwnedBrowser(root)).status).toBe('torn-down');
    expect(inspectProcessIdentity(chrome)).not.toBe('same');
    expect(readClaimSet(webClaimRoot(root)).live).toEqual([]);
  });

  test('drains buffered browser events and pending attribution before acknowledging close', async () => {
    const record = { ...(await ownedBrowser()), targetId: 'owned-page' };
    writeWebRecord(root, record);
    const chrome = record.chromeProcess;
    assert(chrome);
    let release!: (drivers: { tool: string; pid: number; since: null }[]) => void;
    vi.spyOn(activity, 'probeWebDrivers').mockReturnValue(new Promise((resolve) => (release = resolve)));
    let emit = (_event: CdpEvent) => {};
    const listeners: (() => void)[] = [];
    let finishTransport = () => {};
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        return {};
      },
      onEvent: (listener) => {
        emit = listener;
      },
      onClose: (listener) => {
        listeners.push(listener);
      },
      close: () => {
        finishTransport = () => listeners.forEach((listener) => listener());
      },
    });
    const stream = observeBrowser(root, record, chrome);
    await stream.attached;
    const event = (method: string, params: Record<string, unknown>) =>
      emit({ method, params, sessionId: 'owned-session' });
    event('Page.navigatedWithinDocument', { frameId: 'owned-page', url: '/first' });
    event('Page.navigatedWithinDocument', { frameId: 'owned-page', url: '/last' });
    event('Runtime.bindingCalled', { name: INPUT_BINDING, payload: INPUT_STARTED });
    event('Runtime.bindingCalled', {
      name: INPUT_BINDING,
      payload: JSON.stringify({ actions: [{ command: 'click', at: 1000, target: 'button', x: 10, y: 20 }] }),
    });
    let settled = false;
    const closing = stream.close().then((result) => {
      settled = true;
      return result;
    });
    event('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'buffered' }] });
    finishTransport();
    await Promise.resolve();
    expect(settled).toBe(false);
    release([{ tool: 'playwright', pid: 123, since: null }]);
    expect(await closing).toBeNull();
    const output = readFileSync(webLogFile(root), 'utf8');
    expect(output).toContain('buffered');
    expect(output).toContain('/last');
    expect(output).toContain('Clicked button');
    expect(inspectProcessIdentity(chrome)).toBe('same');
  });

  test('a timed-out web drain retains the stream until transport close can be verified', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    const record = { ...initial, ...chrome, targetId: 'owned-page' };
    writeWebRecord(root, record);
    let closed = () => {};
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        return {};
      },
      onEvent: () => {},
      onClose: (listener) => {
        closed = listener;
      },
      close: () => {},
    });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toBeNull();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const drain = streams.drain(root);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await drain).toContain('timed out');
      expect(streams.running()).toBe(true);
      closed();
      expect(await streams.drain(root)).toBeNull();
      expect(inspectProcessIdentity(chrome)).toBe('same');
    } finally {
      closed();
      await streams.close();
      vi.useRealTimers();
    }
  });

  test('a failed browser write keeps drain refused on retry', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    writeWebRecord(root, { ...initial, ...chrome, targetId: 'owned-page' });
    const createWriter = ndjson.createNdjsonWriter;
    let fail = false;
    vi.spyOn(ndjson, 'createNdjsonWriter').mockImplementation((...args) => {
      const writer = createWriter(...args);
      const write = writer.write.bind(writer);
      return {
        ...writer,
        get dropped() {
          return writer.dropped;
        },
        write(record) {
          return write(fail && record && typeof record === 'object' ? { ...record, impossible: BigInt(1) } : record);
        },
        close: writer.close.bind(writer),
      };
    });
    let closed = () => {};
    let emit = (_event: CdpEvent) => {};
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        return {};
      },
      onEvent: (listener) => {
        emit = listener;
      },
      onClose: (listener) => {
        closed = listener;
      },
      close: () => {
        closed();
      },
    });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toBeNull();
      fail = true;
      emit({
        method: 'Runtime.consoleAPICalled',
        sessionId: 'owned-session',
        params: {
          type: 'log',
          args: [{ type: 'string', value: 'dropped' }],
        },
      });
      expect(await streams.drain(root)).toContain('could not be recorded');
      expect(await streams.drain(root)).toContain('could not be recorded');
      expect(streams.running()).toBe(true);
    } finally {
      await streams.close();
    }
  });

  test('owned stream shutdown waits for the browser transport to close', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    writeWebRecord(root, { ...initial, ...chrome, targetId: 'owned-page' });
    let closed = () => {};
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        return {};
      },
      onEvent: () => {},
      onClose: (listener) => {
        closed = listener;
      },
      close: () => {},
    });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toBeNull();
      let settled = false;
      const shutdown = streams.close().then((result) => {
        settled = true;
        return result;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      closed();
      expect(await shutdown).toBeNull();
      expect(inspectProcessIdentity(chrome)).toBe('same');
    } finally {
      closed();
      await streams.close();
    }
  });

  test('a replacement waiting on the old browser cannot race an active drain', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    writeWebRecord(root, { ...initial, ...chrome, targetId: 'owned-page' });
    vi.spyOn(processIdentity, 'inspectProcessIdentity').mockReturnValue('same');
    let release!: (result: null) => void;
    const closing = new Promise<null>((resolve) => {
      release = resolve;
    });
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    let closeCalls = 0;
    const observer = vi.spyOn(webObserver, 'observeBrowser').mockReturnValue({
      attached: Promise.resolve(),
      ended,
      live: () => true,
      failure: () => null,
      close: () => (++closeCalls === 1 ? closing : Promise.resolve(null)),
    });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.sync(root)).toBeNull();
      writeWebRecord(root, { ...initial, ...chrome, chromeProcess: { ...chrome, processToken: 'new-token' } });
      const replacement = streams.sync(root);
      expect(await streams.drain(root)).toContain('record changed');
      clearWebRecord(root, chrome);
      const drain = streams.drain(root);
      end();
      expect(await drain).toBeNull();
      release(null);
      expect(await replacement).toBeNull();
      expect(observer).toHaveBeenCalledOnce();
    } finally {
      release(null);
      end();
      await streams.close();
    }
  });

  test('drain refuses an unobserved direct browser without suppressing later observation', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    writeWebRecord(root, { ...initial, ...chrome, targetId: 'owned-page' });
    upsertProject(root, {});
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const observer = vi.spyOn(webObserver, 'observeBrowser').mockReturnValue({
      attached: Promise.resolve(),
      ended,
      live: () => true,
      failure: () => null,
      close: async () => {
        end();
        return null;
      },
    });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.drain(root)).toContain('observer is unavailable');
      expect(await streams.sync()).toBeNull();
      expect(observer).toHaveBeenCalledOnce();
      expect(await streams.drain(root)).toBeNull();
    } finally {
      end();
      await streams.close();
    }
  });

  test('targeted observation waits for the replacement installed by concurrent sync', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    writeWebRecord(root, { ...initial, ...chrome, targetId: 'owned-page' });
    vi.spyOn(processIdentity, 'inspectProcessIdentity').mockReturnValue('same');
    let releaseOld!: (result: null) => void;
    const oldClose = new Promise<null>((resolve) => {
      releaseOld = resolve;
    });
    let endOld!: () => void;
    const oldEnded = new Promise<void>((resolve) => {
      endOld = resolve;
    });
    let attach!: () => void;
    const attached = new Promise<void>((resolve) => {
      attach = resolve;
    });
    let ready = false;
    let endNew!: () => void;
    const newEnded = new Promise<void>((resolve) => {
      endNew = resolve;
    });
    vi.spyOn(webObserver, 'observeBrowser')
      .mockReturnValueOnce({
        attached: Promise.resolve(),
        ended: oldEnded,
        live: () => true,
        failure: () => null,
        close: () => oldClose,
      })
      .mockReturnValueOnce({
        attached,
        ended: newEnded,
        live: () => ready,
        failure: () => null,
        close: async () => {
          endNew();
          return null;
        },
      });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.sync(root)).toBeNull();
      writeWebRecord(root, { ...initial, ...chrome, chromeProcess: { ...chrome, processToken: 'new-token' } });
      const background = streams.sync(root);
      const targeted = streams.observeWeb(root, chrome.pid, 'new-token');
      let targetedDone = false;
      void targeted.then(() => {
        targetedDone = true;
        return undefined;
      });
      releaseOld(null);
      endOld();
      await Promise.resolve();
      await Promise.resolve();
      expect(targetedDone).toBe(false);
      ready = true;
      attach();
      expect(await background).toBeNull();
      expect(await targeted).toBeNull();
    } finally {
      releaseOld(null);
      endOld();
      attach();
      endNew();
      await streams.close();
    }
  });

  test('does not navigate a reused page when its targeted observer cannot be verified', async () => {
    const record = { ...(await ownedBrowser()), targetId: 'owned-page' };
    writeWebRecord(root, record);
    const chrome = record.chromeProcess;
    assert(chrome);
    const observe = vi.spyOn(stimdClient, 'observeOwnedWeb').mockResolvedValue('browser identity unavailable');
    const connect = vi.spyOn(browserCdp, 'connectOwnedBrowser');
    vi.spyOn(teardown, 'teardownBrowserHeld').mockResolvedValue({ status: 'failed', reason: 'owner unverified' });
    const result = await launchOwnedBrowser(
      {
        url: 'http://localhost:8901/reused',
        config: {
          chrome: record.chrome,
          headless: record.headless,
          viewport: record.viewport,
          ignoreCertificateErrors: record.ignoreCertificateErrors,
        },
      },
      { root, note: () => {} },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'STIM_WEB_BROWSER_HELD' } });
    expect(observe).toHaveBeenCalledWith(root, chrome.pid, chrome.processToken, expect.any(Object));
    expect(connect).not.toHaveBeenCalled();
    expect(readWebRecord(root)?.chromeProcess).toEqual(chrome);
  });

  test.each(['setup', 'startup'])('a %s log write failure refuses browser reuse before navigation', async (phase) => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    const record = { ...initial, ...chrome, targetId: 'owned-page' };
    writeWebRecord(root, record);
    const createWriter = ndjson.createNdjsonWriter;
    vi.spyOn(ndjson, 'createNdjsonWriter').mockImplementation((...args) => {
      const writer = createWriter(...args);
      return {
        ...writer,
        get dropped() {
          return writer.dropped;
        },
        get lastError() {
          return writer.lastError;
        },
        write(value) {
          const event = value && typeof value === 'object' && 'event' in value ? value.event : undefined;
          const fail = phase === 'setup' ? event === 'web_input_unobserved' : event === 'web_browser_observed';
          return writer.write(fail && value && typeof value === 'object' ? { ...value, invalid: BigInt(1) } : value);
        },
        close: writer.close.bind(writer),
      };
    });
    const streams = createOwnedStreams(() => {});
    let closed = () => {};
    const navigations: string[] = [];
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        if (method === 'Page.getFrameTree' && phase === 'startup')
          return { frameTree: { frame: { id: 'owned-page' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        if (method === 'Page.navigate') navigations.push(method);
        return {};
      },
      onEvent: () => {},
      onClose: (listener) => {
        closed = listener;
      },
      close: () => {
        closed();
      },
    });
    vi.spyOn(stimdClient, 'observeOwnedWeb').mockImplementation((workspace, pid, token) =>
      streams.observeWeb(workspace, pid, token),
    );
    vi.spyOn(teardown, 'teardownBrowserHeld').mockResolvedValue({ status: 'failed', reason: 'fixture retained' });
    try {
      const result = await launchOwnedBrowser(
        {
          url: record.url,
          config: {
            chrome: record.chrome,
            headless: record.headless,
            viewport: record.viewport,
            ignoreCertificateErrors: record.ignoreCertificateErrors,
          },
        },
        { root, note: () => {} },
      );
      expect(result.ok).toBe(false);
      expect(navigations).toEqual([]);
      expect(await streams.drain(root)).toContain('could not be recorded');
    } finally {
      await streams.close();
    }
  });

  test('a fresh launch does not navigate after its observer disconnects before acknowledgement', async () => {
    setExecutor(fakeChrome({}));
    const streams = createOwnedStreams(() => {});
    const navigations: string[] = [];
    let closeConnection = () => {};
    let chrome: WebRecord['chromeProcess'];
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        if (method === 'Browser.getWindowForTarget') return { windowId: 1, bounds: { width: 1280, height: 720 } };
        if (method === 'Runtime.evaluate') return { result: { value: [1280, 720] } };
        if (method === 'Page.navigate') navigations.push(method);
        return {};
      },
      onEvent: () => {},
      onClose: (listener) => {
        closeConnection = listener;
      },
      close: () => {
        closeConnection();
      },
    });
    vi.spyOn(stimdClient, 'observeOwnedWeb').mockImplementation(async (workspace, pid, token) => {
      chrome = { pid, processToken: token };
      const first = await streams.observeWeb(workspace, pid, token);
      assert.equal(first, null);
      closeConnection();
      return streams.observeWeb(workspace, pid, token);
    });
    try {
      const result = await launchOwnedBrowser(
        {
          url: 'http://localhost:8901/',
          config: {
            chrome: '/fixture/chrome',
            headless: true,
            viewport: 'desktop',
            ignoreCertificateErrors: false,
          },
        },
        { root, note: () => {} },
      );
      expect(result).toMatchObject({ ok: false, error: { code: 'STIM_WEB_LAUNCH_FAILED' } });
      expect(navigations).toEqual([]);
      assert(chrome);
      expect(inspectProcessIdentity(chrome)).not.toBe('same');
    } finally {
      await streams.close();
      if (chrome && inspectProcessIdentity(chrome) === 'same') {
        process.kill(-chrome.pid, 'SIGKILL');
        assert(await waitForProcessExit(chrome, 5000));
      }
    }
  });

  test('targeted web observation requires the matching live Chrome and attached stream', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    const record = { ...initial, pid: chrome.pid, processToken: chrome.processToken, targetId: 'owned-page' };
    writeWebRecord(root, record);
    const streams = createOwnedStreams(() => {});
    const identity = vi.spyOn(processIdentity, 'inspectProcessIdentity').mockReturnValue('unknown');
    let closeConnection = () => {};
    try {
      expect(await streams.observeWeb(root, chrome.pid, 'wrong')).toContain('record changed');
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toContain('identity');
      identity.mockRestore();
      vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
        async send(method) {
          if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
          if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
          if (method === 'Target.getTargetInfo') return { targetInfo: { url: record.url } };
          return {};
        },
        onEvent: () => {},
        onClose: (listener) => {
          closeConnection = listener;
        },
        close: () => {
          closeConnection();
        },
      });
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toBeNull();
      closeConnection();
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toContain('observer changed');
    } finally {
      identity.mockRestore();
      await streams.close();
    }
  });

  test('targeted web observation refuses a connection closed during setup', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    const record = { ...initial, pid: chrome.pid, processToken: chrome.processToken, targetId: 'owned-page' };
    writeWebRecord(root, record);
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
        if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        if (method === 'Target.getTargetInfo') return { targetInfo: { url: record.url } };
        return {};
      },
      onEvent: () => {},
      onClose: (listener) => listener(),
      close: () => {},
    });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toContain('disconnected during setup');
    } finally {
      streams.close();
    }
  });

  test('targeted web observation refuses a detached stream that cannot reattach', async () => {
    const initial = await ownedBrowser();
    const chrome = initial.chromeProcess;
    assert(chrome);
    writeWebRecord(root, { ...initial, pid: chrome.pid, processToken: chrome.processToken, targetId: 'owned-page' });
    let end!: () => void;
    const ended = new Promise<void>((done) => {
      end = done;
    });
    vi.spyOn(webObserver, 'observeBrowser')
      .mockReturnValueOnce({
        attached: Promise.resolve(),
        ended,
        live: () => true,
        close: async () => null,
        failure: () => null,
      })
      .mockImplementationOnce(() => ({
        attached: Promise.reject(new Error('reattach failed')),
        ended: Promise.resolve(),
        live: () => false,
        close: async () => null,
        failure: () => null,
      }));
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toBeNull();
      end();
      await Promise.resolve();
      expect(await streams.observeWeb(root, chrome.pid, chrome.processToken)).toContain('reattach failed');
    } finally {
      end();
      streams.close();
    }
  });

  test.each(['lock', 'connect', 'verify'])(
    'a web API cancellation during %s does not restart the browser',
    async (stage) => {
      const owned = { ...(await ownedBrowser()), targetId: 'owned-page' };
      writeWebRecord(root, owned);
      upsertProject(root, { settings: { web: { url: 'http://localhost:8901/cancelled' } } });
      vi.spyOn(chromeLookup, 'findChrome').mockReturnValue(owned.chrome);
      const spawnBrowser = vi.fn<Executor['spawn']>();
      setExecutor(makeExecutor({ spawn: spawnBrowser }));
      const controller = new AbortController();
      const navigations: string[] = [];
      vi.spyOn(browserCdp, 'connectOwnedBrowser').mockImplementation(async () => {
        if (stage === 'connect') controller.abort();
        return {
          async send(method) {
            if (method === 'Target.getTargetInfo') return { targetInfo: { url: owned.url } };
            if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
            if (method === 'Page.navigate') {
              navigations.push(method);
              if (stage === 'verify') controller.abort();
              else {
                const writer = createNdjsonWriter(webLogFile(root));
                writer.write({ event: 'web_document_response', status: 200 });
                writer.write({ event: 'web_page_loaded' });
                writer.close();
              }
            }
            return {};
          },
          onEvent: () => {},
          onClose: () => {},
          close: () => {},
        };
      });
      let release = () => {};
      let entered = () => {};
      const held = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lock =
        stage === 'lock'
          ? workspaceLocks.withWorkspaceProcessLock(
              workspaceDir(root),
              BROWSER_LOCK,
              async () => {
                entered();
                await gate;
              },
              { external: true },
            )
          : Promise.resolve();
      if (stage === 'lock') await held;
      let waiting = () => {};
      const contended = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      const originalLock = workspaceLocks.withWorkspaceProcessLock;
      if (stage === 'lock')
        vi.spyOn(workspaceLocks, 'withWorkspaceProcessLock').mockImplementation((directory, name, run, options) =>
          originalLock(directory, name, run, { ...options, onHeld: waiting }),
        );
      const result = createStim({ projectRoot: root })
        .run({ platform: 'web', signal: controller.signal })
        .then(
          (facts) => facts,
          (error: unknown) => error,
        );
      if (stage === 'lock') {
        await contended;
        controller.abort();
        release();
      }
      try {
        expect(await result).toMatchObject({ code: 'STIM_CANCELLED' });
        expect(navigations).toEqual(stage === 'verify' ? ['Page.navigate'] : []);
        expect(spawnBrowser).not.toHaveBeenCalled();
        expect(readWebRecord(root)).toMatchObject({
          pid: owned.pid,
          url: stage === 'verify' ? 'http://localhost:8901/cancelled' : owned.url,
        });
      } finally {
        release();
        await lock;
      }
    },
  );

  test('a failed launch declaration stops Chrome or retains its lock', async () => {
    upsertProject(root, { settings: { web: { url: 'http://localhost:8901/' } } });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue('/fixture/chrome');
    setExecutor(fakeChrome({}));
    vi.spyOn(claims, 'setClaimChild').mockImplementation(() => {
      throw new Error('disk full');
    });
    const failure = await launchOwnedBrowser(
      {
        url: 'http://localhost:8901/',
        config: { chrome: '/fixture/chrome', headless: true, viewport: 'desktop', ignoreCertificateErrors: false },
      },
      { root, note: () => {} },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(workspaceLocks.WorkspaceProcessCleanupError);
    assert(failure instanceof workspaceLocks.WorkspaceProcessCleanupError);
    expect(failure.cause).toMatchObject({ message: 'disk full' });
    const held = readClaimSet(join(workspaceDir(root), 'web.lock'));
    expect(held.live).toMatchObject([{ childDeclared: true, childPending: true }]);
    const child = children.at(-1);
    assert(child);
    expect(readWebRecord(root)).toBeNull();
  });

  test('a failed browser record retains the declaration while a detached helper survives', async () => {
    const helperFile = join(home, 'helper.pid');
    const gate = await detachedHelper(helperFile);
    let leader: ChildProcess | undefined;
    let helper: { pid: number; processToken: string } | undefined;
    let leaderOwner: { pid: number; processToken: string } | undefined;
    let failure: unknown;
    try {
      leader = spawn(
        process.execPath,
        [
          '-e',
          `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e',${JSON.stringify(gate.script)}],{detached:true,stdio:'ignore'}); child.unref(); setInterval(() => {}, 1000);`,
        ],
        { detached: true, stdio: 'ignore' },
      );
      const pid = await waitForPid(helperFile);
      const processToken = captureProcessToken(pid);
      assert(processToken);
      helper = { pid, processToken };
      assert(leader.pid);
      const leaderToken = captureProcessToken(leader.pid);
      assert(leaderToken);
      leaderOwner = { pid: leader.pid, processToken: leaderToken };
      const executor = getExecutor();
      const launched = leader;
      setExecutor({ ...executor, spawn: () => launched });
      vi.spyOn(webState, 'writeWebRecord').mockImplementation(() => {
        throw new Error('record write failed');
      });
      failure = await launchOwnedBrowser(
        {
          url: 'http://localhost:8901/',
          config: { chrome: '/fixture/chrome', headless: true, viewport: 'desktop', ignoreCertificateErrors: false },
        },
        { root, note: () => {} },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(workspaceLocks.WorkspaceProcessCleanupError);
      assert(failure instanceof workspaceLocks.WorkspaceProcessCleanupError);
      expect(failure.cause).toMatchObject({ message: 'record write failed' });
      expect(readClaimSet(join(workspaceDir(root), 'web.lock')).live).toMatchObject([
        { childDeclared: true, childPending: true },
      ]);
      expect(tryAcquireClaim({ root: join(workspaceDir(root), 'web.lock'), mode: 'exclusive' }).held).toBeDefined();
      expect(inspectProcessIdentity(helper)).toBe('same');
      expect(readWebRecord(root)).toBeNull();
    } finally {
      await gate.close();
      if (leaderOwner && inspectProcessIdentity(leaderOwner) === 'same') process.kill(-leaderOwner.pid, 'SIGKILL');
      else if (!leaderOwner && leader && leader.exitCode === null && leader.signalCode === null) {
        leader.kill('SIGKILL');
        await once(leader, 'exit');
      }
      if (leaderOwner) assert(await waitForProcessExit(leaderOwner, 5000));
      if (helper) assert(await waitForProcessExit(helper, 5000));
      if (failure instanceof workspaceLocks.WorkspaceProcessCleanupError)
        for (const claim of failure.claims) releaseClaim(claim);
    }
  });

  test.each([false, true])(
    'observer startup rejection cleans up or retains the browser (refuse=%s)',
    async (refuse) => {
      setExecutor(fakeChrome({}));
      let chrome: WebRecord['chromeProcess'];
      const startupError = new Error('observer startup failed');
      vi.spyOn(stimdClient, 'observeOwnedWeb').mockImplementation(async (workspace) => {
        chrome = readWebRecord(workspace)?.chromeProcess;
        throw startupError;
      });
      const original = teardown.teardownBrowserHeld;
      if (refuse)
        vi.spyOn(teardown, 'teardownBrowserHeld')
          .mockImplementationOnce(original)
          .mockResolvedValue({ status: 'failed', reason: 'fixture cleanup failure' });
      const failure = await launchOwnedBrowser(
        {
          url: 'http://localhost:8901/',
          config: { chrome: '/fixture/chrome', headless: true, viewport: 'desktop', ignoreCertificateErrors: false },
        },
        { root, note: () => {} },
      ).catch((error: unknown) => error);
      assert(chrome);
      if (refuse) {
        assert(failure instanceof workspaceLocks.WorkspaceProcessCleanupError);
        assert.equal(failure.cause, startupError);
        assert.deepEqual(readWebRecord(root)?.chromeProcess, chrome);
        const attempt = tryAcquireClaim({ root: join(workspaceDir(root), 'web.lock'), mode: 'exclusive' });
        if (attempt.pending) releaseClaim(attempt.pending);
        if (attempt.acquired) releaseClaim(attempt.acquired);
        assert.equal(attempt.acquired, undefined);
      } else {
        assert.equal(failure, startupError);
        assert(['gone', 'different'].includes(inspectProcessIdentity(chrome)));
        assert.equal(readWebRecord(root), null);
      }
    },
  );

  test('a launch cancelled while stimd attaches drains the Chrome it started', async () => {
    upsertProject(root, { settings: { web: { url: 'http://localhost:8901/cancelled' } } });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue('/fixture/chrome');
    const controller = new AbortController();
    const seen: { env?: NodeJS.ProcessEnv } = {};
    setExecutor(fakeChrome(seen));
    let chrome: WebRecord['chromeProcess'];
    vi.spyOn(stimdClient, 'observeOwnedWeb').mockImplementation(async (workspace) => {
      chrome = readWebRecord(workspace)?.chromeProcess;
      controller.abort();
      return null;
    });
    await expect(
      createStim({ projectRoot: root }).run({ platform: 'web', signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'STIM_CANCELLED' });
    expect(chrome && ['gone', 'different'].includes(inspectProcessIdentity(chrome))).toBe(true);
    expect(readWebRecord(root)).toBeNull();
  });

  test('a launch cancelled during its first navigation drains the Chrome it started', async () => {
    upsertProject(root, { settings: { web: { url: 'http://localhost:8901/cancelled' } } });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue('/fixture/chrome');
    const controller = new AbortController();
    const ready = join(home, 'chrome-ready');
    setExecutor(
      makeExecutor({
        spawn: (_file, _args, options) => {
          const child = spawn(
            process.execPath,
            ['-e', `require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000)`],
            options ?? {},
          );
          children.push(child);
          return child;
        },
      }),
    );
    let chrome: WebRecord['chromeProcess'];
    vi.spyOn(stimdClient, 'observeOwnedWeb').mockImplementation(async (workspace) => {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true));
      const record = readWebRecord(workspace);
      assert(record);
      chrome = record.chromeProcess;
      writeWebRecord(workspace, { ...record, targetId: 'owned-page' });
      return null;
    });
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockImplementation(async () => {
      controller.abort();
      throw new Error('navigation cancelled');
    });
    await expect(
      launchOwnedBrowser(
        {
          url: 'http://localhost:8901/cancelled',
          config: { chrome: '/fixture/chrome', headless: true, viewport: 'desktop', ignoreCertificateErrors: false },
        },
        { root, note: () => {}, signal: controller.signal },
      ),
    ).rejects.toThrow('navigation cancelled');
    expect(chrome && ['gone', 'different'].includes(inspectProcessIdentity(chrome))).toBe(true);
    expect(readWebRecord(root)).toBeNull();
  });

  test('failed cancellation cleanup retains the browser record and blocks another launch', async () => {
    setExecutor(fakeChrome({}));
    const controller = new AbortController();
    vi.spyOn(stimdClient, 'observeOwnedWeb').mockImplementation(async (workspace) => {
      const record = readWebRecord(workspace);
      assert(record);
      writeWebRecord(workspace, { ...record, targetId: 'owned-page' });
      return null;
    });
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockImplementation(async () => {
      controller.abort();
      throw new Error('navigation cancelled');
    });
    const original = teardown.teardownBrowserHeld;
    vi.spyOn(teardown, 'teardownBrowserHeld')
      .mockImplementationOnce(original)
      .mockResolvedValue({ status: 'failed', reason: 'fixture cleanup failure' });
    const request = {
      url: 'http://localhost:8901/',
      config: {
        chrome: '/fixture/chrome',
        headless: true,
        viewport: 'desktop' as const,
        ignoreCertificateErrors: false,
      },
    };
    await expect(
      launchOwnedBrowser(request, { root, note: () => {}, signal: controller.signal }),
    ).rejects.toBeInstanceOf(workspaceLocks.WorkspaceProcessCleanupError);
    expect(readWebRecord(root)?.chromeProcess).toBeDefined();
    const attempt = tryAcquireClaim({
      root: join(workspaceDir(root), 'web.lock'),
      mode: 'exclusive',
      label: 'next launch',
    });
    if (attempt.pending) releaseClaim(attempt.pending);
    if (attempt.acquired) releaseClaim(attempt.acquired);
    expect(attempt.acquired).toBeUndefined();
  });

  test.each([
    { kind: 'tooling', expo: false, manifest: JSON.stringify({ name: 'tools' }) },
    { kind: 'Expo without web dependencies', expo: true, manifest: JSON.stringify({ dependencies: { expo: '*' } }) },
    { kind: 'unreadable package manifest', expo: false, manifest: '{' },
  ])('uses the configured page at a $kind root and verifies each owned navigation', async ({ manifest, expo }) => {
    writeFileSync(join(root, 'package.json'), manifest);
    if (expo) writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { name: 'fixture', slug: 'fixture' } }));
    const owned = { ...(await ownedBrowser()), targetId: 'owned-page' };
    writeWebRecord(root, owned);
    const url = 'http://localhost:8901/selected-page/';
    upsertProject(root, { settings: { web: { url } } });
    vi.stubEnv('STIM_METRO_PORT', '80');
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue(owned.chrome);
    const spawnBrowser = vi.fn<Executor['spawn']>();
    setExecutor(makeExecutor({ spawn: spawnBrowser }));
    let status = 200;
    const navigations: unknown[] = [];
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method, params) {
        if (method === 'Target.getTargetInfo') return { targetInfo: { url: owned.url } };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        if (method === 'Page.navigate') {
          navigations.push(params?.url);
          const writer = createNdjsonWriter(webLogFile(root));
          if (status === 200) {
            writer.write({ event: 'web_document_response', status });
            writer.write({ event: 'web_page_loaded' });
          } else {
            writer.write({ event: 'web_document_failed', msg: `failed: HTTP ${status}` });
          }
          writer.close();
        }
        return {};
      },
      onEvent: () => {},
      onClose: () => {},
      close: () => {},
    });

    const loaded = await runWeb({ root, headed: false, note: () => {} });
    expect(loaded).toMatchObject({
      ok: true,
      remedy: null,
      facts: { url, launched: true, running: true, reused: true, metroPort: null, pid: owned.chromeProcess?.pid },
    });
    status = 503;
    const progress: string[] = [];
    const failed = await createStim({ projectRoot: root, onProgress: ({ message }) => progress.push(message) }).run({
      platform: 'web',
    });
    expect(failed).toMatchObject({
      platform: 'web',
      facts: { url, launched: 'unverified', running: true, reused: true, metroPort: null },
    });
    expect(progress.join('\n')).toContain('The dev server failed to serve');
    expect(navigations).toEqual([url, url]);
    expect(spawnBrowser).not.toHaveBeenCalled();
    expect(getProject(root)?.metroPort).toBe(null);
    expect(readWebRecord(root)).toMatchObject({ url, pid: owned.pid, chromeProcess: owned.chromeProcess });
  });

  test('emits an argent note on verified live pages without polluting --json stdout', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'web-argent' }));
    const owned = { ...(await ownedBrowser()), targetId: 'owned-page' };
    writeWebRecord(root, owned);
    const url = 'http://localhost:8901/argent-web/';
    upsertProject(root, { settings: { agentDriver: 'argent', web: { url } } });
    vi.spyOn(chromeLookup, 'findChrome').mockReturnValue(owned.chrome);
    setExecutor(makeExecutor());
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      async send(method) {
        if (method === 'Target.getTargetInfo') return { targetInfo: { url: owned.url } };
        if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
        if (method === 'Page.navigate') {
          const writer = createNdjsonWriter(webLogFile(root));
          writer.write({ event: 'web_document_response', status: 200 });
          writer.write({ event: 'web_page_loaded' });
          writer.close();
        }
        return {};
      },
      onEvent: () => {},
      onClose: () => {},
      close: () => {},
    });

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void stdout.push(String(line)));
    const err = vi.spyOn(console, 'error').mockImplementation((line: string) => void stderr.push(String(line)));
    try {
      await runCli(webCommand, [], { version: '0.0.0' });
      expect(stdout.join('\n')).toContain(
        'iOS and Android devices only; web pages use stim agent-device --platform web',
      );

      stdout.length = 0;
      stderr.length = 0;
      await runCli(webCommand, ['--json'], { version: '0.0.0' });
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0] ?? '')).toMatchObject({ platform: 'web', url, launched: true, running: true });
      expect(stderr.join('\n')).toContain(
        'iOS and Android devices only; web pages use stim agent-device --platform web',
      );

      upsertProject(root, { settings: { agentDriver: 'agent-device', web: { url } } });
      stdout.length = 0;
      stderr.length = 0;
      await runCli(webCommand, ['--json'], { version: '0.0.0' });
      expect(stdout).toHaveLength(1);
      expect(stderr.join('\n')).not.toContain('iOS and Android devices only');
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      err.mockRestore();
    }
  });
});

describe.skipIf(process.platform === 'win32')('stimd browser observer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each(['gone', 'unknown'] as const)(
    'does not adopt another page when the recorded page is missing and Chrome is %s',
    async (outcome) => {
      const initial = await ownedBrowser();
      const chrome = initial.chromeProcess;
      assert(chrome);
      const record = { ...initial, ...chrome, targetId: 'owned-page' };
      writeWebRecord(root, record);
      let state: 'running' | 'gone' | 'unknown' = 'running';
      vi.spyOn(browserProfile, 'chromeProcessState').mockImplementation(() => state);
      const update = vi.spyOn(webState, 'updateWebRecord');
      const sent: string[] = [];
      const onEvent = vi.fn<(listener: (event: CdpEvent) => void) => void>();
      let closed = () => {};
      vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
        async send(method) {
          sent.push(method);
          if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'other-tool-page', type: 'page' }] };
          if (method === 'Browser.close') state = outcome;
          return {};
        },
        onEvent,
        onClose: (listener) => {
          closed = listener;
        },
        close: () => {
          closed();
        },
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const stream = observeBrowser(root, record, chrome);
      const result = stream.attached.then(
        () => null,
        (error: Error) => error.message,
      );
      try {
        await vi.advanceTimersByTimeAsync(6000);
        expect(await result).toContain('owned browser page is no longer available');
        await stream.ended;
        expect(sent).toContain('Browser.close');
        expect(sent).not.toContain('Target.attachToTarget');
        expect(sent).not.toContain('Page.navigate');
        expect(sent).not.toContain('Page.captureScreenshot');
        expect(onEvent).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        if (outcome === 'gone') assert.equal(readWebRecord(root), null);
        else assert.equal(readWebRecord(root)?.targetId, 'owned-page');
      } finally {
        closed();
        await stream.close();
        vi.useRealTimers();
      }
    },
  );

  test('retries a transient DevTools failure while Chrome remains alive', async () => {
    const original = await ownedBrowser();
    assert(original.chromeProcess);
    const record = { ...original, ...original.chromeProcess, targetId: 'owned-page' };
    writeWebRecord(root, record);
    let attempts = 0;
    const requests: { method: string; params?: Record<string, unknown> }[] = [];
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockImplementation(async () => {
      const attempt = ++attempts;
      let closed = () => {};
      return {
        async send(method, params) {
          if (attempt === 1) throw new Error('transient disconnect');
          requests.push({ method, params });
          if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
          if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'current-frame' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
          return {};
        },
        onEvent: () => {},
        onClose: (listener) => {
          closed = listener;
        },
        close: () => {
          closed();
        },
      };
    });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.sync(root)).toContain('transient disconnect');
      expect(streams.running()).toBe(true);
      await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 8000, interval: 50 });
      await vi.waitFor(() => expect(readFileSync(webLogFile(root), 'utf8')).toContain('web_browser_observed'));
      expect(requests).toContainEqual({
        method: 'Page.createIsolatedWorld',
        params: { frameId: 'current-frame', worldName: 'stim' },
      });
      expect(requests).toContainEqual({
        method: 'Runtime.evaluate',
        params: expect.objectContaining({ contextId: 42, expression: expect.stringContaining('__stimInputInstalled') }),
      });
    } finally {
      await streams.close();
    }
  }, 15_000);

  test('workspace drain cancels a pending browser retry', async () => {
    const original = await ownedBrowser();
    assert(original.chromeProcess);
    const record = { ...original, ...original.chromeProcess, targetId: 'owned-page' };
    writeWebRecord(root, record);
    let closed = () => {};
    const connect = vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
      send: async () => {
        throw new Error('transient disconnect');
      },
      onEvent: () => {},
      onClose: (listener) => {
        closed = listener;
      },
      close: () => {
        closed();
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const streams = createOwnedStreams(() => {});
    try {
      expect(await streams.sync(root)).toContain('transient disconnect');
      expect(streams.running()).toBe(true);
      expect(await streams.drain(root)).toBeNull();
      expect(streams.running()).toBe(false);
      await vi.advanceTimersByTimeAsync(6000);
      expect(connect).toHaveBeenCalledOnce();
    } finally {
      await streams.close();
      vi.useRealTimers();
    }
  });

  test('reattachment preserves new buffered messages without repeating recorded ones', async () => {
    const record = { ...(await ownedBrowser()), targetId: 'owned-page', runId: 'web-launch' };
    writeWebRecord(root, record);
    assert(record.chromeProcess);
    let attach = 0;
    vi.spyOn(browserCdp, 'connectOwnedBrowser').mockImplementation(async () => {
      const round = attach++;
      let emit = (_event: CdpEvent) => {};
      let closed = () => {};
      return {
        async send(method) {
          if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
          if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
          if (method === 'Runtime.enable') {
            for (const [timestamp, message] of round === 0
              ? [[1, 'before restart']]
              : [
                  [1, 'before restart'],
                  [2, 'during restart'],
                ])
              emit({
                method: 'Runtime.consoleAPICalled',
                sessionId: 'owned-session',
                params: { type: 'error', timestamp, args: [{ type: 'string', value: message }] },
              });
          }
          return {};
        },
        onEvent: (listener) => {
          emit = listener;
        },
        onClose: (listener) => {
          closed = listener;
        },
        close: () => {
          closed();
        },
      };
    });
    const first = observeBrowser(root, record, record.chromeProcess);
    await first.attached;
    await first.close();
    const next = readWebRecord(root);
    assert(next?.chromeProcess);
    const second = observeBrowser(root, next, next.chromeProcess);
    await second.attached;
    await second.close();
    const entries = readFileSync(webLogFile(root), 'utf8')
      .trim()
      .split('\n')
      .map((line): Record<string, unknown> => JSON.parse(line))
      .filter((entry) => entry.src === 'client');
    const messages = entries.map((entry) => entry.msg);
    expect(entries.every((entry) => entry.runId === 'web-launch')).toBe(true);
    expect(messages.filter((message) => message === 'before restart')).toHaveLength(1);
    expect(messages.filter((message) => message === 'during restart')).toHaveLength(1);
  });

  test.each([
    { ending: 'exits on its own', level: 'error', event: 'web_browser_exited' },
    { ending: 'is stopped', level: 'info', event: 'web_browser_stopped' },
  ])(
    'holds the phone emulation, records page console output, and ends when Chrome $ending',
    async ({ ending, level, event }) => {
      const workspace = realpathSync(root);
      const chromeChild = nodeProcess('setInterval(() => {}, 1000);');
      await new Promise((resolve) => setTimeout(resolve, 200));
      const chrome = { pid: chromeChild.pid!, processToken: captureProcessToken(chromeChild.pid!)! };
      const profile = webProfileDir(workspace);
      mkdirSync(profile, { recursive: true });
      const record: WebRecord = {
        ...chrome,
        chromeProcess: chrome,
        chrome: '/fixture/chrome',
        headless: true,
        viewport: 'phone',
        ignoreCertificateErrors: false,
        cdpPort: 8950,
        profile,
        url: 'http://localhost:8900/',
        startedAt: new Date().toISOString(),
      };
      writeWebRecord(workspace, record);
      const sent: string[] = [];
      let emit = (_event: CdpEvent) => {};
      let closed = () => {};
      vi.spyOn(browserCdp, 'connectOwnedBrowser').mockResolvedValue({
        async send(method) {
          sent.push(method);
          if (method === 'Browser.getVersion') return { product: 'Chrome/1' };
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'owned-page', type: 'page' }] };
          if (method === 'Target.attachToTarget') return { sessionId: 'owned-session' };
          return {};
        },
        onEvent: (listener) => {
          emit = listener;
        },
        onClose: (listener) => {
          closed = listener;
        },
        close: () => {},
      });
      const stream = observeBrowser(workspace, record, chrome);
      await stream.attached;
      expect(readWebRecord(workspace)).toMatchObject({ targetId: 'owned-page', version: 'Chrome/1' });
      expect(sent).toContain('Emulation.setDeviceMetricsOverride');
      emit({
        method: 'Runtime.consoleAPICalled',
        sessionId: 'owned-session',
        params: { type: 'log', args: [{ type: 'string', value: 'hello from the page' }] },
      });
      process.kill(chrome.pid, 'SIGKILL');
      await waitForProcessExit(chrome, 2000);
      if (ending === 'is stopped') clearWebRecord(workspace, chrome);
      closed();
      await stream.ended;
      const lines = readFileSync(webLogFile(workspace), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ msg: 'hello from the page', platform: 'web' }),
          expect.objectContaining({ level, event }),
        ]),
      );
      expect(readWebRecord(workspace)).toBeNull();
    },
    15_000,
  );
});

describe.skipIf(process.platform === 'win32')('browser teardown (POSIX process groups; skipped on win32)', () => {
  test.each(['supervisor', 'chrome'])(
    'cancelling after the %s signal preserves the profile and ownership records',
    async (target) => {
      const workspace = realpathSync(root);
      const record = await ownedBrowser();
      if (!record.chromeProcess) throw new Error('The fixture has no Chrome owner.');
      const chromePid = record.chromeProcess.pid;
      recordCreatedDevice('web', record.profile);
      const controller = new AbortController();
      const cancelled = new Error('cancel browser cleanup');
      const pid = target === 'supervisor' ? record.pid : record.chromeProcess.pid;
      const kill = process.kill.bind(process);
      const signals = vi.spyOn(process, 'kill').mockImplementation((signalled, name) => {
        const result = kill(signalled, name);
        if (Math.abs(signalled) === pid && name === 'SIGTERM') controller.abort(cancelled);
        return result;
      });
      try {
        await expect(
          teardownOwnedBrowser(workspace, {
            deleteProfile: true,
            operation: testContext({ signal: controller.signal }),
          }),
        ).rejects.toBe(cancelled);
        expect(readWebRecord(workspace)).toEqual(record);
        expect(readCreatedDevices().web.has(record.profile)).toBe(true);
        expect(existsSync(record.profile)).toBe(true);
        expect(getProject(workspace)?.ports?.['web-cdp']).toBe(record.cdpPort);
        expect(
          signals.mock.calls.some(([signalled, name]) => Math.abs(signalled) === chromePid && name === 'SIGTERM'),
        ).toBe(target === 'chrome');
        expect(signals.mock.calls.filter(([, name]) => name === 'SIGKILL')).toEqual([]);
      } finally {
        signals.mockRestore();
      }
    },
  );

  test('never signals a recorded pid that another process now holds', async () => {
    const workspace = realpathSync(root);
    const record = await ownedBrowser();
    const stranger = nodeProcess('setInterval(() => {}, 1000);');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const identity = JSON.parse(Buffer.from(record.chromeProcess!.processToken.slice(6), 'base64url').toString());
    const reusedToken = `upid1.${Buffer.from(JSON.stringify({ ...identity, pid: stranger.pid })).toString('base64url')}`;
    const reused = { pid: stranger.pid!, processToken: reusedToken };
    writeWebRecord(workspace, { ...record, pid: reused.pid, processToken: reused.processToken, chromeProcess: reused });
    expect(inspectProcessIdentity(reused)).toBe('different');
    expect((await teardownOwnedBrowser(workspace)).status).toBe('skipped');
    expect(inspectProcessIdentity({ pid: stranger.pid, processToken: captureProcessToken(stranger.pid!) })).toBe(
      'same',
    );
  });

  test('deletes the profile only when the ledger lists it', async () => {
    const workspace = realpathSync(root);
    const record = await ownedBrowser();
    expect((await teardownOwnedBrowser(workspace, { deleteProfile: true })).status).toBe('skipped');
    expect(existsSync(record.profile)).toBe(true);
    recordCreatedDevice('web', record.profile);
    expect((await teardownOwnedBrowser(workspace, { deleteProfile: true })).status).toBe('missing');
    expect(existsSync(record.profile)).toBe(false);
    expect(readCreatedDevices().web.has(record.profile)).toBe(false);
  });

  test('leaves a Chrome that holds the profile without a supervisor record running', async () => {
    const workspace = realpathSync(root);
    const profile = webProfileDir(workspace);
    mkdirSync(profile, { recursive: true });
    symlinkSync(`${hostname()}-${process.pid}`, join(profile, 'SingletonLock'));
    expect(await teardownOwnedBrowser(workspace, { deleteProfile: true })).toMatchObject({ status: 'skipped' });
    expect(lstatSync(join(profile, 'SingletonLock')).isSymbolicLink()).toBe(true);
  });

  test('status reports a Chrome whose supervisor exited as orphaned, and stop still closes it', async () => {
    const workspace = realpathSync(root);
    const record = await ownedBrowser();
    process.kill(record.pid, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const state = withWebFacts(
      environmentState({ ...getProject(workspace)!, __path: workspace }),
      webFacts(readWebRecord(workspace)),
    );
    expect(state.issues.map((issue) => issue.code)).toEqual(['browser-orphaned']);
    expect(state.live).toBe(true);
    expect((await teardownOwnedBrowser(workspace)).status).toBe('torn-down');
    expect(inspectProcessIdentity(record.chromeProcess)).not.toBe('same');
  });

  test('keeps the record when a Chrome the record does not name holds the profile', async () => {
    const workspace = realpathSync(root);
    const record = await ownedBrowser();
    const { chromeProcess, ...unrecorded } = record;
    writeWebRecord(workspace, unrecorded);
    expect(await teardownOwnedBrowser(workspace)).toMatchObject({ status: 'skipped', kind: 'not-verified' });
    expect(inspectProcessIdentity(chromeProcess)).toBe('same');
    expect(readWebRecord(workspace)).not.toBeNull();
  });

  test('a running owned Chrome keeps gc from treating the workspace as idle', async () => {
    const workspace = realpathSync(root);
    const record = await ownedBrowser();
    expect(workspaceInUse(workspace)).toContain(`its owned Chrome (pid ${record.chromeProcess!.pid}) is running`);
    await teardownOwnedBrowser(workspace);
    expect(workspaceInUse(workspace)).toEqual([]);
  });

  test('status reports the running browser with its DevTools endpoint and counts the workspace live', async () => {
    const workspace = realpathSync(root);
    await ownedBrowser();
    const state = withWebFacts(
      environmentState({ ...getProject(workspace)!, __path: workspace }),
      webFacts(readWebRecord(workspace)),
    );
    expect(state.live).toBe(true);
    expect(state.web).toMatchObject({
      running: true,
      cdpEndpoint: 'http://127.0.0.1:8950',
      url: 'http://localhost:8900/',
    });
  });

  async function lingeringChrome(
    workspace: string,
    memberArgs: (profile: string) => string[],
  ): Promise<{ member: number }> {
    const record = await ownedBrowser();
    const script = `const m = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...JSON.parse(process.argv[1])], { stdio: 'ignore' }); console.log(m.pid); setTimeout(() => process.exit(0), 600);`;
    const leader = spawn(process.execPath, ['-e', script, JSON.stringify(memberArgs(record.profile))], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    children.push(leader);
    const member = await new Promise<number>((resolve) =>
      leader.stdout!.once('data', (chunk) => resolve(Number(String(chunk).trim()))),
    );
    const chromeProcess = { pid: leader.pid!, processToken: captureProcessToken(leader.pid!)! };
    await new Promise((resolve) => leader.once('exit', resolve));
    expect(inspectProcessIdentity(chromeProcess)).toBe('gone');
    rmSync(join(record.profile, 'SingletonLock'), { force: true });
    writeWebRecord(workspace, { ...record, chromeProcess });
    return { member };
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test('stop signals a lingering Chrome group whose member still runs on the profile', async () => {
    const workspace = realpathSync(root);
    const { member } = await lingeringChrome(workspace, (profile) => [`--user-data-dir=${profile}`]);
    expect(alive(member)).toBe(true);
    expect(await webFactsAsync(readWebRecord(workspace))).toMatchObject({ status: 'orphaned' });
    expect((await teardownOwnedBrowser(workspace)).status).toBe('torn-down');
    expect(alive(member)).toBe(false);
    expect(readWebRecord(workspace)).toBeNull();
  });
});
