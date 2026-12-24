import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join, posix } from 'node:path';
import { deviceHostArea } from './device-host.ts';
import type { HostedAgentGrant } from './hosted-macos.ts';
import { isJsonObject } from './json-file.ts';
import { validRunId } from './run-id.ts';

/**
 * @maxLength 1024
 * @pattern ^[^\u0000\r\n]*$
 */
type HostedAppArgument = string;

export interface HostedAppFile {
  path: string;
  kind: 'file' | 'exec' | 'link';
  size: number;
  sha256: string;
}

export interface HostedAppOffer {
  session: string;
  /** @pattern ^[a-zA-Z0-9_-]{1,128}$ */
  attempt: string;
  bundleId: string;
  windowsExecutable?: string;
  linuxExecutable?: string;
  mode: 'development' | 'release' | 'process';
  /** @pattern ^[a-zA-Z][a-zA-Z0-9+.-]{0,127}$ */
  devClientScheme?: string;
  /** @maxItems 32 */
  arguments?: HostedAppArgument[];
  manifest: {
    /** @pattern ^[0-9a-f]{64}$ */
    sha256: string;
    /**
     * @asType integer
     * @minimum 1
     * @maximum 8388608
     */
    size: number;
  };
}

export interface HostedAppDelivery extends Omit<HostedAppOffer, 'manifest'> {
  state: 'receiving' | 'installing' | 'installed' | 'unknown';
  launched: true | 'unverified' | null;
  notice?: string;
  agent?: HostedAgentGrant;
}

/** `app.launch` and `app.attach` results; a host includes `agent` once the app is installed. */
export type HostedAppLaunch = HostedAppDelivery;

export interface HostedAppRecord extends Omit<HostedAppDelivery, 'agent'> {
  runId?: string;
  manifest: HostedAppOffer['manifest'];
  files: HostedAppFile[];
}

/** The most bytes one app chunk carries on the wire, before base64. */
export const HOSTED_APP_CHUNK_BYTES: number = 32 * 1024;

/** The most app bytes one compressed chunk decompresses to. */
export const HOSTED_APP_DECODED_CHUNK_BYTES: number = 256 * 1024;

export function hostedAppAttempt(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function hostedAppArea(session: string, attempt: string, workerHome?: string): string {
  if (!hostedAppAttempt(attempt)) throw new Error('Invalid hosted app attempt.');
  if (workerHome) return join(workerHome, '..', 'apps', attempt);
  return join(deviceHostArea(session), 'apps', attempt);
}

export function hostedAppBlobs(session: string, workerHome?: string): string {
  return join(workerHome ? join(workerHome, '..') : deviceHostArea(session), 'blobs');
}

const verifiedBlobs = new Map<string, string>();

/** Transfers cached verification after a rename, only for the same inode, size, mtime and digest. */
export function rememberHostedAppBlobRename(from: string, to: string, file: { size: number; sha256: string }): void {
  const previous = verifiedBlobs.get(from);
  verifiedBlobs.delete(from);
  const stat = lstatSync(to, { throwIfNoEntry: false });
  if (!previous || !stat?.isFile() || stat.size !== file.size) return;
  const prefix = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:`;
  if (previous.startsWith(prefix) && previous.endsWith(`:${file.sha256}`))
    verifiedBlobs.set(to, `${prefix}${stat.ctimeMs}:${file.sha256}`);
}

/** Checks regular blob bytes, including their size, before content-addressed reuse. */
export function validHostedAppBlob(path: string, file: { size: number; sha256: string }): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== file.size) return false;
  const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${file.sha256}`;
  if (verifiedBlobs.get(path) === key) return true;
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let count: number;
    while ((count = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count));
  } finally {
    closeSync(fd);
  }
  const valid = hash.digest('hex') === file.sha256;
  if (valid) {
    if (verifiedBlobs.size >= 20_001) verifiedBlobs.delete(verifiedBlobs.keys().next().value!);
    verifiedBlobs.set(path, key);
  } else verifiedBlobs.delete(path);
  return valid;
}

/** At most 32 plain arguments of 1024 characters (8192 in total), with no NUL, CR or LF. */
export function validHostedAppArguments(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 32 &&
    value.every((argument) => typeof argument === 'string' && argument.length <= 1024 && !/[\0\r\n]/.test(argument)) &&
    value.reduce((total: number, argument: string) => total + argument.length, 0) <= 8192
  );
}

