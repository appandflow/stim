import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectDerivedData, deleteDerivedData, deleteTestClones } from '../commands/gc/xcode-leftovers.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { saveConfig } from '../workspace/config.ts';
import { testContext } from './_context.ts';

const DAY_MS = 86_400_000;
const NOW = Date.now();
const TOOLCHAIN = '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin';
const XCODE_OPEN = [
  '30 /Applications/Xcode.app/Contents/MacOS/Xcode',
  '31 /Applications/Xcode.app/Contents/SharedFrameworks/SwiftBuild.framework/Versions/A/PlugIns/SWBBuildService.bundle/Contents/MacOS/SWBBuildService',
  '32 /Applications/Xcode.app/Contents/SharedFrameworks/SourceKit.framework/Versions/A/XPCServices/SourceKitService.xpc/Contents/MacOS/SourceKitService',
  `33 ${TOOLCHAIN}/swift-frontend -frontend -typecheck -index-file -index-file-path /src/App.swift -index-store-path /x/DerivedData/App/Index.noindex/DataStore`,
  '34 /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -license check',
  '35 (xcodebuild)',
  '',
].join('\n');

let home: string;
let platform: NodeJS.Platform;
let processes: string;
let clones: string;
let calls: string[][];
let onPs: () => void;
let onRun: (file: string, args: string[]) => void;

const operation = () => testContext({ env: { ...process.env, STIM_HOME: undefined, HOME: home } });

function age(paths: readonly string[], days: number) {
  const at = new Date(NOW - days * DAY_MS);
  for (const path of paths) utimesSync(path, at, at);
}

