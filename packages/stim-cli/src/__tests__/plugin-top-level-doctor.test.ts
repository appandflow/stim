import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { runCli } from '../cli/define-op.ts';
import { doctorOp, readDoctorReport } from '../commands/doctor.ts';
import { analyzeStimVersions } from '../diagnostics/stim-installations.ts';
import type { DoctorContext } from '../diagnostics/doctor.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { deleteCargoTarget } from '../workspace/cargo-target.ts';
import { testContext } from './_context.ts';
import { installFixturePlugin, OUTPUT_MARKER, setFixturePlugin, useOutputPlugin } from './_output-plugin.ts';
import { installPlugin } from './_plugin-fixture.ts';

const fixtureSource = { dir: '' };
vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_plugin-fixture.ts')).knownWithFixture(
    await actual(),
    (await import('./_output-plugin.ts')).OUTPUT_FIXTURE_OUTPUTS,
  ),
);
const plugin = useOutputPlugin(fixtureSource, {
  android: { build: { debug: ['godot', '--export-debug', 'Android', '{output}'], output: 'apk' } },
});

const DAY = 24 * 3_600_000;
let base: string;
let home: string;
let app: string;

function doctorContext(at: string): DoctorContext {
  return { root: at, options: {}, settings: {}, optimizations: null, platforms: [], repoRoot: null };
}

