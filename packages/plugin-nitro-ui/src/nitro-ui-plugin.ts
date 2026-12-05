import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProjectPluginFinding, ProjectPluginHost, ProjectPluginIos, ProjectPluginTargets } from 'stim/plugin';

// nitro-ui-cli 0.3.0 builds into this DerivedData folder (buildIOS.ts), so a build here reuses the CLI's own.
const DERIVED_DATA = join('.nitro', 'build');
const CONFIGURATIONS = ['Debug', 'Release'];
// Each member call, with every host.exec it awaits, has Stim's 30-second member limit.
const PREPARE_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 5_000;
const SETTINGS_TIMEOUT_MS = 25_000;
const REASON_LENGTH = 300;
const MIN_XCODE = 27;
const JSONC_BUN = [1, 3, 6];
const BUN_INSTALL = 'curl -fsSL https://bun.sh/install | bash';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

/** The `ios` block of the app's `app.json`, with nitro-ui-cli's defaults (appConfig.ts). */
function iosConfig(root: string): { project: string; scheme: string; target: string | null } {
  let ios: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'));
    ios = isObject(parsed) ? parsed.ios : undefined;
  } catch {}
  const text = (key: string) => (isObject(ios) && typeof ios[key] === 'string' && ios[key] !== '' ? ios[key] : null);
  return {
    project: resolve(root, text('project') ?? 'ios/NitroUI.xcodeproj'),
    scheme: text('scheme') ?? 'NitroUI',
    target: text('target'),
  };
}

/**
 * The first `name` in an absolute folder of `PATH`, or null. A relative entry is skipped, so a program in the project,
 * the working folder of `host.exec`, never runs.
 */
function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function nitroCli(root: string): string | null {
  try {
    const manifest = createRequire(join(root, 'package.json')).resolve('nitro-ui-cli/package.json');
    const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    const bin = isObject(parsed) && isObject(parsed.bin) ? parsed.bin['nitro-ui'] : undefined;
    return typeof bin === 'string' ? join(dirname(manifest), bin) : null;
  } catch {
    return null;
  }
}

/**
 * The Bun version at `bun`, and whether it has `Bun.JSONC`, which nitro-ui-cli 0.3.0's `prepare` calls and Bun releases
 * before 1.3.6 lack ("undefined is not an object (evaluating 'Bun.JSONC.parse')"). Null when it does not run. Only
 * `--version` runs: any other Bun invocation reads the project's bunfig.toml and runs its `preload` scripts.
 */
async function bunVersion(host: ProjectPluginHost, bun: string): Promise<{ version: string; jsonc: boolean } | null> {
  try {
    const ran = await host.exec(bun, ['--version'], { timeoutMs: PROBE_TIMEOUT_MS });
    const version = ran.code === 0 ? ran.stdout.trim() : '';
    const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
    if (!parts) return null;
    const differs = parts.findIndex((part, index) => part !== JSONC_BUN[index]);
    return { version, jsonc: differs === -1 || (parts[differs] ?? 0) > (JSONC_BUN[differs] ?? 0) };
  } catch {
    host.signal.throwIfAborted();
    return null;
  }
}

/**
 * Runs `nitro-ui prepare`, which writes `.nitro/` with this checkout's absolute paths and records the Bun it ran with
 * for the Xcode build phase that bundles the JavaScript. Throws with the reason in its first line when it fails.
 */
async function prepare(host: ProjectPluginHost, env: NodeJS.ProcessEnv): Promise<void> {
  const cli = nitroCli(host.root);
  if (!cli) throw new Error(`nitro-ui-cli is not installed in ${host.root}; run bun install there`);
  const bun = onPath('bun', env);
  if (!bun) throw new Error(`nitro-ui prepare needs Bun, and no bun is on PATH; install it with ${BUN_INSTALL}`);
  let ran;
  try {
    ran = await host.exec(bun, [cli, 'prepare'], { timeoutMs: PREPARE_TIMEOUT_MS });
  } catch (error) {
    host.signal.throwIfAborted();
    throw new Error(`nitro-ui prepare with ${bun} failed: ${firstLine(error)}`, { cause: error });
  }
  if (ran.code === 0) return;
  const said =
    (ran.stderr.trim() || ran.stdout.trim()).replace(/\s+/g, ' ').slice(0, REASON_LENGTH) ||
    `it exited with ${ran.code ?? 'a signal'}`;
  const found = await bunVersion(host, bun);
  const fix =
    found && !found.jsonc
      ? `this Bun has no Bun.JSONC; install a newer one with ${BUN_INSTALL} and put it first on PATH`
      : 'stim doctor --platform ios checks the setup';
  throw new Error(
    `nitro-ui prepare with Bun ${found?.version ?? '(version unknown)'} at ${bun} failed: ${said}; ${fix}`,
  );
}

