import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sharedSccache } from '@stim-cli/core/state';
import { claimForEmptying } from '../cache/cache-claim.ts';
import { sccacheFinding, withSccache } from '../engine/sccache.ts';
import { releaseClaim } from '../ownership-claim.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';

let home: string;
let cwd: string;
let env: NodeJS.ProcessEnv;
let bin: string;
const find = vi.fn<ReturnType<typeof getExecutor>['findExecutable']>();
const exec = vi.fn<ReturnType<typeof getExecutor>['runFileQuietAsync']>();

function stats(dir: string, running = true): string {
  return JSON.stringify({
    cache_location: `Local disk: ${JSON.stringify(dir)}`,
    effective_cache_mode: running ? 'ReadWrite' : null,
  });
}

function write(relative: string, text: string): void {
  const file = join(home, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-sccache-'));
  cwd = join(home, 'repo', 'crate');
  mkdirSync(cwd, { recursive: true });
  bin = join(home, 'bin', 'sccache');
  env = { PATH: dirname(bin), CARGO_HOME: join(home, 'cargo') };
  vi.stubEnv('STIM_HOME', home);
  find.mockReset().mockReturnValue(bin);
  exec
    .mockReset()
    .mockImplementation(async (_file, [command], options) =>
      command === '--start-server'
        ? ''
        : stats(options.env?.SCCACHE_DIR || join(home, 'custom-cache'), options.env?.SCCACHE_SERVER_PORT !== '0'),
    );
  setExecutor({ ...getExecutor(), findExecutable: find, runFileQuietAsync: exec });
});

