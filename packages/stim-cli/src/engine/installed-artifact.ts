import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { findBuildTool } from '../devices/android.ts';
import { killOnAbort } from '../workspace/git-read.ts';
import { getExecutor, type Executor } from '../exec.ts';
import { signedTailFor, type SignedTail } from './apk-signed-tail.ts';
import { runCancellationSignal } from './native-run.ts';

const READ_CHUNK_BYTES = 1024 * 1024;

const DEVICE_PATH_TIMEOUT_MS = 30000;

const DEVICE_HASH_TIMEOUT_MS = 120000;

const APKSIGNER_TIMEOUT_MS = 120000;

const PACKAGE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/;

const EMPTY_INPUT_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const SHA256_HEX = /^[0-9a-f]{64}$/;

function parseInstalledApkPath(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const paths: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('package:')) continue;
    const path = line.slice('package:'.length);
    if (path.startsWith('/')) paths.push(path);
  }
  return paths.length === 1 ? paths[0]! : null;
}

export function parseDeviceSha256(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const first = text.trim().split(/\s+/)[0] ?? '';
  return SHA256_HEX.test(first) ? first : null;
}

function deviceTailProbeScript(packageName: string, tailBytes: number): string {
  return (
    `for p in $(pm path ${packageName} | sed -n "s/^package://p"); do ` +
    `echo "path $p"; stat -c "size %s" "$p"; tail -c ${tailBytes} "$p" | sha256sum; done`
  );
}

type DeviceTailProbe = { installs: 0 | 'split' } | { installs: 1; size: number; tailSha256: string };

const TAIL_PROBE = /^path \/.*\nsize (\d+)\n(\S+) {2}-$/gm;

function parseDeviceTailProbe(text: unknown): DeviceTailProbe | null {
  if (typeof text !== 'string') return null;
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { installs: 0 };
  const probes: { size: number; tailSha256: string }[] = [];
  for (const [, size, digest] of lines.join('\n').matchAll(TAIL_PROBE)) {
    const tailSha256 = parseDeviceSha256(digest);
    if (!size || !tailSha256 || tailSha256 === EMPTY_INPUT_SHA256) return null;
    probes.push({ size: Number(size), tailSha256 });
  }
  if (probes.length * 3 !== lines.length) return null;
  const [only, ...others] = probes;
  return only && others.length === 0 ? { installs: 1, ...only } : { installs: 'split' };
}

export function parseAppContainerPath(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length === 1 && isAbsolute(lines[0]!) ? lines[0]! : null;
}

function artifactsMatch(local: string | null, installed: string | null): boolean {
  return Boolean(local) && local === installed;
}

export function hashFile(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const read = readSync(fd, buffer, 0, READ_CHUNK_BYTES, null);
      if (read <= 0) break;
      digest.update(buffer.subarray(0, read));
    }
    return digest.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function hashBundle(dir: string): string | null {
  const digest = createHash('sha256');
  const walk = (abs: string, rel: string): boolean => {
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      return false;
    }
    for (const name of names.toSorted()) {
      const child = join(abs, name);
      const path = rel === '' ? name : `${rel}/${name}`;
      let stat;
      try {
        stat = lstatSync(child);
      } catch {
        return false;
      }
      if (stat.isDirectory()) {
        if (!walk(child, path)) return false;
        continue;
      }
      if (!stat.isFile()) return false;
      const file = hashFile(child);
      if (file === null) return false;
      digest.update(`${path}\0${file}\n`);
    }
    return true;
  };
  return walk(dir, '') ? digest.digest('hex') : null;
}

async function deviceHoldsSignedTail(
  { serial, packageName }: { serial: string; packageName: string },
  tail: SignedTail,
  e: Executor,
): Promise<boolean | null> {
  let probe: DeviceTailProbe | null;
  try {
    probe = parseDeviceTailProbe(
      await e.runFileAsync(
        'adb',
        ['-s', serial, 'shell', deviceTailProbeScript(packageName, tail.size - tail.tailOffset)],
        {
          timeoutMs: DEVICE_PATH_TIMEOUT_MS,
        },
      ),
    );
  } catch {
    return false;
  }
  if (!probe) return null;
  if (probe.installs !== 1) return false;
  return probe.size === tail.size && probe.tailSha256 === tail.tailSha256;
}

export async function deviceHoldsApk(
  { serial, packageName, apkPath }: { serial: string; packageName: string; apkPath: string },
  { exec = null }: { exec?: Executor | null } = {},
): Promise<boolean> {
  const e = exec || getExecutor();
  const tail = PACKAGE_NAME.test(packageName)
    ? await signedTailFor(apkPath, (file, args) => e.runFileAsync(file, args, { timeoutMs: APKSIGNER_TIMEOUT_MS }))
    : null;
  if (tail) {
    const held = await deviceHoldsSignedTail({ serial, packageName }, tail, e);
    if (held !== null) return held;
  }
  let path: string | null;
  try {
    path = parseInstalledApkPath(
      await e.runFileAsync('adb', ['-s', serial, 'shell', 'pm', 'path', packageName], {
        timeoutMs: DEVICE_PATH_TIMEOUT_MS,
      }),
    );
  } catch {
    return false;
  }
  if (!path) return false;
  let installed: string | null;
  try {
    installed = parseDeviceSha256(
      await e.runFileAsync('adb', ['-s', serial, 'shell', 'sha256sum', path], { timeoutMs: DEVICE_HASH_TIMEOUT_MS }),
    );
  } catch {
    return false;
  }
  if (!installed) return false;
  return artifactsMatch(hashFile(apkPath), installed);
}

