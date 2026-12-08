import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { toolchainReport } from '../commands/doctor.ts';
import { nodePinBuildWarning, unmetNodePin, withProjectNode } from '../stimd/metro/project-node.ts';

describe('project Node pins', () => {
  let dir: string;
  let app: string;
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const nvm = (version: string) => {
    const bin = join(dir, 'home', '.nvm', 'versions', 'node', version, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'node'), '');
    return bin;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stim-project-node-'));
    app = join(dir, 'repo', 'apps', 'mobile');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, 'repo', '.nvmrc'), '1.2.0\n');
    process.env.HOME = process.env.USERPROFILE = join(dir, 'home');
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const top = () => join(dir, 'repo');

  it('puts the newest same-major install not older than an uninstalled pin first, unless PATH already fits it', () => {
    nvm('v1.1.0');
    const bin = nvm('v1.3.0');
    const env = { PATH: '/usr/bin' };
    const switched = withProjectNode(app, env, { top: top(), nodeVersion: () => '2.0.0' });
    expect(switched.env.PATH).toBe([bin, '/usr/bin'].join(delimiter));
    expect(switched.pinned).toMatchObject({ version: '1.3.0', match: 'major' });
    expect(withProjectNode(app, env, { top: top(), nodeVersion: () => '1.4.0' })).toEqual({ env, pinned: null });
    expect(withProjectNode(app, env, { top: top(), nodeVersion: () => '1.1.5' }).env.PATH).toBe(
      [bin, '/usr/bin'].join(delimiter),
    );
  });

  it("checks an lts pin through nvm's aliases, and says when it cannot resolve one", () => {
    writeFileSync(join(dir, 'repo', '.nvmrc'), 'lts/jod\n');
    expect(unmetNodePin(app, {}, { top: top(), nodeVersion: () => '1.5.0' })).toBe(
      "Stim cannot resolve .nvmrc lts/jod through nvm's aliases, so Node 1.5.0 on PATH ran.",
    );
    mkdirSync(join(dir, 'home', '.nvm', 'alias', 'lts'), { recursive: true });
    writeFileSync(join(dir, 'home', '.nvm', 'alias', 'lts', 'jod'), '1\n');
    expect(unmetNodePin(app, {}, { top: top(), nodeVersion: () => '1.5.0' })).toBeNull();
  });

  it('warns a native build when PATH has another Node than the installed exact pin that can run Stim', () => {
    const env = { PATH: '/usr/bin' };
    const warn = (current: string | null) => nodePinBuildWarning(app, env, { top: top(), nodeVersion: () => current });
    writeFileSync(join(dir, 'repo', '.nvmrc'), '30.2.0\n');
    nvm('v30.3.0');
    expect(warn('29.0.0')).toBeNull();
    const bin = nvm('v30.2.0');
    expect(warn('30.2.0')).toBeNull();
    expect(warn(null)).toBeNull();
    expect(warn('31.0.0')).toContain('Node 31.0.0 on PATH is not Node 30.2.0, which .nvmrc 30.2.0 selects');
    expect(warn('29.0.0')).toContain(`put ${bin} first on PATH (for example \`nvm use 30.2.0\`)`);
    writeFileSync(join(dir, 'repo', '.nvmrc'), '1.2.0\n');
    nvm('v1.2.0');
    expect(warn('29.0.0')).toBeNull();
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'gives no warning, instead of failing the build, when a version store cannot be read',
    () => {
      writeFileSync(join(dir, 'repo', '.nvmrc'), '30.2.0\n');
      nvm('v30.2.0');
      const locked = dirname(nvm('v30.1.0'));
      chmodSync(locked, 0);
      try {
        expect(nodePinBuildWarning(app, { PATH: '/usr/bin' }, { top: top(), nodeVersion: () => '29.0.0' })).toBeNull();
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it('reads the PATH Node without a NODE_OPTIONS preload that would break the probe', () => {
    writeFileSync(join(dir, 'repo', '.nvmrc'), '30.2.0\n');
    nvm('v30.2.0');
    vi.stubEnv('NODE_OPTIONS', `--require ${join(dir, 'missing-preload.cjs')}`);
    onTestFinished(() => void vi.unstubAllEnvs());
    const env = { PATH: dirname(process.execPath), NODE_OPTIONS: process.env.NODE_OPTIONS };
    expect(nodePinBuildWarning(app, env, { top: top() })).toContain('on PATH is not Node 30.2.0');
  });

  it("doctor reports the pin in a monorepo's repository root that Metro and the fingerprint use", () => {
    mkdirSync(join(top(), '.git'));
    const bin = nvm('v1.2.0');
    expect(toolchainReport(app, {}).projectNode).toEqual({
      pin: '.nvmrc',
      spec: '1.2.0',
      bin,
      version: '1.2.0',
      match: 'exact',
    });
  });
});