export function parseHostedAppOffer(value: unknown): HostedAppOffer | null {
  if (
    !isJsonObject(value) ||
    typeof value.session !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(value.session) ||
    !hostedAppAttempt(value.attempt) ||
    typeof value.bundleId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(value.bundleId) ||
    (value.mode !== 'development' && value.mode !== 'release' && value.mode !== 'process') ||
    (value.devClientScheme !== undefined &&
      (value.mode !== 'development' ||
        typeof value.devClientScheme !== 'string' ||
        !/^[a-zA-Z][a-zA-Z0-9+.-]{0,127}$/.test(value.devClientScheme))) ||
    !isJsonObject(value.manifest) ||
    typeof value.manifest.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.manifest.sha256) ||
    typeof value.manifest.size !== 'number' ||
    !Number.isSafeInteger(value.manifest.size) ||
    value.manifest.size < 1 ||
    value.manifest.size > 8 * 1024 ** 2
  )
    return null;
  if (
    value.windowsExecutable !== undefined &&
    (typeof value.windowsExecutable !== 'string' ||
      !/^[^\\/:*?"<>|\p{Cc}]{1,251}\.exe$/iu.test(value.windowsExecutable))
  )
    return null;
  if (
    value.linuxExecutable !== undefined &&
    (value.windowsExecutable !== undefined ||
      typeof value.linuxExecutable !== 'string' ||
      !/^[^\\/\p{Cc}]{1,255}$/u.test(value.linuxExecutable) ||
      value.linuxExecutable === '.' ||
      value.linuxExecutable === '..')
  )
    return null;
  if (value.arguments !== undefined && !validHostedAppArguments(value.arguments)) return null;
  return {
    session: value.session,
    attempt: value.attempt,
    bundleId: value.bundleId,
    ...(value.windowsExecutable ? { windowsExecutable: value.windowsExecutable } : {}),
    ...(value.linuxExecutable ? { linuxExecutable: value.linuxExecutable } : {}),
    mode: value.mode,
    ...(typeof value.devClientScheme === 'string' ? { devClientScheme: value.devClientScheme } : {}),
    ...(Array.isArray(value.arguments) && value.arguments.length ? { arguments: value.arguments as string[] } : {}),
    manifest: { sha256: value.manifest.sha256, size: value.manifest.size },
  };
}

/** Relative normalized paths, with no file or link as another entry's ancestor. */
export function parseHostedAppManifest(
  value: unknown,
  windowsExecutable?: string,
  linuxExecutable?: string,
): HostedAppFile[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 20000) return null;
  const files: HostedAppFile[] = [];
  const paths = new Set<string>();
  const sizes = new Map<string, number>();
  let total = 0;
  for (const file of value) {
    if (
      !isJsonObject(file) ||
      typeof file.path !== 'string' ||
      !file.path ||
      file.path.length > 1024 ||
      /[\\\0\r\n]/.test(file.path) ||
      file.path.split('/').some((part) => !part || part === '.' || part === '..') ||
      paths.has(file.path.normalize('NFC').toLowerCase()) ||
      !['file', 'exec', 'link'].includes(String(file.kind)) ||
      typeof file.size !== 'number' ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > (file.kind === 'link' ? 1024 : 1024 ** 3) ||
      typeof file.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      (sizes.has(file.sha256) && sizes.get(file.sha256) !== file.size)
    )
      return null;
    total += file.size;
    if (total > 4 * 1024 ** 3) return null;
    paths.add(file.path.normalize('NFC').toLowerCase());
    sizes.set(file.sha256, file.size);
    files.push({ path: file.path, kind: file.kind as HostedAppFile['kind'], size: file.size, sha256: file.sha256 });
  }
  for (const path of paths) {
    let ancestor = posix.dirname(path);
    while (ancestor !== '.') {
      if (paths.has(ancestor)) return null;
      ancestor = posix.dirname(ancestor);
    }
  }
  if (linuxExecutable) {
    if (
      !files.some((file) => file.path === linuxExecutable && file.kind === 'exec') ||
      files.some((file) => file.kind === 'link')
    )
      return null;
  } else if (windowsExecutable) {
    if (
      !files.some((file) => file.path === windowsExecutable) ||
      files.some(
        (file) =>
          file.kind === 'link' ||
          file.path
            .split('/')
            .some((part) => /[:*?"<>|\p{Cc}]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/iu.test(part)),
      )
    )
      return null;
  } else if (
    !files.some((file) => file.path === 'Info.plist' && file.kind === 'file') &&
    !(
      files.some((file) => file.path === 'Contents/Info.plist' && file.kind === 'file') &&
      files.some((file) => file.path.startsWith('Contents/MacOS/') && file.kind === 'exec')
    ) &&
    !(files.length === 1 && files[0]?.path === 'App.apk' && files[0].kind === 'file')
  )
    return null;
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

/** Reads a server-written receipt; malformed or missing established state remains unresolved. */
export function readHostedAppMetadata(
  session: string,
  attempt: string,
  workerHome?: string,
): Omit<HostedAppRecord, 'files'> {
  const value: unknown = JSON.parse(
    readFileSync(join(hostedAppArea(session, attempt, workerHome), 'receipt.json'), 'utf8'),
  );
  const offer = parseHostedAppOffer(value);
  if (
    !offer ||
    offer.session !== session ||
    offer.attempt !== attempt ||
    !isJsonObject(value) ||
    !['receiving', 'installing', 'installed', 'unknown'].includes(String(value.state)) ||
    (value.launched !== null && value.launched !== true && value.launched !== 'unverified') ||
    (value.notice !== undefined && typeof value.notice !== 'string')
  )
    throw new Error('The hosted app receipt is malformed.');
  const parsedRunId = validRunId(value.runId);
  return {
    ...offer,
    ...(parsedRunId ? { runId: parsedRunId } : {}),
    state: value.state as HostedAppRecord['state'],
    launched: value.launched as HostedAppRecord['launched'],
    ...(typeof value.notice === 'string' ? { notice: value.notice } : {}),
  };
}

export function readHostedApp(session: string, attempt: string, workerHome?: string): HostedAppRecord {
  const record = readHostedAppMetadata(session, attempt, workerHome);
  const manifest = join(hostedAppBlobs(session, workerHome), record.manifest.sha256);
  if (existsSync(manifest) && !validHostedAppBlob(manifest, record.manifest))
    throw new Error('The hosted app manifest differs from its digest.');
  const files = existsSync(manifest)
    ? parseHostedAppManifest(
        JSON.parse(readFileSync(manifest, 'utf8')),
        record.windowsExecutable,
        record.linuxExecutable,
      )
    : [];
  if (!files || (!files.length && record.state !== 'receiving'))
    throw new Error('The hosted app manifest is missing or malformed.');
  return { ...record, files };
}
