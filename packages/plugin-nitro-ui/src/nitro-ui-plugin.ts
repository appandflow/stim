import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProjectPluginFinding, ProjectPluginHost, ProjectPluginIos, ProjectPluginTargets } from 'stim/plugin';

// nitro-ui-cli 0.3.0 builds into this DerivedData folder (buildIOS.ts), so a build here reuses the CLI's own.
const DERIVED_DATA = join('.nitro', 'build');
const CONFIGURATIONS = ['Debug', 'Release'];
// The build and doctor calls, with every host.exec they await, share Stim's 30-second member limit.
const PREPARE_TIMEOUT_MS = 25_000;
const PROBE_TIMEOUT_MS = 10_000;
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
 * The first `bun` in an absolute folder of `PATH`, which `bun run ios` would run, or null. A relative entry is skipped,
 * so a `bun` in the project, the working folder of `host.exec`, never runs.
 */
function bunOnPath(env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, 'bun');
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

/** The `nitro-ui` program of the app's installed nitro-ui-cli, or null before an install. */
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
 * The Bun version at `bun`, and whether it has `Bun.JSONC`, which nitro-ui-cli 0.3.0's `prepare` calls and older Bun
 * releases lack ("undefined is not an object (evaluating 'Bun.JSONC.parse')"). Null when it does not run.
 */
async function bunVersion(host: ProjectPluginHost, bun: string): Promise<{ version: string; jsonc: boolean } | null> {
  try {
    const ran = await host.exec(bun, ['-e', 'console.log(Bun.version, typeof Bun.JSONC?.parse)'], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const [version, jsonc] = ran.stdout.trim().split(' ');
    return ran.code === 0 && version ? { version, jsonc: jsonc === 'function' } : null;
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
  const bun = bunOnPath(env);
  if (!bun) throw new Error(`nitro-ui prepare needs Bun, and no bun is on PATH; install it with ${BUN_INSTALL}`);
  let ran;
  try {
    ran = await host.exec(bun, [cli, 'prepare'], { timeoutMs: PREPARE_TIMEOUT_MS });
  } catch (error) {
    host.signal.throwIfAborted();
    throw new Error(`nitro-ui prepare with ${bun} failed: ${firstLine(error)}`, { cause: error });
  }
  if (ran.code === 0) return;
  const said = `${ran.stderr}\n${ran.stdout}`.trim().split('\n').at(0) || `it exited with ${ran.code ?? 'a signal'}`;
  const found = await bunVersion(host, bun);
  throw new Error(`nitro-ui prepare with Bun ${found?.version ?? '(version unknown)'} at ${bun} failed: ${said}`);
}

/** The one bundle id the Xcode project sets, or null when it sets none, several, or one built from a variable. */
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
 * The app the scheme built in `products`: the `ios.target` app when `app.json` names one, else the only app there.
 */
function builtApp(products: string, target: string | null): string | null {
  if (target) return join(products, `${target}.app`);
  let apps;
  try {
    apps = readdirSync(products).filter((name) => name.endsWith('.app'));
  } catch {
    return null;
  }
  return apps.length === 1 && apps[0] ? join(products, apps[0]) : null;
}

function nitroIos(host: ProjectPluginHost): ProjectPluginIos {
  let built: { products: string; target: string | null } | null = null;
  return {
    buildTool: 'xcodebuild',
    configurationProblem(scheme, configuration) {
      const { scheme: own } = iosConfig(host.root);
      if ((scheme === undefined || scheme === own) && (!configuration || CONFIGURATIONS.includes(configuration)))
        return null;
      return {
        message: `A NitroUI app builds the scheme app.json names (${own}) in the Debug or Release configuration.`,
        remedy: 'Drop --scheme, and pass --configuration Debug or Release.',
      };
    },
    bundleId: (root) => bundleId(iosConfig(root).project),
    async build({ root, configuration, simulator, arch, env }) {
      await prepare(host, env);
      const { project, scheme, target } = iosConfig(root);
      const chosen = configuration ?? 'Debug';
      const derivedData = join(root, DERIVED_DATA);
      built = { products: join(derivedData, 'Build', 'Products', `${chosen}-iphonesimulator`), target };
      return {
        argv: [
          '/usr/bin/xcodebuild',
          '-project',
          project,
          '-scheme',
          scheme,
          '-configuration',
          chosen,
          '-destination',
          simulator ? `platform=iOS Simulator,id=${simulator}` : 'generic/platform=iOS Simulator',
          '-derivedDataPath',
          derivedData,
          'CODE_SIGNING_ALLOWED=NO',
          // Xcode builds every architecture for a generic destination and, without ONLY_ACTIVE_ARCH, in Release.
          ...(arch === 'all' ? [] : [`ARCHS=${arch}`, 'ONLY_ACTIVE_ARCH=YES']),
          'build',
        ],
        env,
      };
    },
    result({ lines, exitCode, error }) {
      const ok = !error && exitCode === 0;
      const app = ok && built ? builtApp(built.products, built.target) : null;
      const errors = lines.filter((line) => /^\S.*: error: |^error: /.test(line)).map((line) => line.trim());
      return {
        app,
        diagnostics: [
          ...(error ? [`could not run xcodebuild: ${error}`] : []),
          ...(ok && !app
            ? [
                `xcodebuild built no single app in ${built?.products ?? DERIVED_DATA}; set ios.target in app.json to the app target`,
              ]
            : []),
          ...(errors.length === 0 && !ok && lines.at(-1) ? [lines.at(-1) ?? ''] : errors),
        ],
      };
    },
    doctor: () => [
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

/** What every NitroUI build needs from this machine and checkout: an installed nitro-ui-cli and a Bun that runs it. */
async function nitroDoctor(host: ProjectPluginHost): Promise<ProjectPluginFinding[]> {
  const findings: ProjectPluginFinding[] = [];
  if (!nitroCli(host.root))
    findings.push({
      code: 'nitro-ui-install',
      level: 'cost',
      title: 'This NitroUI app has no installed nitro-ui-cli',
      detail: 'Stim builds it with nitro-ui prepare from the app dependencies, which are not installed.',
      fix: 'bun install',
    });
  const bun = bunOnPath(process.env);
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
