import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promote } from '../engine-store/promote.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { testContext } from './_context.ts';

const BUILD = 'abcdef012345';
const ids = vi.hoisted(() => ({ own: '' }));
vi.mock('@stim-cli/core/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@stim-cli/core/state')>()),
  stimBuildId: () => ids.own,
}));

let tmp: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'stim-promote-')));
});

afterEach(() => {
  resetExecutor();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

test.each([
  ['a schema refusal in this build prints no self-test line', BUILD, 1001, /migrated to schema 1001/, false],
  [
    'a schema refusal before a hand-over prints no self-test line',
    'ffffffffffff',
    1001,
    /migrated to schema 1001/,
    false,
  ],
  [
    'a hand-over prints the line here, since the hand-over captures its stderr',
    'ffffffffffff',
    999,
    /other build/,
    true,
  ],
])('%s', async (_, own, homeSchema, refused, printed) => {
  ids.own = own;
  const root = join(tmp, 'engine');
  const home = join(tmp, 'home');
  mkdirSync(join(root, BUILD, 'dist'), { recursive: true });
  mkdirSync(home);
  writeFileSync(
    join(root, BUILD, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: BUILD, version: '9.0.0', engines: '>=22.12.0', schema: 1000 }),
  );
  writeFileSync(join(root, BUILD, 'dist', 'engine-select.mjs'), '');
  writeFileSync(join(home, 'schema.json'), JSON.stringify({ schema: homeSchema, by: '9.1.0' }));
  setExecutor({ ...getExecutor(), runFileAsync: async () => JSON.stringify({ refused: 'by the other build' }) });
  const stderr: string[] = [];

  const result = await promote({
    root,
    source: { dir: join(root, BUILD) },
    setBy: 'use',
    explicit: true,
    locked: true,
    ctx: testContext({ home, output: (_stream, text) => void stderr.push(text) }),
  });

  expect(result).toEqual({ refused: expect.stringMatching(refused) });
  expect(stderr.join('').includes('checking and self-testing stim 9.0.0')).toBe(printed);
});

test('a request logs who asked from which copy, and a move to an older version is a warn record', async () => {
  ids.own = 'ffffffffffff';
  const root = join(tmp, 'engine');
  const home = join(tmp, 'home');
  const app = join(tmp, 'Stim.app');
  mkdirSync(join(root, BUILD, 'dist'), { recursive: true });
  mkdirSync(join(app, 'Contents'), { recursive: true });
  mkdirSync(home);
  vi.stubEnv('STIM_HOME', home);
  writeFileSync(
    join(root, BUILD, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: BUILD, version: '2.5.0', engines: '>=22.12.0', schema: 1000 }),
  );
  writeFileSync(join(root, BUILD, 'dist', 'engine-select.mjs'), '');
  const current = { format: 1, version: '2.6.0-next.1', build: 'aaaaaaaaaaaa', dir: 'aaaaaaaaaaaa', node: [] };
  writeFileSync(join(root, 'current.json'), JSON.stringify({ ...current, engines: '>=22.12.0', setBy: 'update' }));
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    '<plist><dict><key>CFBundleShortVersionString</key>\n<string>0.7.0</string></dict></plist>',
  );
  setExecutor({ ...getExecutor(), runFileAsync: async () => JSON.stringify({ flipped: BUILD }) });

  await promote({
    root,
    source: { dir: join(root, BUILD) },
    setBy: 'use',
    explicit: true,
    ctx: testContext({ home, env: { ...process.env, STIM_DESKTOP_APP: app } }),
  });

  const records = readFileSync(join(home, 'daemon', 'daemon.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(records).toEqual([
    expect.objectContaining({
      level: 'warn',
      event: 'engine_switch_requested',
      setBy: 'use',
      request: { dir: join(root, BUILD) },
      from: { version: '2.6.0-next.1', build: 'aaaaaaaaaaaa' },
      to: { version: '2.5.0', build: BUILD },
      downgrade: true,
      requester: expect.objectContaining({
        path: realpathSync(process.argv[1] ?? ''),
        desktopApp: app,
        desktopVersion: '0.7.0',
      }),
    }),
  ]);
});
