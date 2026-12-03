import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../cli/define-op.ts';
import { planIos } from '../commands/ios/next-build.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { planAndroid } from '../commands/android/next-build.ts';
import { doctorOp } from '../commands/doctor.ts';
import { analyzeStimVersions } from '../diagnostics/stim-installations.ts';
import { resetExecutor, setExecutor } from '../exec.ts';
import { createProjectRegistry, type ProjectIntegration } from '../integrations/project-registry.ts';
import { projectIntegrations, projectRegistry } from '../integrations/projects.ts';
import { getProject, writeConfigSetting } from '../workspace/config.ts';
import { nativeIosFixture } from './_native-ios-project.ts';
import { nativeAndroidFixture } from './_native-android-project.ts';
import { makeExecutor } from './_factories.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';

let root: string;
let home: string;
let previousExitCode: typeof process.exitCode;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-project-contracts-')));
  home = join(root, 'state');
  process.env.STIM_HOME = home;
  previousExitCode = process.exitCode;
  process.exitCode = undefined;
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'native-tooling' }));
  mkdirSync(join(root, 'Native.xcodeproj'));
  writeFileSync(join(root, 'build.gradle.kts'), 'plugins { id("com.android.application") }');
  writeFileSync(join(root, 'Native.swift'), 'native source v1');
  setExecutor(makeExecutor());
});

afterEach(() => {
  resetExecutor();
  vi.restoreAllMocks();
  process.exitCode = previousExitCode;
  delete process.env.STIM_HOME;
  rmSync(root, { recursive: true, force: true });
});

async function output(action: () => Promise<void>) {
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await action();
  expect(stdout).toHaveBeenCalledTimes(1);
  return JSON.parse(String(stdout.mock.calls[0]![0]));
}

function registryWithoutPlan(platform: 'ios' | 'android') {
  const fixture = platform === 'ios' ? nativeIosFixture : nativeAndroidFixture;
  const provider: ProjectIntegration = {
    ...fixture,
    inspect(path) {
      const match = fixture.inspect(path);
      if (!match) return null;
      return platform === 'ios'
        ? { ...match, ios: async (settings) => ({ ...(await match.ios!(settings)), plan: undefined }) }
        : { ...match, android: async (resolved) => ({ ...(await match.android!(resolved)), plan: undefined }) };
    },
  };
  return createProjectRegistry([
    ...projectIntegrations.filter((integration) => integration.id !== 'native-xcode'),
    provider,
  ]);
}

test.each(['ios', 'android'] as const)(
  '%s refuses an absent planner before any RN fallback or artifact work',
  async (platform) => {
    const registry = registryWithoutPlan(platform);
    const payload = await output(() =>
      platform === 'ios'
        ? planIos(
            { json: true, easProfile: 'development' },
            { ...DEFAULT_DEPS, findProjectRoot: () => root, projectRegistry: registry },
          )
        : planAndroid({ json: true, easProfile: 'development' }, { findRoot: () => root, projectRegistry: registry }),
    );
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toContain('does not provide a read-only build plan');
    expect(payload).not.toHaveProperty('cacheHit');
    expect(process.exitCode).toBe(1);
    expect(existsSync(home)).toBe(false);
  },
);

test('doctor combines shared findings with the selected native platform and records only that platform', async () => {
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ ios: { configuration: 42 } }));
  const nativeDoctor = (platform: 'ios' | 'android'): ProjectIntegration => ({
    id: `native-${platform}`,
    inspect: () => ({
      root: 'candidate',
      application: true,
      platforms: () => [platform],
      validate: (operation) => (operation === platform ? null : undefined),
      doctor: async () => ({
        inspect: () =>
          existsSync(join(root, `${platform}.lock`))
            ? []
            : [
                {
                  level: 'cost',
                  code: `${platform}-lock`,
                  title: 'Native dependencies are unlocked',
                  detail: `Missing ${platform}.lock`,
                  fix: null,
                },
              ],
        inspectAsync: async () => [
          {
            level: 'note',
            code: `${platform}-policy`,
            title: 'Native cache policy',
            detail: 'Local compiler inputs only',
            fix: null,
          },
        ],
      }),
    }),
  });
  const registry = createProjectRegistry([
    ...projectIntegrations.filter((integration) => integration.id !== 'native-xcode'),
    nativeDoctor('ios'),
    nativeDoctor('android'),
  ]);
  const doctor = doctorOp(() => analyzeStimVersions('1.2.3', '/tools/stim', []), 'linux', {
    findProjectRoot: () => root,
    selectDoctor: registry.selectDoctor,
  });
  const payload = await output(async () => {
    await runCli(doctor, ['--platform', 'ios', '--json'], { version: '1.2.3' });
  });
  expect(payload.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ title: 'A setting has the wrong type' }),
      expect.objectContaining({ code: 'ios-lock', level: 'cost' }),
      expect.objectContaining({ code: 'ios-policy' }),
    ]),
  );
  expect(
    payload.findings.some(
      (finding: { code?: string; title: string }) =>
        finding.code === 'not-an-app' ||
        finding.code?.startsWith('android-') ||
        finding.title.includes('iOS runs on a remote Mac or through EAS'),
    ),
  ).toBe(false);
  expect(getProject(root)?.doctorRuns?.ios?.version).toBe('1.2.3');
  expect(getProject(root)?.doctorRuns?.android).toBeUndefined();
  expect(process.exitCode).toBeUndefined();
});

test('doctor in an Exact app notes how stim ios builds and launches it', async () => {
  const exact = join(root, 'shop');
  mkdirSync(exact);
  writeFileSync(join(exact, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' } }));
  writeFileSync(join(exact, 'exact.mjs'), '');
  installKnownPlugin('exact');
  writeConfigSetting({ scope: 'machine' }, 'plugins', ['exact']);
  const doctor = doctorOp(() => analyzeStimVersions('1.2.3', '/tools/stim', []), 'linux', {
    findProjectRoot: () => exact,
    selectDoctor: projectRegistry.selectDoctor,
  });
  const payload = await output(async () => {
    await runCli(doctor, ['--json'], { version: '1.2.3' });
  });
  expect(payload.findings).toContainEqual({
    level: 'note',
    title: 'Exact application',
    detail:
      "stim ios builds with ./exact.mjs ios --no-install (--release for --configuration Release) on the workspace's own simulator, or with no simulator for a hosted one, and launches it without Metro. Run Exact's own commands (test, agent) with EXACT_SIM set to a simulator on this Mac.",
    fix: null,
  });
});