function derivedData(name: string, workspace: string | null, days: number): string {
  const dir = join(home, 'Library', 'Developer', 'Xcode', 'DerivedData', name);
  mkdirSync(join(dir, 'Logs', 'Build'), { recursive: true });
  writeFileSync(join(dir, 'Build.bin'), 'x'.repeat(4096));
  const plist = join(dir, 'info.plist');
  if (workspace !== null)
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>WorkspacePath</key>\n\t<string>${workspace}</string>\n</dict>\n</plist>\n`,
    );
  age([dir, join(dir, 'Logs', 'Build'), ...(workspace === null ? [] : [plist])], days);
  return dir;
}

function clone(udid: string, state: string, days: number) {
  const dir = join(home, 'Library', 'Developer', 'XCTestDevices', udid);
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'device.plist'), '<plist/>');
  age([join(dir, 'device.plist')], days);
  return {
    udid,
    name: `Clone 1 of ${udid}`,
    state,
    dataPath: join(dir, 'data'),
    dataPathSize: 1000,
    deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
    isAvailable: true,
  };
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-xcode-leftovers-')));
  vi.stubEnv('STIM_HOME', join(home, 'stim'));
  saveConfig({ version: 2, projects: {}, repos: {} });
  platform = process.platform;
  processes = '1 /sbin/launchd\n';
  clones = JSON.stringify({ devices: {} });
  calls = [];
  onPs = () => {};
  onRun = () => {};
  setExecutor({
    ...getExecutor(),
    runFileQuietAsync: async (file: string) => {
      if (file === 'ps') onPs();
      return file === 'ps' ? `${process.pid} node\n${processes}` : file === 'lsof' ? `p${process.pid}\nn/\n` : null;
    },
    runFileAsync: async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      onRun(file, args);
      if (file === 'du') return `8\t${args.at(-1)}\n`;
      if (file === 'xcrun' && args.join(' ') === 'simctl --set testing list devices --json') return clones;
      if (file === 'xcrun' && args.slice(0, 4).join(' ') === 'simctl --set testing delete') return '';
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    },
  });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  resetExecutor();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('Xcode DerivedData', () => {
  test.each([
    {
      name: 'outside disk pressure only a gone workspace unused for olderThanDays goes',
      pressure: null,
      gone: ['gone-old'],
    },
    {
      name: 'under disk pressure every project folder unused for idle.dormantDays goes',
      pressure: 1,
      gone: ['gone-old', 'alive-old', 'noplist-old'],
    },
  ])('$name', async ({ pressure, gone }) => {
    const alive = join(home, 'alive', 'App.xcodeproj');
    mkdirSync(alive, { recursive: true });
    const dirs = {
      'gone-old': derivedData(`Gone-${'a'.repeat(28)}`, join(home, 'removed', 'App.xcodeproj'), 4),
      'gone-recent': derivedData(`Recent-${'b'.repeat(28)}`, join(home, 'removed', 'Recent.xcodeproj'), 0.1),
      'alive-old': derivedData(`Alive-${'c'.repeat(28)}`, alive, 4),
      'noplist-old': derivedData(`NoPlist-${'d'.repeat(28)}`, null, 4),
      'shared-old': derivedData('ModuleCache.noindex', null, 30),
    };

    const result = await deleteDerivedData({
      now: NOW,
      olderThanDays: 3,
      pressureIdleDays: pressure,
      operation: operation(),
    });

    expect(result.status).toBe('done');
    expect(
      Object.entries(dirs)
        .filter(([, dir]) => !existsSync(dir))
        .map(([key]) => key)
        .toSorted(),
    ).toEqual(gone.toSorted());
  });

  test.each([
    { name: 'the Xcode app open with no build running does not keep them', build: '', kept: null },
    {
      name: 'an xcodebuild run keeps them',
      build: '42 /usr/bin/xcodebuild -scheme App build\n',
      kept: expect.stringMatching(/an Xcode process runs/),
    },
    {
      name: 'a build in the Xcode app keeps them',
      build: `42 ${TOOLCHAIN}/swift-frontend -frontend -c -primary-file /src/App.swift -o /h/Library/Developer/Xcode/DerivedData/App-${'e'.repeat(28)}/Build/Intermediates.noindex/App.o\n`,
      kept: expect.stringMatching(/an Xcode process runs/),
    },
  ])('$name', async ({ build, kept }) => {
    const dir = derivedData(`Gone-${'a'.repeat(28)}`, join(home, 'removed', 'App.xcodeproj'), 4);
    processes = `${XCODE_OPEN}${build}`;

    const planned = await collectDerivedData({ now: NOW, olderThanDays: 3, operation: operation() });
    const result = await deleteDerivedData({ now: NOW, olderThanDays: 3, operation: operation() });

    expect(planned?.kept ?? null).toEqual(kept);
    expect(result.status).toBe(kept ? 'kept' : 'done');
    expect(existsSync(dir)).toBe(kept !== null);
  });

  test.each([
    {
      name: 'a build that starts while the folders are measured keeps them all',
      kept: 2,
      start: () => {
        onRun = (file) => {
          if (file === 'du') processes = '42 /usr/bin/xcodebuild -scheme App build\n';
        };
      },
    },
    {
      name: 'a build that starts after the first folder goes keeps the other',
      kept: 1,
      start: (dirs: string[]) => {
        onPs = () => {
          if (dirs.some((dir) => !existsSync(dir))) processes = '42 /usr/bin/xcodebuild -scheme App build\n';
        };
      },
    },
    {
      name: 'a folder Xcode uses while the folders are measured is kept',
      kept: 1,
      start: (dirs: string[]) => {
        onRun = (file, args) => {
          const [first = ''] = dirs;
          if (file === 'du' && args.at(-1) === first) utimesSync(join(first, 'info.plist'), new Date(), new Date());
        };
      },
    },
  ])('$name', async ({ kept, start }) => {
    const dirs = [
      derivedData(`One-${'a'.repeat(28)}`, join(home, 'removed', 'One.xcodeproj'), 4),
      derivedData(`Two-${'b'.repeat(28)}`, join(home, 'removed', 'Two.xcodeproj'), 4),
    ];
    start(dirs);

    const result = await deleteDerivedData({ now: NOW, olderThanDays: 3, operation: operation() });

    expect(result.status).toBe(kept === 2 ? 'kept' : 'done');
    expect(dirs.filter((dir) => existsSync(dir))).toHaveLength(kept);
  });
});

describe('Xcode test clones', () => {
  test('deletes only shut-down clones unused for olderThanDays, through simctl, while no Xcode build or test runs, Xcode app open or not', async () => {
    clones = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
          clone('STALE', 'Shutdown', 10),
          clone('RECENT', 'Shutdown', 1),
          clone('BOOTED', 'Booted', 10),
        ],
      },
    });
    processes = '42 /usr/bin/xcodebuild test -parallel-testing-enabled YES\n';
    expect((await deleteTestClones({ now: NOW, olderThanDays: 3, operation: operation() })).status).toBe('kept');
    processes = `${XCODE_OPEN}43 /Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/Library/Xcode/Agents/xctest /x/AppTests.xctest\n`;
    expect((await deleteTestClones({ now: NOW, olderThanDays: 3, operation: operation() })).status).toBe('kept');
    expect(calls.filter((call) => call.includes('delete'))).toEqual([]);

    processes = XCODE_OPEN;
    expect(await deleteTestClones({ now: NOW, olderThanDays: 3, operation: operation() })).toMatchObject({
      status: 'done',
      bytes: 1000,
    });
    expect(calls.filter((call) => call.includes('delete'))).toEqual([
      ['xcrun', 'simctl', '--set', 'testing', 'delete', 'STALE'],
    ]);
  });

  test.each([
    {
      name: 'a clone booted after planning is kept',
      change: (planned: ReturnType<typeof clone>[]) => {
        if (planned[1]) planned[1].state = 'Booted';
      },
      deleted: ['ONE', 'THREE'],
    },
    {
      name: 'a test run that starts after the first delete keeps the rest',
      change: () => {
        processes = '42 /usr/bin/xcodebuild test -parallel-testing-enabled YES\n';
      },
      deleted: ['ONE'],
    },
  ])('$name', async ({ change, deleted }) => {
    const planned = ['ONE', 'TWO', 'THREE'].map((udid) => clone(udid, 'Shutdown', 10));
    const listing = () => JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-0': planned } });
    clones = listing();
    onRun = (file, args) => {
      if (file !== 'xcrun' || args[3] !== 'delete') return;
      change(planned);
      clones = listing();
    };

    const result = await deleteTestClones({ now: NOW, olderThanDays: 3, operation: operation() });

    expect(result.status).toBe('done');
    expect(calls.filter((call) => call.includes('delete')).map((call) => call.at(-1))).toEqual(deleted);
  });
});