/** A React Native app whose `android/` is a symbolic link to the project; returns the link. */
function appAndroidLink(): string {
  const owner = join(base, 'react-native');
  mkdirSync(owner);
  writeFileSync(join(owner, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
  const link = join(owner, 'android');
  symlinkSync(app, link, 'dir');
  return link;
}

async function doctorFindings(at: string, lexicalStart?: string | null) {
  const findings = [];
  for (const doctor of await projectRegistry.selectDoctor(at, undefined, lexicalStart).load())
    findings.push(...(await doctor.inspect(doctorContext(at))));
  return findings;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-top-level-doctor-')));
  home = join(base, 'home');
  vi.stubEnv('STIM_HOME', home);
  setFixturePlugin(home, true);
  app = join(base, 'app');
  mkdirSync(app);
  writeFileSync(join(app, OUTPUT_MARKER), '');
  const real = getExecutor();
  setExecutor({
    ...real,
    runFileQuietAsync: async (file, args, options) =>
      file === 'ps' && args.includes('pid=,args=')
        ? `${process.pid} node test`
        : file === 'ps' && args.includes('pid=,ppid=')
          ? `${process.pid} 1`
          : real.runFileQuietAsync(file, args, options),
    runFileAsync: async (file, args, options) =>
      file === 'lsof' || file === 'ps' ? '' : real.runFileAsync(file, args, options),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetExecutor();
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')(
  'a known plugin with no iOS target and a module (skipped on win32)',
  () => {
    test.each([
      [
        'installed with stim plugin add, coded',
        () => installPlugin(home, fixtureSource.dir),
        { code: 'fixture-tools' },
      ],
      ['loaded from a directory, without its code', () => fixtureSource.dir, {}],
    ])(
      'stim doctor in its folder reports the top-level doctor of the plugin %s, run in the project without the setup ticket',
      async (_, entry, code) => {
        vi.stubEnv('STIM_ACCESS_TICKET', 'ticket');
        writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: [entry()] }));

        const report = await readDoctorReport(testContext({ projectRoot: app }), 'android', '0.0.0');

        expect(report.findings).toContainEqual({
          ...code,
          level: 'cost',
          title: 'Fixture tools are missing',
          detail: 'no fixture-cli',
          fix: null,
        });
        expect(plugin.calls()).toEqual([`doctor ${app} none`]);
      },
    );

    test.each([
      ['', '  async doctor() {', { title: 'Fixture tools are missing' }],
      [
        ', with a top-level doctor that is not a function, which fails only the doctor',
        "  doctor: 'checked',\n  async unused() {",
        { title: 'A project plugin failed its doctor check', detail: 'its doctor() failed: doctor is not a function' },
      ],
    ])('the whole delete of its declared output goes to its cleanOutput%s', async (_, doctor, finding) => {
      plugin.write(readFileSync(join(fixtureSource.dir, 'plugin.mjs'), 'utf8').replace('  async doctor() {', doctor));
      const target = join(app, 'target');
      for (const part of ['.fingerprint', 'deps']) mkdirSync(join(target, 'debug', part), { recursive: true });
      writeFileSync(join(target, 'debug', 'deps', 'libx.rlib'), 'x');
      mkdirSync(join(target, 'fixture-receipts'));
      const old = new Date(Date.now() - 3 * DAY);
      for (const path of [join(target, 'debug', 'deps', 'libx.rlib'), join(target, 'debug', 'deps')])
        utimesSync(path, old, old);
      for (const path of [
        join(target, 'debug', '.fingerprint'),
        join(target, 'debug'),
        join(target, 'fixture-receipts'),
      ])
        utimesSync(path, old, old);
      utimesSync(target, old, old);

      expect(await deleteCargoTarget(target, { idleMs: DAY })).toMatchObject({ removed: ['debug'], kept: [] });
      expect(readdirSync(target)).toEqual(['fixture-receipts']);
      expect(plugin.calls()).toEqual([
        `cleanOutput ${target} true ${app} none`,
        `cleanOutput ${target} false ${app} none`,
      ]);
      expect(await doctorFindings(app)).toEqual([expect.objectContaining(finding)]);
    });

    test('stim doctor reports the top-level doctor of a plugin that serves only macOS', async () => {
      const manifest = join(fixtureSource.dir, 'package.json');
      const original = readFileSync(manifest, 'utf8');
      onTestFinished(() => writeFileSync(manifest, original));
      const parsed = JSON.parse(original);
      parsed.stimPlugin.project.targets = {
        macos: { build: { debug: ['godot', '--export-debug', 'macOS', '{output}'], output: 'app' } },
      };
      writeFileSync(manifest, JSON.stringify(parsed));
      writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: [installPlugin(home, fixtureSource.dir)] }));

      const report = await readDoctorReport(testContext({ projectRoot: app }), undefined, '0.0.0');

      expect(report.findings).toContainEqual(expect.objectContaining({ title: 'Fixture tools are missing' }));
      expect(plugin.calls()).toEqual([`doctor ${app} none`]);
    });

    test('a sparse findings array from its doctor reports the invalid result in the doctor report', async () => {
      plugin.write(`export const createProjectPlugin = () => ({
  doctor() {
    const found = [];
    found[1] = { level: 'note', title: 'Late', detail: 'checked', fix: null };
    return found;
  },
});
`);

      const report = await readDoctorReport(testContext({ projectRoot: app }), 'android', '0.0.0');
      expect(report.findings).toContainEqual({
        level: 'cost',
        title: 'A project plugin failed its doctor check',
        detail:
          'its doctor() returned [null,{"level":"note","title":"Late","detail":"checked","fix":null}], which is not what it declares',
        fix: null,
      });
      expect(report.findings.every((finding) => typeof finding?.level === 'string')).toBe(true);
    });

    test('no other command, built-in project folder, unverified path, machine-access request or plugin that is off imports it', async () => {
      projectRegistry.findProjectRoot(app);
      projectRegistry.isMobileProject(app);
      projectRegistry.keepsWorkspace(app);
      projectRegistry.detectProject(app, {
        context: { projectPath: app, gitCommonDir: null, repoRoot: null },
        settings: {},
      });
      for (const operation of ['ios', 'android', 'macos', 'dev-server', 'web'] as const)
        projectRegistry.projectProblem(app, operation);
      const android = projectRegistry.selectAndroid(app);
      if (!('load' in android)) throw new Error(android.problem.message);
      await android.load({ context: { projectPath: app, gitCommonDir: null, repoRoot: null }, settings: {} });
      await readDoctorReport(testContext({ projectRoot: app }), undefined, '0.0.0', true);
      expect(await doctorFindings(app, null)).toEqual([]);

      const swift = join(base, 'swift');
      mkdirSync(swift);
      writeFileSync(join(swift, OUTPUT_MARKER), '');
      writeFileSync(join(swift, 'Package.swift'), '');
      expect(projectRegistry.selectDoctor(swift)).toMatchObject({ platforms: ['android'], problem: null });
      expect(await doctorFindings(swift)).toEqual([]);

      setFixturePlugin(home, false);
      await expect(readDoctorReport(testContext({ projectRoot: app }), undefined, '0.0.0')).rejects.toMatchObject({
        code: 'STIM_NO_PROJECT',
      });
      expect(plugin.imported()).toBe(false);

      setFixturePlugin(home, true);
      expect(await doctorFindings(app)).toHaveLength(1);
      expect(plugin.imported()).toBe(true);
    });

    test('an Android doctor imports it neither without verified path evidence nor through an app folder whose android/ links to the project', async () => {
      const link = appAndroidLink();

      for (const lexicalStart of [null, link]) {
        expect(projectRegistry.selectDoctor(app, 'android', lexicalStart)).toMatchObject({
          platforms: ['android'],
          problem: null,
        });
        const report = await readDoctorReport(
          testContext({ projectRoot: app }),
          'android',
          '0.0.0',
          false,
          lexicalStart,
        );
        expect(report.findings).not.toContainEqual(expect.objectContaining({ code: 'fixture-tools' }));
      }
      expect(plugin.imported()).toBe(false);
    });

    test('stim doctor --platform android run from an app folder whose android/ links to the project imports it not', async () => {
      const link = appAndroidLink();
      vi.stubEnv('PWD', link);
      const cwd = process.cwd();
      process.chdir(link);
      const exitCode = process.exitCode;
      onTestFinished(() => {
        process.chdir(cwd);
        process.exitCode = exitCode;
      });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => {
        log.mockRestore();
        error.mockRestore();
      });

      await runCli(
        doctorOp(() => analyzeStimVersions('0.0.0', '/tools/stim', [])),
        ['--platform', 'android', '--json'],
        {
          version: '0.0.0',
        },
      );
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ project: app });
      expect(plugin.imported()).toBe(false);
    });

    test.each([
      ['is turned off', () => setFixturePlugin(home, false)],
      [
        'drops its Android target for macOS',
        () => {
          const manifest = join(fixtureSource.dir, 'package.json');
          const original = readFileSync(manifest, 'utf8');
          onTestFinished(() => writeFileSync(manifest, original));
          const parsed = JSON.parse(original);
          parsed.stimPlugin.project.targets = {
            macos: { build: { debug: ['godot', '--export-debug', 'macOS', '{output}'], output: 'app' } },
          };
          writeFileSync(manifest, JSON.stringify(parsed));
          installFixturePlugin(home);
        },
      ],
    ])(
      'an Android doctor selected before its plugin %s imports nothing and reports that the selection changed',
      async (_, change) => {
        const [doctor] = await projectRegistry.selectDoctor(app, 'android').load();
        change();

        expect(await doctor?.inspect(doctorContext(app))).toEqual([
          expect.objectContaining({
            title: 'The plugin @stim-cli/plugin-fixture cannot load',
            detail: expect.stringContaining('the project selection changed'),
          }),
        ]);
        expect(plugin.imported()).toBe(false);
      },
    );
  },
);