function bundleId(project: string): string | null {
  let pbxproj;
  try {
    pbxproj = readFileSync(join(project, 'project.pbxproj'), 'utf8');
  } catch {
    return null;
  }
  const ids = new Set(
    [...pbxproj.matchAll(/^\s*PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]+)"?;/gm)].map((match) => match[1] ?? ''),
  );
  const [id] = ids;
  return ids.size === 1 && id && !id.includes('$') ? id : null;
}

/**
 * The app the build made, read from Xcode's build settings for the build's own arguments as nitro-ui-cli 0.3.0 does
 * (buildIOS.ts): the scheme's one application target, or the `ios.target` app.json names.
 */
async function builtApp(
  host: ProjectPluginHost,
  xcodebuild: string,
  args: readonly string[],
  target: string | null,
): Promise<string> {
  let ran;
  try {
    ran = await host.exec(xcodebuild, [...args, '-showBuildSettings', '-json', '-quiet'], {
      timeoutMs: SETTINGS_TIMEOUT_MS,
    });
  } catch (error) {
    host.signal.throwIfAborted();
    throw new Error(`xcodebuild -showBuildSettings failed: ${firstLine(error)}`, { cause: error });
  }
  if (ran.code !== 0) throw new Error(`xcodebuild -showBuildSettings exited with ${ran.code ?? 'a signal'}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(ran.stdout);
  } catch {
    throw new Error('xcodebuild -showBuildSettings printed no JSON');
  }
  const apps = (Array.isArray(parsed) ? parsed : []).flatMap((entry: unknown) => {
    const settings = isObject(entry) && isObject(entry.buildSettings) ? entry.buildSettings : null;
    const dir = settings?.TARGET_BUILD_DIR;
    const name = settings?.FULL_PRODUCT_NAME;
    return settings?.PRODUCT_TYPE === 'com.apple.product-type.application' &&
      (target === null || (isObject(entry) && entry.target === target)) &&
      typeof dir === 'string' &&
      typeof name === 'string'
      ? [join(dir, name)]
      : [];
  });
  const [app] = apps;
  if (apps.length !== 1 || !app)
    throw new Error(
      `the scheme builds ${apps.length} application targets${target ? ` named ${target}` : ''}; set ios.target in app.json to the one to launch`,
    );
  if (!existsSync(app)) throw new Error(`xcodebuild reported ${app}, which does not exist`);
  return app;
}

function nitroIos(host: ProjectPluginHost): ProjectPluginIos {
  let built: { xcodebuild: string; args: string[]; target: string | null } | null = null;
  return {
    buildTool: 'xcodebuild',
    configurationProblem(scheme, configuration) {
      const { scheme: own } = iosConfig(host.root);
      if ((scheme === undefined || scheme === own) && (!configuration || CONFIGURATIONS.includes(configuration)))
        return null;
      return {
        message: `A NitroUI app builds the scheme app.json names (${own}) in the Debug or Release configuration.`,
        remedy:
          'Drop --scheme and --configuration, or pass Debug or Release; unset the ios.scheme and ios.configuration settings with stim settings unset when they hold other values.',
      };
    },
    bundleId: (root) => bundleId(iosConfig(root).project),
    async build({ root, configuration, simulator, arch, env }) {
      const xcodebuild = onPath('xcodebuild', env);
      if (!xcodebuild) throw new Error('no xcodebuild is on PATH; install Xcode');
      await prepare(host, env);
      const { project, scheme, target } = iosConfig(root);
      const args = [
        '-project',
        project,
        '-scheme',
        scheme,
        '-configuration',
        configuration ?? 'Debug',
        '-destination',
        simulator ? `platform=iOS Simulator,id=${simulator}` : 'generic/platform=iOS Simulator',
        '-derivedDataPath',
        join(root, DERIVED_DATA),
        'CODE_SIGNING_ALLOWED=NO',
        // Xcode builds every architecture for a generic destination and, without ONLY_ACTIVE_ARCH, in Release.
        ...(arch === 'all' ? [] : [`ARCHS=${arch}`, 'ONLY_ACTIVE_ARCH=YES']),
      ];
      built = { xcodebuild, args, target };
      return { argv: [xcodebuild, ...args, 'build'], env };
    },
    async result({ lines, exitCode, error }) {
      if (error) return { app: null, diagnostics: [`could not run xcodebuild: ${error}`] };
      if (exitCode !== 0) {
        const errors = lines.filter((line) => /^\S.*: error: |^error: /.test(line)).map((line) => line.trim());
        return { app: null, diagnostics: errors.length ? errors : lines.slice(-1) };
      }
      if (!built) return { app: null, diagnostics: [] };
      try {
        return { app: await builtApp(host, built.xcodebuild, built.args, built.target), diagnostics: [] };
      } catch (problem) {
        return { app: null, diagnostics: [firstLine(problem)] };
      }
    },
    doctor: async () => [
      ...(await xcodeProblem(host)),
      {
        level: 'note',
        title: 'NitroUI application',
        detail:
          'stim ios runs nitro-ui prepare with the first bun on PATH, then xcodebuild on the workspace simulator into .nitro/build, as nitro-ui ios does, and launches the app without a dev server.',
        fix: null,
      },
    ],
  };
}

/** A finding when the selected Xcode is older than 27, which NitroUI 0.3.0 needs for its Swift tools 6.4 packages. */
async function xcodeProblem(host: ProjectPluginHost): Promise<ProjectPluginFinding[]> {
  const xcodebuild = onPath('xcodebuild', process.env);
  let version: string | undefined;
  try {
    const ran = xcodebuild ? await host.exec(xcodebuild, ['-version'], { timeoutMs: PROBE_TIMEOUT_MS }) : null;
    version = ran?.code === 0 ? /^Xcode (\d+(?:\.\d+)*)/m.exec(ran.stdout)?.[1] : undefined;
  } catch {
    host.signal.throwIfAborted();
  }
  if (version && Number(version.split('.')[0]) >= MIN_XCODE) return [];
  return [
    {
      code: 'nitro-ui-xcode',
      level: 'cost',
      title: `NitroUI needs Xcode ${MIN_XCODE} or newer`,
      detail: version
        ? `The selected Xcode is ${version}; NitroUI's Swift packages declare Swift tools 6.4.`
        : 'xcodebuild -version did not report an Xcode version.',
      fix: `Install Xcode ${MIN_XCODE} and select it with sudo xcode-select -s /Applications/Xcode.app`,
    },
  ];
}