/** The sorted SHA-256 certificate digests in `apksigner verify --print-certs` output. */
export function parseApkSigners(text: string): string[] {
  return [...text.matchAll(/^(?:Signer #\d+|V\d+(?:\.\d+)? Signer:) certificate SHA-256 digest: ([a-f\d]{64})\s*$/gim)]
    .flatMap((match) => (match[1] ? [match[1].toLowerCase()] : []))
    .toSorted();
}

/** The certificate digests that sign `apkPath`, or null when apksigner is missing or cannot verify it. */
export async function apkSigners(
  apkPath: string,
  { exec = null, context, signal }: { exec?: Executor | null; context?: StimContext; signal?: AbortSignal } = {},
): Promise<string[] | null> {
  const signer = findBuildTool(['apksigner']);
  if (!signer) return null;
  try {
    const signers = parseApkSigners(
      await (exec || getExecutor()).runFileAsync(signer.path, ['verify', '--print-certs', apkPath], {
        timeoutMs: APKSIGNER_TIMEOUT_MS,
        declareFor: context,
        onSpawn: killOnAbort(signal),
      }),
    );
    return signers.length ? signers : null;
  } catch (error) {
    if (error instanceof Error && 'reportCleanup' in error) throw error;
    return null;
  }
}

/**
 * The certificate digests that sign the APK `serial` has installed for `packageName`: empty when the package is not
 * installed, null when Stim cannot tell (a split install, or an adb or apksigner failure). Throws when `context`'s
 * operation or native run is cancelled.
 */
export async function installedApkSigners(
  { serial, packageName }: { serial: string; packageName: string },
  { exec = null, context }: { exec?: Executor | null; context?: StimContext } = {},
): Promise<string[] | null> {
  if (!PACKAGE_NAME.test(packageName)) return null;
  const e = exec || getExecutor();
  const runSignal = runCancellationSignal(context);
  const signal = context && runSignal ? AbortSignal.any([context.signal, runSignal]) : context?.signal;
  const options = { declareFor: context, onSpawn: killOnAbort(signal) };
  const installed = await androidPackageInstalled(serial, packageName, { exec: e, signal });
  signal?.throwIfAborted();
  if (installed !== true) return installed === false ? [] : null;
  let dir: string | null = null;
  try {
    const listed = await e.runFileAsync('adb', ['-s', serial, 'shell', 'pm', 'path', packageName], {
      timeoutMs: DEVICE_PATH_TIMEOUT_MS,
      ...options,
    });
    const path = parseInstalledApkPath(listed);
    if (!path) return null;
    dir = mkdtempSync(join(tmpdir(), 'stim-installed-apk-'));
    const local = join(dir, 'installed.apk');
    await e.runFileAsync('adb', ['-s', serial, 'pull', path, local], { timeoutMs: DEVICE_HASH_TIMEOUT_MS, ...options });
    return await apkSigners(local, { exec: e, context, signal });
  } catch (error) {
    if (error instanceof Error && 'reportCleanup' in error) throw error;
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
    signal?.throwIfAborted();
  }
}

/** Checks the exact Android package id on the booted emulator. Null means the check failed. */
export async function androidPackageInstalled(
  serial: string,
  packageName: string,
  { exec = getExecutor(), signal }: { exec?: Executor; signal?: AbortSignal } = {},
): Promise<boolean | null> {
  if (!PACKAGE_NAME.test(packageName)) return false;
  try {
    const result = await exec.runFileAsync(
      'adb',
      ['-s', serial, 'shell', 'pm', 'list', 'packages', '--user', 'current', packageName],
      { timeoutMs: DEVICE_PATH_TIMEOUT_MS, signal },
    );
    return result.split(/\r?\n/).some((line) => line.trim() === `package:${packageName}`);
  } catch {
    return null;
  }
}

/** The `.app` the booted simulator `udid` has installed for `bundleId`, or null when simctl names none. */
export async function installedIosApp(
  udid: string,
  bundleId: string,
  { exec = null }: { exec?: Executor | null } = {},
): Promise<string | null> {
  const e = exec || getExecutor();
  try {
    return parseAppContainerPath(
      await e.runFileAsync('xcrun', ['simctl', 'get_app_container', udid, bundleId], {
        timeoutMs: DEVICE_PATH_TIMEOUT_MS,
      }),
    );
  } catch {
    return null;
  }
}

export async function deviceHoldsBundle(
  { udid, bundleId, appPath }: { udid: string; bundleId: string; appPath: string },
  { exec = null }: { exec?: Executor | null } = {},
): Promise<boolean> {
  const container = await installedIosApp(udid, bundleId, { exec });
  if (!container) return false;
  const installed = hashBundle(container);
  if (!installed) return false;
  return artifactsMatch(hashBundle(appPath), installed);
}
