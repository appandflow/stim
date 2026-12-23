import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { storeArtifactAsync, type StimContext } from '@stim-cli/core';
import { requireStorage } from '@stim-cli/core/state';
import type { LocalBuildCache } from '@stim-cli/cache';
import { cacheRoot, cachedBuild, entryDir, resolveBuild, trustedEntry, writeOrigin } from '../cache/build-cache.ts';
import { register } from '../cache/cache-manifest.ts';
import { findBuildTool } from '../devices/android.ts';
import { getExecutor } from '../exec.ts';
import { runCancellationSignal } from '../engine/native-run.ts';

const RECEIPT = 'native-android.json';
async function digest(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

interface ApkInspection {
  androidPackage: string;
  signers: string[];
  abis: string[];
  nativeCode: boolean;
}

const inspections = new WeakMap<StimContext, Map<string, ApkInspection>>();

/** Verifies the APK at `path`; within one operation, bytes already verified with the same tools are not passed to them again. */
export async function inspectApk(
  path: string,
  sdk: string,
  abi: string | null,
  operation?: StimContext,
  signal?: AbortSignal,
): Promise<{ androidPackage: string; signers: string[]; abis: string[]; sha256: string }> {
  signal?.throwIfAborted();
  if (!(await stat(path)).isFile()) throw new Error('The native APK is not a regular file.');
  const signer = findBuildTool(['apksigner'], { home: sdk });
  const aapt2 = findBuildTool(['aapt2'], { home: sdk });
  if (!signer || !aapt2) throw new Error('Android SDK apksigner and aapt2 are required to verify a cached native APK.');
  const before = await digest(path, signal);
  let memo = operation && inspections.get(operation);
  if (operation && !memo) inspections.set(operation, (memo = new Map()));
  const memoKey = `${signer.path}\0${aapt2.path}\0${before}`;
  let inspection = memo?.get(memoKey);
  if (!inspection) {
    const options = { timeoutMs: 30_000, signal, declareFor: operation };
    const executor = getExecutor();
    const signature = await executor.runFileAsync(signer.path, ['verify', '--print-certs', path], options);
    const signers = [
      ...signature.matchAll(/^(?:Signer #\d+|V\d+(?:\.\d+)? Signer:) certificate SHA-256 digest: ([a-f\d]{64})\s*$/gim),
    ]
      .flatMap((match) => (match[1] ? [match[1].toLowerCase()] : []))
      .toSorted();
    if (!signers.length) throw new Error('The native APK has no verified signing certificate.');
    const badging = await executor.runFileAsync(aapt2.path, ['dump', 'badging', path], options);
    const line = badging.split(/\r?\n/).find((value) => value.startsWith('package:'));
    const androidPackage = line?.match(/^package: name='([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+)'/)?.[1];
    if (!line || !androidPackage || /\bsplit=/.test(line))
      throw new Error('The native APK is not a standalone Android package.');
    const native = badging.split(/\r?\n/).find((value) => value.startsWith('native-code:'));
    const abis = native
      ? [...native.matchAll(/'([^']+)'/g)].flatMap((match) => (match[1] ? [match[1]] : [])).toSorted()
      : [];
    inspection = { androidPackage, signers, abis, nativeCode: Boolean(native) };
  }
  if ((await digest(path, signal)) !== before) throw new Error('The native APK changed during verification.');
  memo?.set(memoKey, inspection);
  const { androidPackage, signers, abis, nativeCode } = inspection;
  if (abi && nativeCode && !abis.includes(abi)) throw new Error('The native APK does not contain the target ABI.');
  return { androidPackage, signers, abis, sha256: before };
}

async function verifiedNativeApk(
  key: string,
  path: string,
  sdk: string,
  abi: string | null,
  operation: StimContext | undefined,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof inspectApk>> | null> {
  try {
    const receipt = JSON.parse(await readFile(join(dirname(path), RECEIPT), { encoding: 'utf8', signal }));
    if (receipt.schema !== 1 || receipt.key !== key || receipt.sha256 !== (await digest(path, signal))) return null;
    const actual = await inspectApk(path, sdk, abi, operation, signal);
    if (
      actual.sha256 !== receipt.sha256 ||
      actual.androidPackage !== receipt.androidPackage ||
      JSON.stringify(actual.signers) !== JSON.stringify(receipt.signers) ||
      JSON.stringify(actual.abis) !== JSON.stringify(receipt.abis)
    )
      return null;
    return actual;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export async function materializeNativeApk(
  key: string,
  path: string,
  sdk: string,
  abi: string | null,
  operation?: StimContext,
  signal: AbortSignal | undefined = runCancellationSignal(operation) ??
    operation?.signal ??
    getExecutor().reportSignal?.(),
): Promise<{ apkPath: string; directory: null; androidPackage: string } | null> {
  const actual = await verifiedNativeApk(key, path, sdk, abi, operation, signal);
  return actual ? { apkPath: path, directory: null, androidPackage: actual.androidPackage } : null;
}

export function nativeAndroidCache(
  sdk: string,
  abi: string | null,
  androidPackage: () => string | null,
  operation?: StimContext,
): LocalBuildCache {
  return {
    resolve: ({ key }) => resolveBuild('android', key),
    async store({ key, sourcePath, overwrite, signal, origin }) {
      await requireStorage(cacheRoot());
      const expectedPackage = androidPackage();
      const actual =
        expectedPackage === null
          ? await verifiedNativeApk(key, sourcePath, sdk, abi, operation, signal)
          : await inspectApk(sourcePath, sdk, abi, operation, signal);
      if (!actual) throw new Error('The native APK has no matching verified cache receipt.');
      if (expectedPackage !== null && actual.androidPackage !== expectedPackage)
        throw new Error('The APK package does not match the Gradle model.');
      register({
        dir: cacheRoot(),
        name: 'Build cache',
        prune: 'entries',
        entriesDepth: 2,
        note: 'built .app/.apk keyed on the native fingerprint',
      });
      return storeArtifactAsync(entryDir('android', key), sourcePath, {
        signal,
        overwrite,
        reusable: trustedEntry,
        runFile: (file, args) =>
          getExecutor().runFileAsync(file, args, { timeoutMs: 120_000, signal, declareFor: operation }),
        async writeMetadata(staging) {
          if ((await digest(join(staging, basename(sourcePath)), signal)) !== actual.sha256)
            throw new Error('The native APK changed while it was copied.');
          await writeFile(join(staging, RECEIPT), JSON.stringify({ schema: 1, key, ...actual }), { signal });
          if (origin) await writeOrigin(staging, origin);
        },
      });
    },
  };
}

export async function plannedNativeApk(
  key: string,
  sdk: string,
  abi: string | null,
  operation?: StimContext,
): Promise<boolean> {
  const path = cachedBuild('android', key);
  return path !== null && (await materializeNativeApk(key, path, sdk, abi, operation)) !== null;
}
