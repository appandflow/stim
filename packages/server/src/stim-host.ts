import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDirLockTransaction } from '@stim-cli/core';
import { isJsonObject, permissionPanes } from '@stim-cli/core/state';
import { compareVersions, ServiceError } from './service-plist.ts';

const FLAVORS = {
  release: { name: 'Stim Host', bundleId: 'dev.stim.host' },
  dev: { name: 'Stim Host Dev', bundleId: 'dev.stim.host.dev' },
};
const SOURCES = fileURLToPath(new URL('./stim-host/', import.meta.url));

export function run(file: string, args: string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, killSignal: 'SIGKILL', encoding: 'utf8', env }, (error, stdout, stderr) => {
      if (error) reject(new ServiceError(`${file} ${args[0]} failed: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });
}

export interface HostApp {
  app: string;
  executable: string;
  name: string;
  bundleId: string;
  replaced: boolean;
  adHoc: boolean;
}

const STALE_TEMPORARY = /^\.Stim Host(?: Dev)?\.app\.(\d+)\.tmp-/;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function infoValue(app: string, key: string): string | null {
  try {
    return new RegExp(`<key>${key}<\\/key>\\s*<string>([^<]*)<\\/string>`).exec(
      readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8'),
    )![1]!;
  } catch {
    return null;
  }
}

const bundleIdOf = (app: string): string | null => infoValue(app, 'CFBundleIdentifier');

interface HostRelease {
  version: string;
  sha256: string;
}

const RELEASE: HostRelease | null = {
  version: '0.2.1',
  sha256: 'c3c6dd21d23e4a610b02c41fa23d1151bc4424568311402793c579d19d2ccf49',
};

const RELEASE_REQUIREMENT =
  'identifier "dev.stim.host" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "R7E8P23K3N"';

async function buildDev(candidate: string, sources: string): Promise<void> {
  try {
    await run('/usr/bin/xcode-select', ['-p'], 5000);
  } catch {
    throw new ServiceError(
      `${FLAVORS.dev.name} is built with Xcode Command Line Tools. Install them with \`xcode-select --install\`, then run \`stim service install\` again.`,
    );
  }
  const contents = join(candidate, 'Contents');
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  const scratch = join(dirname(candidate), 'clang-tmp');
  mkdirSync(scratch, { recursive: true });
  writeFileSync(
    join(contents, 'Info.plist'),
    readFileSync(join(sources, 'Info.plist'), 'utf8')
      .replaceAll(FLAVORS.release.bundleId, FLAVORS.dev.bundleId)
      .replaceAll(FLAVORS.release.name, FLAVORS.dev.name),
  );
  // ld64 output differs with the output file name, which changes the cdhash an ad hoc grant is keyed to.
  await run(
    '/usr/bin/xcrun',
    [
      'clang',
      '-Wall',
      '-Wextra',
      '-O2',
      '-arch',
      'arm64',
      '-arch',
      'x86_64',
      '-mmacosx-version-min=14.0',
      '-framework',
      'ApplicationServices',
      '-framework',
      'CoreGraphics',
      '-framework',
      'Foundation',
      '-framework',
      'ServiceManagement',
      '-o',
      join(contents, 'MacOS', 'stim-host'),
      join(sources, 'stim-host.c'),
      join(sources, 'helper-service.m'),
    ],
    180_000,
    // A universal clang build leaves <output>-<6 hex> directories in TMPDIR; keep them in the install's temporary dir.
    { ...process.env, TMPDIR: scratch },
  );
  await run('/usr/bin/codesign', ['--force', '--sign', '-', candidate], 30_000);
}

/**
 * Checks a downloaded release zip against its pinned SHA-256, unpacks it into `dir` and verifies that the bundle is
 * signed by App & Flow's Developer ID. Resolves to the unpacked `Stim Host.app`.
 */
export async function unpackRelease(zip: Buffer, sha256: string, dir: string): Promise<string> {
  const actual = createHash('sha256').update(zip).digest('hex');
  if (actual !== sha256) {
    throw new ServiceError(
      `The downloaded Stim Host has SHA-256 ${actual}, not the pinned ${sha256}; not installing it.`,
    );
  }
  const archive = join(dir, 'StimHost.zip');
  writeFileSync(archive, zip);
  await run('/usr/bin/ditto', ['-x', '-k', archive, dir], 60_000);
  const app = join(dir, `${FLAVORS.release.name}.app`);
  try {
    await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', `-R=${RELEASE_REQUIREMENT}`, app], 30_000);
  } catch (error) {
    throw new ServiceError(
      `The downloaded Stim Host is not signed by App & Flow's Developer ID; not installing it. ${(error as Error).message}`,
    );
  }
  return app;
}

async function downloadRelease(release: HostRelease, dir: string): Promise<string> {
  const url = `https://github.com/appandflow/stim/releases/download/host-v${release.version}/StimHost-${release.version}.zip`;
  let zip: Buffer;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    zip = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new ServiceError(
      `Could not download Stim Host ${release.version} from ${url} (${(error as Error).message}). Check this Mac's connection, then run install again.`,
    );
  }
  return unpackRelease(zip, release.sha256, dir);
}

/**
 * Installs the host app in `~/Applications`: the pinned signed `release`, or Stim Host Dev built from `sources` when
 * `release` is null. An installed release whose version is `release`'s stays untouched without a download, and so does
 * an installed bundle with the same bytes, so the grants macOS keyed to its signature still match. Installs from every
 * Stim home and command take turns under one machine-wide lock.
 */
export async function installHostApp(
  sources: string = SOURCES,
  release: HostRelease | null = RELEASE,
): Promise<HostApp> {
  return pinnedInstalled(release, false) ?? withInstallLock(() => installUnlocked(sources, release));
}