async function nitroDoctor(host: ProjectPluginHost): Promise<ProjectPluginFinding[]> {
  if (process.platform !== 'darwin') return [];
  const findings: ProjectPluginFinding[] = [];
  if (!nitroCli(host.root))
    findings.push({
      code: 'nitro-ui-install',
      level: 'cost',
      title: 'This NitroUI app has no installed nitro-ui-cli',
      detail: 'Stim builds it with nitro-ui prepare from the app dependencies, which are not installed.',
      fix: 'bun install',
    });
  const bun = onPath('bun', process.env);
  const found = bun ? await bunVersion(host, bun) : null;
  if (!bun || !found)
    findings.push({
      code: 'nitro-ui-bun',
      level: 'cost',
      title: 'NitroUI needs Bun on PATH',
      detail: bun
        ? `${bun} does not run.`
        : 'No bun is on PATH; nitro-ui prepare and the Xcode build phase run with it.',
      fix: BUN_INSTALL,
    });
  else if (!found.jsonc)
    findings.push({
      code: 'nitro-ui-bun',
      level: 'cost',
      title: 'The Bun on PATH is too old for NitroUI',
      detail: `Bun ${found.version} at ${bun}, the first on PATH, has no Bun.JSONC, which nitro-ui prepare calls.`,
      fix: `${BUN_INSTALL}, then put ~/.bun/bin before ${dirname(bun)} on PATH`,
    });
  return findings;
}

export function createProjectPlugin(host: ProjectPluginHost): ProjectPluginTargets {
  return { ios: nitroIos(host), doctor: () => nitroDoctor(host) };
}
