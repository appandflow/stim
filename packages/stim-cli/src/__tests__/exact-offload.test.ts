import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

import {
  EXACT_SIM_TARGET,
  exactCheckoutDir,
  exactLocalToolProblems,
  exactOffloadPlan,
  exactToolProblems,
} from '../integrations/exact-offload.ts';
import { exactDoctor } from '../integrations/exact-ios.ts';
import { EXACT_PLUGIN } from '../integrations/ios-plugins.ts';
import { pluginStartParam } from '../integrations/plugin-offload.ts';

let root: string;
let app: string;
let exact2: string;
let sha: string;

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-exact-offload-'));
  exact2 = join(root, 'pins', 'exact2');
  mkdirSync(exact2, { recursive: true });
  writeFileSync(join(exact2, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.97.0"\n');
  git(exact2, 'init', '-q');
  git(exact2, 'add', '.');
  git(exact2, 'commit', '-q', '-m', 'pin');
  sha = git(exact2, 'rev-parse', 'HEAD');
  app = join(root, 'apps', 'shop-app');
  mkdirSync(app, { recursive: true });
  writeFileSync(
    join(app, 'exact.mjs'),
    [
      '#!/bin/sh',
      `const EXACT2 = resolve(import.meta.dir, process.env.EXACT2 ?? "../../pins/exact2");`,
      'ensureBun("1.4.2");',
    ].join('\n'),
  );
  writeFileSync(
    join(app, 'app.json'),
    JSON.stringify({ env: ['API_URL', 'STORE_ID', 'REGION', 'UNSET', 'lower'], modules: ['shop-map'] }),
  );
  writeFileSync(join(app, '.env.local'), 'API_URL=from-file\nSTORE_ID="42"\nOTHER=secret\n');
  writeFileSync(join(app, '.env'), 'STORE_ID=1\nREGION=ca\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('an offload carries the pins, the app directory name, the declared settings in Exact order and the exact2 path', () => {
  expect(exactOffloadPlan(app, { API_URL: 'from-shell' })).toEqual({
    name: 'shop-app',
    exact2: sha,
    bun: '1.4.2',
    rust: '1.97.0',
    checkout: 'exact2',
    url: null,
    env: { API_URL: 'from-shell', STORE_ID: '42', REGION: 'ca' },
    link: '../../pins/exact2',
  });
});

test('a build machine reads the Exact build request the client plans as the client sent it', () => {
  const planned = EXACT_PLUGIN.offload.plan(app, { API_URL: 'from-shell' });
  expect(planned).not.toHaveProperty('unsupported');
  expect(pluginStartParam({ id: EXACT_PLUGIN.id, version: EXACT_PLUGIN.version, ...planned })).toMatchObject({
    plugin: planned,
  });
});

test('an app in a subdirectory whose exact2 sits more than one folder above its repository builds here', () => {
  const repo = join(root, 'deep', 'repo');
  const nested = join(repo, 'sub', 'shop-app');
  mkdirSync(join(repo, 'sub'), { recursive: true });
  renameSync(app, nested);
  git(repo, 'init', '-q');
  expect(exactOffloadPlan(nested, { EXACT2: exact2 })).toMatchObject({
    unsupported: expect.stringContaining('exact2 sits 2 folders above the repository'),
  });
  renameSync(repo, join(root, 'repo'));
  expect(exactOffloadPlan(join(root, 'repo', 'sub', 'shop-app'), { EXACT2: exact2 })).toMatchObject({
    link: '../../../pins/exact2',
  });
});

test('an app whose exact2 path lands on an entry a build machine keeps for itself builds here', () => {
  const moved = join(root, 'src', 'exact2');
  mkdirSync(join(root, 'src'));
  renameSync(exact2, moved);
  expect(exactOffloadPlan(app, { EXACT2: moved })).toMatchObject({
    unsupported: expect.stringContaining('lands on src'),
  });
});

test('an offload names the remote that has the exact2 commit, never one carrying credentials', () => {
  git(exact2, 'remote', 'add', 'leaky', 'https://user:token@github.com/someone/exact.git');
  git(exact2, 'update-ref', 'refs/remotes/leaky/main', 'HEAD');
  expect(exactOffloadPlan(app, {})).toMatchObject({ url: null });
  git(exact2, 'remote', 'add', 'fork', 'https://github.com/someone/exact.git');
  git(exact2, 'update-ref', 'refs/remotes/fork/feature', 'HEAD');
  expect(exactOffloadPlan(app, {})).toMatchObject({ url: 'https://github.com/someone/exact.git' });
});

test.each([
  [
    'a changed exact2',
    () => writeFileSync(join(exact2, 'rust-toolchain.toml'), 'channel = "1.98.0"\n'),
    /local changes/,
  ],
  ['no exact2 there', () => rmSync(exact2, { recursive: true }), /no exact2 checkout/],
])('an app with %s builds here', (_name, change, reason) => {
  change();
  const plan = exactOffloadPlan(app, {});
  expect('unsupported' in plan && plan.unsupported).toMatch(reason);
});

test('EXACT2 in the environment overrides the launcher default', () => {
  const moved = join(root, 'elsewhere');
  execFileSync('git', ['clone', '-q', exact2, moved]);
  rmSync(exact2, { recursive: true });
  expect(exactOffloadPlan(app, { EXACT2: moved })).toMatchObject({ exact2: sha });
});

test.each(['\u5e97', '\u5e97\u00a0'])('a non-ASCII Git checkout root %j is refused', (name) => {
  const checkout = join(root, name);
  renameSync(app, checkout);
  git(checkout, 'init', '-q');
  expect(exactOffloadPlan(checkout, { EXACT2: exact2 })).toMatchObject({ unsupported: /plain ASCII file name/ });
});

test('a worker refuses a malformed Exact build request', () => {
  const pins = {
    exact2: sha,
    bun: '1.4.2',
    rust: '1.97.0',
    checkout: 'scroll-zoom',
    url: 'git@github.com:someone/exact.git',
  };
  const valid = {
    id: 'exact',
    version: '1.0.0',
    pins,
    payload: { env: { API_URL: 'x' } },
    checkout: { name: 'shop-app', sibling: '../../.exact/exact2/scroll-zoom' },
  };
  expect(pluginStartParam(valid)).toMatchObject({ plugin: valid });
  const { checkout: _checkout, url: _url, ...olderPins } = pins;
  const older = { ...valid, pins: olderPins, checkout: { name: 'shop-app' } };
  expect(pluginStartParam(older)).toMatchObject({
    plugin: {
      ...older,
      pins: { ...olderPins, checkout: sha, url: null },
      checkout: { name: 'shop-app', sibling: null },
    },
  });
  for (const bad of [
    { ...valid, checkout: { ...valid.checkout, name: '../escape' } },
    { ...valid, pins: { ...pins, exact2: 'main' } },
    { ...valid, pins: { ...pins, checkout: '..' } },
    { ...valid, pins: { ...pins, url: 'https://user:token@github.com/someone/exact.git' } },
    { ...valid, checkout: { ...valid.checkout, sibling: '/Users/someone/.exact/exact2/scroll-zoom' } },
    { ...valid, checkout: { ...valid.checkout, sibling: '../../.exact/../../etc' } },
    { ...valid, payload: { env: { 'BAD-NAME': 'x' } } },
    { ...valid, payload: { env: { API_URL: 1 } } },
  ])
    expect(pluginStartParam(bad)).toBe('An Exact build needs an iOS request with its app name, pins and settings.');
  expect(pluginStartParam({ ...valid, id: 'godot' })).toBe('build.start names no plugin this Stim builds.');
});

test("a machine reports each missing piece of Exact's toolchain with the command that installs it", () => {
  const home = join(root, 'home');
  const pins = {
    exact2: sha,
    bun: '1.4.2',
    rust: '1.97.0',
    checkout: 'fork',
    url: 'https://github.com/someone/exact.git',
  };
  const bare = exactToolProblems(pins, { HOME: home });
  expect(bare.map((each) => each.reason)).toEqual([
    'no Bun 1.4.2 at ~/.bun-1.4.2',
    'no rustup',
    `no exact2 ${sha.slice(0, 10)} at ~/.exact/exact2/${sha} or ~/.exact/exact2/fork`,
  ]);
  expect(bare.every((each) => each.commands.length > 0)).toBe(true);
  expect(bare.at(-1)?.commands.slice(0, 2)).toEqual([
    `git clone https://github.com/someone/exact.git ~/.exact/exact2/${sha}`,
    `git -C ~/.exact/exact2/${sha} fetch https://github.com/someone/exact.git ${sha}`,
  ]);

  mkdirSync(join(home, '.bun-1.4.2', 'bin'), { recursive: true });
  script(join(home, '.bun-1.4.2', 'bin', 'bun'), 'echo 1.4.2');
  mkdirSync(join(home, '.cargo', 'bin'), { recursive: true });
  mkdirSync(join(home, '.cargo', 'hermes-lean-sys'));
  script(join(home, '.cargo', 'bin', 'rustup'), 'echo aarch64-apple-darwin');
  const checkout = join(home, '.exact', 'exact2', sha);
  mkdirSync(join(checkout, 'scripts'), { recursive: true });
  mkdirSync(join(checkout, 'node_modules'));
  writeFileSync(join(checkout, 'scripts', 'app-cli.mjs'), '');
  expect(exactToolProblems(pins, { HOME: home }).map((each) => each.reason)).toContain(
    `~/.exact/exact2/${sha} is not at commit ${sha.slice(0, 10)}`,
  );
  expect(exactToolProblems({ ...pins, url: null }, { HOME: home }).map((each) => each.reason)).toContain(
    `~/.exact/exact2/${sha} is not at commit ${sha.slice(0, 10)}; the client's exact2 checkout has ${sha.slice(0, 10)} on no remote branch whose URL Stim passes on, so push it where this machine can fetch it`,
  );
  execFileSync('git', ['clone', '-q', exact2, join(root, 'clone')]);
  execFileSync('mv', [join(root, 'clone', '.git'), join(checkout, '.git')]);
  git(checkout, 'checkout', '-q', '--', '.');
  expect(exactToolProblems(pins, { HOME: home })).toEqual([
    {
      reason: `no Rust 1.97.0 target ${EXACT_SIM_TARGET}`,
      commands: [`rustup target add --toolchain 1.97.0 ${EXACT_SIM_TARGET}`],
    },
  ]);

  script(
    join(home, '.cargo', 'bin', 'rustup'),
    `[ "$RUSTUP_AUTO_INSTALL" = 0 ] || exit 9; printf 'aarch64-apple-darwin\\n${EXACT_SIM_TARGET}\\n'`,
  );
  expect(exactToolProblems(pins, { HOME: home })).toEqual([]);

  renameSync(checkout, join(home, '.exact', 'exact2', 'fork'));
  expect(exactToolProblems(pins, { HOME: home })).toEqual([]);
  expect(exactCheckoutDir(pins, home)).toBe(join(home, '.exact', 'exact2', 'fork'));
});

test("doctor finds this Mac's Bun, exact2 and Rust where the app's launcher looks, at or above the pins", () => {
  const home = join(root, 'home');
  const path = join(root, 'path');
  mkdirSync(path);
  const env = { HOME: home, PATH: path };
  expect(exactLocalToolProblems(app, { ...env, EXACT2: join(root, 'missing') }).map((each) => each.reason)).toEqual([
    'no Bun 1.4.2 (exact.mjs runs ~/.bun-1.4.2/bin/bun, else bun on PATH)',
    expect.stringMatching(/^no exact2 checkout at .*missing \(exact.mjs reads EXACT2, else \.\.\/\.\.\/pins\/exact2\)/),
    'no rustup',
  ]);

  script(join(path, 'bun'), 'echo 1.3.9');
  mkdirSync(join(exact2, 'scripts'));
  writeFileSync(join(exact2, 'scripts', 'app-cli.mjs'), '');
  mkdirSync(join(exact2, 'node_modules'));
  mkdirSync(join(home, '.cargo', 'hermes-lean-sys'), { recursive: true });
  script(join(path, 'rustup'), '[ "$RUSTUP_AUTO_INSTALL" = 0 ] || exit 9; echo aarch64-apple-darwin');
  expect(exactLocalToolProblems(app, env)).toEqual([
    {
      reason: `Bun 1.3.9 at ${join(path, 'bun')} is older than the 1.4.2 exact.mjs pins`,
      commands: ['curl -fsSL https://bun.sh/install | BUN_INSTALL="$HOME/.bun-1.4.2" bash -s "bun-v1.4.2"'],
    },
    {
      reason: `no Rust 1.97.0 target ${EXACT_SIM_TARGET}`,
      commands: [`rustup target add --toolchain 1.97.0 ${EXACT_SIM_TARGET}`],
    },
  ]);

  script(join(path, 'bun'), 'echo 1.5.0');
  writeFileSync(join(app, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.98.0"\n');
  script(
    join(path, 'rustup'),
    `[ "$RUSTUP_AUTO_INSTALL" = 0 ] || exit 9; [ "$5" = 1.98.0 ] && printf '${EXACT_SIM_TARGET}\\n'`,
  );
  expect(exactLocalToolProblems(app, env)).toEqual([]);

  const creator = join(root, "creator's bun");
  writeFileSync(
    join(app, 'exact.mjs'),
    [
      `':' //; if [ -n "$BUN" ]; then exec "$BUN" "$0" "$@"; else exec '${creator.replaceAll("'", "'\\''")}' "$0" "$@"; fi`,
      `const EXACT2 = resolve(import.meta.dir, process.env.EXACT2 ?? "../../pins/exact2");`,
      'ensureBun("1.4.2");',
    ].join('\n'),
  );
  expect(exactLocalToolProblems(app, env).map((each) => each.reason)).toEqual([
    `no Bun 1.4.2 (exact.mjs runs ~/.bun-1.4.2/bin/bun, else ${creator})`,
  ]);
  script(creator, 'echo 1.4.2');
  expect(exactLocalToolProblems(app, env)).toEqual([]);
});

test('doctor asks build machines about the pins only for an Exact app they could build', async () => {
  const context = {
    root: app,
    options: {},
    settings: {},
    optimizations: null,
    platforms: ['ios' as const],
    repoRoot: null,
  };
  const inspect = exactDoctor().offloadTargets?.(context, async () => null);
  expect((await inspect?.())?.map((target) => target.platform === 'ios' && target.plugin?.pins)).toEqual([
    { exact2: sha, bun: '1.4.2', rust: '1.97.0', checkout: 'exact2', url: null },
  ]);
  writeFileSync(join(exact2, 'rust-toolchain.toml'), 'channel = "1.98.0"\n');
  expect(exactDoctor().offloadTargets?.(context, async () => null)).toBeNull();
});