function pinnedInstalled(release: HostRelease | null, refuse = true): HostApp | null {
  const flavor = release ? FLAVORS.release : FLAVORS.dev;
  const app = join(homedir(), 'Applications', `${flavor.name}.app`);
  const executable = join(app, 'Contents', 'MacOS', 'stim-host');
  if (existsSync(app) && bundleIdOf(app) !== flavor.bundleId) {
    if (!refuse) return null;
    throw new ServiceError(
      `${app} is not a ${flavor.name} bundle (${flavor.bundleId}); not replacing it. Move it away, then run install again.`,
    );
  }
  return release && existsSync(executable) && infoValue(app, 'CFBundleShortVersionString') === release.version
    ? { app, executable, ...flavor, adHoc: false, replaced: false }
    : null;
}

const INSTALL_LOCK = () => join(homedir(), '.stim', 'machine', 'host', 'install');

function withInstallLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = INSTALL_LOCK();
  return withDirLockTransaction(lock, fn, {
    waitMs: 300_000,
    pollMs: 1000,
    ensureParent: () => mkdirSync(dirname(lock), { recursive: true }),
  });
}

async function installUnlocked(sources: string, release: HostRelease | null): Promise<HostApp> {
  const flavor = release ? FLAVORS.release : FLAVORS.dev;
  const applications = join(homedir(), 'Applications');
  const app = join(applications, `${flavor.name}.app`);
  const executable = join(app, 'Contents', 'MacOS', 'stim-host');
  const installed = pinnedInstalled(release);
  if (installed) return installed;
  mkdirSync(applications, { recursive: true });
  for (const entry of readdirSync(applications)) {
    const owner = STALE_TEMPORARY.exec(entry)?.[1];
    if (owner && !alive(Number(owner))) rmSync(join(applications, entry), { recursive: true, force: true });
  }
  const temporary = mkdtempSync(join(applications, `.${flavor.name}.app.${process.pid}.tmp-`));
  let cleanup = true;
  try {
    let candidate = join(temporary, `${flavor.name}.app`);
    if (release) candidate = await downloadRelease(release, temporary);
    else await buildDev(candidate, sources);
    const result = { app, executable, ...flavor, adHoc: !release };
    const binary = join(candidate, 'Contents', 'MacOS', 'stim-host');
    const info = join(candidate, 'Contents', 'Info.plist');
    const installedInfo = join(app, 'Contents', 'Info.plist');
    if (
      existsSync(executable) &&
      existsSync(installedInfo) &&
      readFileSync(binary).equals(readFileSync(executable)) &&
      readFileSync(info).equals(readFileSync(installedInfo))
    ) {
      return { ...result, replaced: false };
    }
    const old = join(temporary, 'previous.app');
    const hadApp = existsSync(app);
    if (hadApp) renameSync(app, old);
    try {
      renameSync(candidate, app);
    } catch (error) {
      if (hadApp) {
        try {
          renameSync(old, app);
        } catch {
          cleanup = false;
          throw new ServiceError(
            `Could not replace ${app} or restore it. The previous bundle is kept at ${old}: ${(error as Error).message}`,
          );
        }
      }
      throw error;
    }
    return { ...result, replaced: true };
  } finally {
    if (cleanup) rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * Installs the pinned `release` over an older Stim Host in `~/Applications`. Resolves to null when no Stim Host is
 * installed there, or when the installed one is the pinned version or newer.
 */
// @ref LLP 0001#opt-in-apple-service-restarts -- stimd only upgrades a Stim Host that is already installed
export async function updateInstalledHostApp(release: HostRelease | null = RELEASE): Promise<HostApp | null> {
  if (!release || !olderHostApp(release)) return null;
  return withInstallLock(async () => (olderHostApp(release) ? installUnlocked(SOURCES, release) : null));
}

/** The installed and pinned versions when the Stim Host in `~/Applications` is older than `release`, else null. */
export function olderHostApp(release: HostRelease | null = RELEASE): { installed: string; pinned: string } | null {
  const app = join(homedir(), 'Applications', `${FLAVORS.release.name}.app`);
  const version = bundleIdOf(app) === FLAVORS.release.bundleId ? infoValue(app, 'CFBundleShortVersionString') : null;
  return release && version && compareVersions(version, release.version) < 0
    ? { installed: version, pinned: release.version }
    : null;
}

/** The host app a server runs under, from the `STIM_HOST_EXECUTABLE` its launcher set, or undefined. */
export function hostFromExecutable(executable: string | undefined): { executable: string; name: string } | undefined {
  const name = executable && /\/(Stim Host(?: Dev)?)\.app\/Contents\/MacOS\/stim-host$/.exec(executable)?.[1];
  return executable && name ? { executable, name } : undefined;
}

export async function readHostPermissions(executable: string): Promise<{
  screenRecording: boolean;
  accessibility: boolean;
} | null> {
  try {
    const value: unknown = JSON.parse(await run(executable, ['permissions'], 2000));
    if (!isJsonObject(value) || typeof value.screenRecording !== 'boolean' || typeof value.accessibility !== 'boolean')
      return null;
    return { screenRecording: value.screenRecording, accessibility: value.accessibility };
  } catch {
    return null;
  }
}

export async function requestHostPermissions(appPath: string): Promise<void> {
  await run('/usr/bin/open', ['-n', '-g', appPath, '--args', 'request-permissions'], 5000);
}

export async function hostPermissionPanes(): Promise<ReturnType<typeof permissionPanes>> {
  return permissionPanes(Number((await run('/usr/bin/sw_vers', ['-productVersion'], 5000)).trim().split('.')[0]));
}