afterEach(() => {
  resetExecutor();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const received = async (value: NodeJS.ProcessEnv) => value;

test('missing sccache leaves Cargo unchanged and only resolves it on the runner PATH', async () => {
  find.mockReturnValue(null);
  expect(await withSccache(cwd, env, received)).toEqual(env);
  expect(find).toHaveBeenCalledWith('sccache', { cwd, env });
  expect(exec).not.toHaveBeenCalled();
});

test.each([
  'RUSTC_WRAPPER',
  'CARGO_BUILD_RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER',
])('an empty %s still opts out', async (key) => {
  const explicit = { ...env, [key]: '' };
  expect(await withSccache(cwd, explicit, received)).toEqual(explicit);
  expect(find).not.toHaveBeenCalled();
});

test.each([
  ['repo/.cargo/config.toml', '[build]\nrustc-wrapper = ""'],
  ['cargo/config', 'build."rustc-wrapper" = "wrapper"'],
  ['repo/crate/.cargo/config.toml', '[env]\nRUSTC_WRAPPER = { value = "wrapper", force = true }'],
] as const)('Cargo settings in %s win', async (file, config) => {
  write(file, config);
  expect(await withSccache(cwd, env, received)).toEqual(env);
  expect(exec).not.toHaveBeenCalled();
});

test('follows Cargo includes relative to the declaring config, without looping', async () => {
  write('repo/.cargo/config.toml', 'include = ["loop.toml", { path = "wrapper.toml", optional = true }]');
  write('repo/.cargo/loop.toml', 'include = "config.toml"');
  write('repo/.cargo/wrapper.toml', '[build]\nrustc-wrapper = "wrapper"');
  expect(await withSccache(cwd, env, received)).toEqual(env);
  expect(exec).not.toHaveBeenCalled();
});

test('prefers Cargo legacy config over its unused TOML neighbor', async () => {
  write('repo/.cargo/config.toml', '[build]\nrustc-wrapper = "wrapper"');
  write('repo/.cargo/config', '[build]\njobs = 2');
  expect(await withSccache(cwd, env, received)).toMatchObject({ RUSTC_WRAPPER: bin });
});

test.each([
  { SCCACHE_DIR: '' },
  { SCCACHE_CONF: '/tmp/custom-sccache.toml' },
  { SCCACHE_BUCKET: 'bucket' },
  { SCCACHE_REDIS_ENDPOINT: 'redis://server' },
  { SCCACHE_REDIS: 'redis://server', SCCACHE_SERVER_PORT: '4567' },
  { SCCACHE_COS_BUCKET: 'cos-bucket' },
  { SCCACHE_MULTILEVEL_CHAIN: 'disk,s3' },
])('preserves explicit sccache storage and endpoint configuration (%j)', async (custom) => {
  const configured = await withSccache(cwd, { ...env, ...custom }, received);
  expect(configured).toEqual({ ...env, ...custom, CARGO_INCREMENTAL: '0', RUSTC_WRAPPER: bin });
});

test.each([undefined, '4567'])('does not reuse another project cache at port %s', async (port) => {
  const firstDir = join(home, 'cache-one');
  const secondDir = join(home, 'cache-two');
  const secondProject = join(home, 'second-project');
  write('second-project/.cargo/config.toml', `[env]\nSCCACHE_DIR = ${JSON.stringify(secondDir)}\n`);
  const endpoint = port ? { SCCACHE_SERVER_PORT: port } : {};
  const first = { ...env, ...endpoint, SCCACHE_DIR: firstDir };
  const second = { ...env, ...endpoint };
  let daemonDir: string | undefined;
  exec.mockImplementation(async (_file, [command], options) => {
    const dir = options.env?.SCCACHE_DIR ?? '';
    if (command === '--start-server') {
      if (daemonDir) return null;
      daemonDir = dir;
      return '';
    }
    return stats(daemonDir ?? dir, daemonDir !== undefined);
  });
  expect(await withSccache(cwd, first, received)).toMatchObject({ RUSTC_WRAPPER: bin });
  expect(await withSccache(secondProject, second, received)).toEqual(second);
  expect(await withSccache(cwd, first, received)).toMatchObject({ RUSTC_WRAPPER: bin });
  expect(exec.mock.calls.filter(([, [command]]) => command === '--start-server')).toHaveLength(1);
});

test('skips automatic wrapping when CARGO_INCREMENTAL is enabled without SCCACHE_ALLOW_INCREMENTAL', async () => {
  const incremental = { ...env, CARGO_INCREMENTAL: '1' };
  expect(await withSccache(cwd, incremental, received)).toEqual(incremental);
  expect(find).not.toHaveBeenCalled();

  const truthyNonNumeric = { ...env, CARGO_INCREMENTAL: '1', SCCACHE_ALLOW_INCREMENTAL: 'true' };
  expect(await withSccache(cwd, truthyNonNumeric, received)).toEqual(truthyNonNumeric);

  const paddedAllow = { ...env, CARGO_INCREMENTAL: '1', SCCACHE_ALLOW_INCREMENTAL: ' 1 ' };
  expect(await withSccache(cwd, paddedAllow, received)).toEqual(paddedAllow);

  const allowedOne = { ...env, CARGO_INCREMENTAL: '1', SCCACHE_ALLOW_INCREMENTAL: '1' };
  expect(await withSccache(cwd, allowedOne, received)).toMatchObject({ CARGO_INCREMENTAL: '1', RUSTC_WRAPPER: bin });

  const allowedCache = { ...env, CARGO_INCREMENTAL: '1', SCCACHE_ALLOW_INCREMENTAL: 'cache' };
  expect(await withSccache(cwd, allowedCache, received)).toMatchObject({ CARGO_INCREMENTAL: '1', RUSTC_WRAPPER: bin });

  const allowedImplicit = { ...env, SCCACHE_ALLOW_INCREMENTAL: '1' };
  const allowedImplicitResult = await withSccache(cwd, allowedImplicit, received);
  expect(allowedImplicitResult).toMatchObject({ RUSTC_WRAPPER: bin });
  expect(allowedImplicitResult.CARGO_INCREMENTAL).toBeUndefined();

  const disabled = { ...env, CARGO_INCREMENTAL: '0' };
  expect(await withSccache(cwd, disabled, received)).toMatchObject({ CARGO_INCREMENTAL: '0', RUSTC_WRAPPER: bin });

  const mixedEnvInc = { ...env, CARGO_INCREMENTAL: '0', CARGO_BUILD_INCREMENTAL: '1' };
  expect(await withSccache(cwd, mixedEnvInc, received)).toEqual(mixedEnvInc);

  const mixedConfigIncDir = join(cwd, 'cargo-mixed-env-inc');
  mkdirSync(join(mixedConfigIncDir, '.cargo'), { recursive: true });
  writeFileSync(join(mixedConfigIncDir, '.cargo', 'config.toml'), '[env]\nCARGO_BUILD_INCREMENTAL = "1"\n');
  const mixedConfigEnv = { ...env, CARGO_INCREMENTAL: '0' };
  expect(await withSccache(mixedConfigIncDir, mixedConfigEnv, received)).toEqual(mixedConfigEnv);

  // Child-only [env] CARGO_INCREMENTAL = "0" does not affect invoking Cargo, so Stim still disables default incremental.
  const childOnlyOffDir = join(cwd, 'cargo-child-only-inc-off');
  mkdirSync(join(childOnlyOffDir, '.cargo'), { recursive: true });
  writeFileSync(join(childOnlyOffDir, '.cargo', 'config.toml'), '[env]\nCARGO_INCREMENTAL = "0"\n');
  expect(await withSccache(childOnlyOffDir, env, received)).toMatchObject({
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: bin,
  });

  const buildTableIncDir = join(cwd, 'cargo-build-table-inc');
  mkdirSync(join(buildTableIncDir, '.cargo'), { recursive: true });
  writeFileSync(join(buildTableIncDir, '.cargo', 'config.toml'), '[build]\nincremental = true\n');
  expect(await withSccache(buildTableIncDir, env, received)).toEqual(env);
  expect(await withSccache(buildTableIncDir, { ...env, CARGO_INCREMENTAL: '0' }, received)).toMatchObject({
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: bin,
  });

  const buildTableDisabledDir = join(cwd, 'cargo-build-table-inc-off');
  mkdirSync(join(buildTableDisabledDir, '.cargo'), { recursive: true });
  writeFileSync(join(buildTableDisabledDir, '.cargo', 'config.toml'), '[build]\nincremental = false\n');
  const buildTableDisabledResult = await withSccache(buildTableDisabledDir, env, received);
  expect(buildTableDisabledResult).toMatchObject({ RUSTC_WRAPPER: bin });
  expect(buildTableDisabledResult.CARGO_INCREMENTAL).toBeUndefined();

  const projectDir = join(cwd, 'cargo-inc-config');
  mkdirSync(join(projectDir, '.cargo'), { recursive: true });
  writeFileSync(join(projectDir, '.cargo', 'config.toml'), '[env]\nCARGO_INCREMENTAL = "1"\n');
  expect(await withSccache(projectDir, env, received)).toEqual(env);
  expect(await withSccache(projectDir, { ...env, CARGO_INCREMENTAL: '0' }, received)).toMatchObject({
    RUSTC_WRAPPER: bin,
  });

  const buildIncDir = join(cwd, 'cargo-build-inc-config');
  mkdirSync(join(buildIncDir, '.cargo'), { recursive: true });
  writeFileSync(join(buildIncDir, '.cargo', 'config.toml'), '[env]\nCARGO_BUILD_INCREMENTAL = "1"\n');
  expect(await withSccache(buildIncDir, env, received)).toEqual(env);

  const includeOrderDir = join(cwd, 'cargo-include-order');
  mkdirSync(join(includeOrderDir, '.cargo'), { recursive: true });
  writeFileSync(join(includeOrderDir, '.cargo', 'first.toml'), '[env]\nCARGO_INCREMENTAL = "0"\n');
  writeFileSync(join(includeOrderDir, '.cargo', 'second.toml'), '[env]\nCARGO_INCREMENTAL = "1"\n');
  writeFileSync(join(includeOrderDir, '.cargo', 'config.toml'), 'include = ["first.toml", "second.toml"]\n');
  expect(await withSccache(includeOrderDir, env, received)).toEqual(env);

  const configStorageDir = join(cwd, 'cargo-sccache-dir');
  mkdirSync(join(configStorageDir, '.cargo'), { recursive: true });
  writeFileSync(join(configStorageDir, '.cargo', 'config.toml'), '[env]\nSCCACHE_DIR = "/custom/sccache"\n');
  exec.mockClear();
  exec.mockResolvedValueOnce(JSON.stringify({ stats: { compile_requests: 0 }, effective_cache_mode: null }));
  expect(await withSccache(configStorageDir, env, received)).toEqual({
    ...env,
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: bin,
  });
  expect(exec).toHaveBeenNthCalledWith(
    2,
    bin,
    ['--start-server'],
    expect.objectContaining({
      env: expect.objectContaining({ SCCACHE_DIR: '/custom/sccache', RUSTC_WRAPPER: bin }),
    }),
  );

  // Nearest project config must win over parent config even when CARGO_HOME has no config file.
  const parentCfgDir = join(cwd, 'parent-precedence');
  const childCfgDir = join(parentCfgDir, 'child');
  mkdirSync(join(parentCfgDir, '.cargo'), { recursive: true });
  mkdirSync(join(childCfgDir, '.cargo'), { recursive: true });
  writeFileSync(
    join(parentCfgDir, '.cargo', 'config.toml'),
    '[env]\nCARGO_INCREMENTAL = "1"\nSCCACHE_ALLOW_INCREMENTAL = "1"\n',
  );
  writeFileSync(join(childCfgDir, '.cargo', 'config.toml'), '[env]\nSCCACHE_ALLOW_INCREMENTAL = "0"\n');
  expect(await withSccache(childCfgDir, env, received)).toEqual(env);

  // Cargo merges table fields across config layers (e.g. parent `force = true` + nearer `value = "1"`).
  const mergedForceParent = join(cwd, 'merged-force');
  const mergedForceChild = join(mergedForceParent, 'sub');
  mkdirSync(join(mergedForceParent, '.cargo'), { recursive: true });
  mkdirSync(join(mergedForceChild, '.cargo'), { recursive: true });
  writeFileSync(
    join(mergedForceParent, '.cargo', 'config.toml'),
    '[env]\nCARGO_INCREMENTAL = { value = "0", force = true }\n',
  );
  writeFileSync(join(mergedForceChild, '.cargo', 'config.toml'), '[env]\nCARGO_INCREMENTAL = { value = "1" }\n');
  const ambientDisabled = { ...env, CARGO_INCREMENTAL: '0' };
  expect(await withSccache(mergedForceChild, ambientDisabled, received)).toEqual(ambientDisabled);

  // Cargo resolves `relative = true` relative to the parent of the config file's directory.
  const relProjectDir = join(cwd, 'rel-sccache');
  const relSubdir = join(relProjectDir, 'crates', 'app');
  mkdirSync(join(relProjectDir, '.cargo'), { recursive: true });
  mkdirSync(relSubdir, { recursive: true });
  writeFileSync(
    join(relProjectDir, '.cargo', 'config.toml'),
    '[env]\nSCCACHE_DIR = { value = "rust-cache", relative = true }\n',
  );
  exec.mockClear();
  exec.mockResolvedValueOnce(JSON.stringify({ stats: { compile_requests: 0 }, effective_cache_mode: null }));
  expect(await withSccache(relSubdir, env, received)).toEqual({
    ...env,
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: bin,
  });
  expect(exec).toHaveBeenNthCalledWith(
    2,
    bin,
    ['--start-server'],
    expect.objectContaining({
      env: expect.objectContaining({
        SCCACHE_DIR: join(relProjectDir, 'rust-cache'),
        RUSTC_WRAPPER: bin,
      }),
    }),
  );

  // Relative Cargo [env] paths must preserve `..` segments for OS symlink traversal (like Rust Path::join),
  // and daemon bootstrap must forward non-SCCACHE_* Cargo [env] values such as forced AWS_PROFILE.
  const symProjectDir = join(cwd, 'rel-symlink-sccache');
  mkdirSync(join(symProjectDir, '.cargo'), { recursive: true });
  writeFileSync(
    join(symProjectDir, '.cargo', 'config.toml'),
    '[env]\nSCCACHE_DIR = { value = "volume/../cache", relative = true }\nAWS_PROFILE = { value = "project-cache", force = true }\n',
  );
  exec.mockClear();
  exec.mockResolvedValueOnce(JSON.stringify({ stats: { compile_requests: 0 }, effective_cache_mode: null }));
  const ambientProfile = { ...env, AWS_PROFILE: 'ambient-default' };
  expect(await withSccache(symProjectDir, ambientProfile, received)).toEqual({
    ...ambientProfile,
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: bin,
  });
  expect(exec).toHaveBeenNthCalledWith(
    2,
    bin,
    ['--start-server'],
    expect.objectContaining({
      env: expect.objectContaining({
        SCCACHE_DIR: `${symProjectDir}${process.platform === 'win32' ? '\\' : '/'}volume/../cache`,
        AWS_PROFILE: 'project-cache',
        RUSTC_WRAPPER: bin,
      }),
    }),
  );

  // Respect sccache's own standard config file instead of overriding it with Stim's SCCACHE_DIR.
  const customHome = join(cwd, 'sccache-std-config-home');
  const stdConfigPath =
    process.platform === 'darwin'
      ? join(customHome, 'Library', 'Application Support', 'Mozilla.sccache', 'config')
      : process.platform === 'win32'
        ? join(customHome, 'AppData', 'Roaming', 'Mozilla', 'sccache', 'config', 'config')
        : join(customHome, '.config', 'sccache', 'config');
  mkdirSync(join(stdConfigPath, '..'), { recursive: true });
  writeFileSync(stdConfigPath, '[cache.disk]\ndir = "/user/sccache"\n');
  const stdConfigEnv = {
    ...env,
    HOME: customHome,
    USERPROFILE: customHome,
    APPDATA: join(customHome, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(customHome, '.config'),
  };
  expect(await withSccache(cwd, stdConfigEnv, received)).toEqual({
    ...stdConfigEnv,
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: bin,
  });
});

test('a cold daemon starts without the runner group or pipes and prevents cleanup during the run', async () => {
  exec.mockResolvedValueOnce(JSON.stringify({ stats: { compile_requests: 0 }, effective_cache_mode: null }));
  const cache = sharedSccache();
  const result = await withSccache(cwd, env, async (configured) => {
    expect(claimForEmptying(cache)).toEqual(expect.stringContaining('may be using it'));
    return configured;
  });
  const empty = claimForEmptying(cache);
  expect(typeof empty).toBe('object');
  if (typeof empty !== 'string') releaseClaim(empty);
  expect(result).toMatchObject({ RUSTC_WRAPPER: bin, SCCACHE_DIR: cache });
  expect(exec).toHaveBeenNthCalledWith(2, bin, ['--start-server'], {
    cwd,
    env: result,
    inheritEnv: false,
    context: undefined,
    signal: undefined,
    timeoutMs: expect.any(Number),
    detachedSilent: true,
  });
});

test.each([true, false])('reuses the daemon that won startup only if storage matches (%s)', async (matches) => {
  const cache = sharedSccache();
  exec
    .mockResolvedValueOnce(stats(cache, false))
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(stats(matches ? cache : join(home, 'other-cache')));
  const result = await withSccache(cwd, env, received);
  expect(result.RUSTC_WRAPPER).toBe(matches ? bin : undefined);
});

test('the shared cache reuses crates between worktrees, except where the caller set the option', async () => {
  write('repo/.cargo/config.toml', '[env]\nSCCACHE_BASEDIRS_GIT_ROOT = "false"\n');
  const opted = await withSccache(cwd, { ...env, SCCACHE_CACHE_PROC_MACROS: '0' }, received);
  expect(opted).toMatchObject({ RUSTC_WRAPPER: bin, SCCACHE_CACHE_PROC_MACROS: '0' });
  expect(opted.SCCACHE_BASEDIRS_GIT_ROOT).toBeUndefined();
  rmSync(join(home, 'repo/.cargo'), { recursive: true });
  expect(await withSccache(cwd, env, received)).toMatchObject({
    SCCACHE_BASEDIRS_GIT_ROOT: 'true',
    SCCACHE_CACHE_PROC_MACROS: '1',
  });
});

test.each([
  ['sccache 0.21.0\n', 'sccache-outdated'],
  ['sccache 0.23.0\n', undefined],
  ['sccache 1.0.0\n', undefined],
  [null, undefined],
])('doctor judges the version %j', async (printed, code) => {
  exec.mockResolvedValue(printed);
  expect((await sccacheFinding(cwd, env))?.code).toBe(code);
});

test('checks the requested storage when it comes from sccache configuration', async () => {
  const configured = { ...env, SCCACHE_CONF: join(home, 'custom.toml'), SCCACHE_SERVER_UDS: join(home, 'custom.sock') };
  exec.mockImplementation(async (_file, [command], options) => {
    expect(command).toBe('--show-stats');
    return options.env?.SCCACHE_SERVER_UDS
      ? stats(join(home, 'other-cache'))
      : stats(join(home, 'custom-cache'), false);
  });
  expect(await withSccache(cwd, configured, received)).toEqual(configured);
});

test('falls back to plain Cargo on a startup failure even when stats succeeds', async () => {
  const emptyStats = JSON.stringify({ stats: { compile_requests: 0 }, effective_cache_mode: null });
  exec.mockResolvedValueOnce(emptyStats).mockResolvedValueOnce(null).mockResolvedValueOnce(emptyStats);
  expect(await withSccache(cwd, env, received)).toEqual(env);
});

test('positive legacy statistics prove a pre-existing server answered', async () => {
  exec.mockResolvedValue(
    JSON.stringify({
      stats: { compile_requests: 1 },
      cache_location: `Local disk: ${JSON.stringify(sharedSccache())}`,
    }),
  );
  expect(await withSccache(cwd, env, received)).toMatchObject({ RUSTC_WRAPPER: bin });
  expect(exec).toHaveBeenCalledTimes(1);
});

test('does not turn a user-configured foreground server into a daemon', async () => {
  const foreground = { ...env, SCCACHE_NO_DAEMON: '1' };
  expect(await withSccache(cwd, foreground, received)).toEqual(foreground);
  expect(exec).not.toHaveBeenCalled();
});

test('does not start sccache or set a wrapper when Cargo config requests foreground mode', async () => {
  write('repo/.cargo/config.toml', '[env]\nSCCACHE_NO_DAEMON = "1"\n');
  expect(await withSccache(cwd, env, received)).toEqual(env);
  expect(exec).not.toHaveBeenCalled();
});

test('honors the effective foreground setting from layered Cargo config', async () => {
  write('repo/.cargo/config.toml', '[env]\nSCCACHE_NO_DAEMON = { value = "0", force = true }\n');
  write('repo/crate/.cargo/config.toml', '[env]\nSCCACHE_NO_DAEMON = { value = "1" }\n');
  const ambient = { ...env, SCCACHE_NO_DAEMON: '0' };
  expect(await withSccache(cwd, ambient, received)).toEqual(ambient);
  expect(exec).not.toHaveBeenCalled();
});

test.skipIf(process.platform !== 'darwin')('preserves storage from the macOS sccache Preferences config', async () => {
  write('Library/Preferences/Mozilla.sccache/config', '[cache.disk]\ndir = "/user/sccache"\n');
  const customHome = { ...env, HOME: home };
  expect(await withSccache(cwd, customHome, received)).toEqual({
    ...customHome,
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: bin,
  });
  expect(exec).toHaveBeenCalledWith(
    bin,
    ['--show-stats', '--stats-format=json'],
    expect.objectContaining({ env: { ...customHome, CARGO_INCREMENTAL: '0', RUSTC_WRAPPER: bin } }),
  );
});
