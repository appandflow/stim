import { createHash } from 'node:crypto';
import { createReadStream, copyFileSync, lstatSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertHostedDeviceLedger,
  hostedAppArea,
  hostedAppBlobs,
  readHostedApp,
  readHostedDevice,
  type HostedAndroidDevice,
} from '@stim-cli/core/state';
import { getExecutor } from '../exec.ts';
import { RELEASE_VERIFY_WAIT_MS } from '../engine/launch-verify.ts';
import {
  getAvdNameForSerialAsync,
  androidDeviceAbi,
  findBuildTool,
  androidToolPath,
  removeMetroReverses,
} from '../devices/android.ts';
import {
  androidAppProcess,
  installAndroidApp,
  launchAndroidApp,
  launchAndroidReleaseApp,
  reverseMetroPorts,
  writeDebugHttpHost,
} from '../engine/app-install.ts';

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Installs only a verified single APK into the session's exact running ledger-owned AVD. */
export async function installHostedAndroidApp(
  home: string,
  session: string,
  attempt: string,
  device: HostedAndroidDevice,
  metro?: { bridgePort: number; devicePort: number },
): Promise<true | 'unverified'> {
  const record = readHostedApp(session, attempt, home);
  const area = hostedAppArea(session, attempt, home);
  if (record.state !== 'installing') throw new Error('This app attempt has not been admitted for installation.');
  const entry = record.files[0];
  if (record.files.length !== 1 || !entry || entry.path !== 'App.apk' || entry.kind !== 'file')
    throw new Error('Hosted Android delivery requires a single file entry named App.apk.');
  const manifest = join(hostedAppBlobs(session, home), record.manifest.sha256);
  if (lstatSync(manifest).size !== record.manifest.size || (await digest(manifest)) !== record.manifest.sha256)
    throw new Error('The hosted APK manifest differs from its digest.');
  const blob = join(hostedAppBlobs(session, home), entry.sha256);
  const stat = lstatSync(blob);
  if (!stat.isFile() || stat.size !== entry.size || (await digest(blob)) !== entry.sha256)
    throw new Error('APK content is incomplete or differs from its digest.');
  const temporary = join(area, 'App.apk.tmp');
  const apk = join(area, 'App.apk');
  copyFileSync(blob, temporary);
  renameSync(temporary, apk);
  const requirement =
    'The hosted install reads APKs with aapt2 dump badging, which needs Android build-tools 29.0.0 or newer on this machine.';
  const tool = findBuildTool(['aapt2']);
  if (!tool) throw new Error(`No installed Android build-tools have aapt2. ${requirement} Install them, then retry.`);
  let badging: string;
  try {
    badging = getExecutor().runFile(tool.path, ['dump', 'badging', apk], {
      timeoutMs: 10000,
      killSignal: 'SIGKILL',
    });
  } catch (error) {
    const output = error instanceof Error && 'stderr' in error ? String(error.stderr ?? '').trim() : '';
    const rejected =
      error instanceof Error &&
      'status' in error &&
      typeof error.status === 'number' &&
      error.status !== 0 &&
      output !== '';
    const lines = (rejected ? output : error instanceof Error ? error.message : String(error)).split(/\r?\n/);
    const cause = ((rejected ? lines.at(-1) : lines[0]) ?? '').slice(0, 500);
    throw new Error(
      `aapt2 from build-tools ${tool.version} could not read the APK: ${cause} ${requirement} ${rejected ? 'With older build-tools, install a newer release and retry; with 29.0.0 or newer, rebuild the APK.' : 'Retry; if it fails again, check the Android build-tools on this machine.'}`,
      { cause: error },
    );
  }
  const identity = /^package:\s+name='([^']+)'/m.exec(badging)?.[1];
  const minimum = /^(?:sdkVersion|minSdkVersion):'(\d+)'\s*$/m.exec(badging)?.[1];
  const api = /^system-images;android-(\d+);/.exec(device.systemImage)?.[1];
  if (identity !== record.bundleId || !minimum || !api || Number(minimum) > Number(api))
    throw new Error('The APK package identity or minimum SDK is incompatible with the hosted emulator.');
  const nativeCode = /^native-code:\s*(.*)$/m.exec(badging)?.[1];
  if (nativeCode !== undefined && !nativeCode.split(/\s+/).includes(`'${device.architecture}'`))
    throw new Error('The APK has no native library slice for the hosted emulator architecture.');
  await assertHostedAndroidTarget(home, device);
  const sdkExecutor = hostedAndroidExecutor();
  const installed = await installAndroidApp(
    { serial: device.serial, apkPath: apk, packageName: record.bundleId },
    { exec: sdkExecutor },
  );
  if (!installed.ok) throw new Error(installed.reason ?? 'Hosted APK installation was not established.');
  await assertHostedAndroidTarget(home, device);
  if (record.mode === 'development' && !metro)
    throw new Error('Hosted Android development launch requires its Metro bridge.');
  const launched =
    record.mode === 'development' && metro
      ? await launchAndroidApp(
          {
            serial: device.serial,
            packageName: record.bundleId,
            metroPort: metro.devicePort,
            bridgePort: metro.bridgePort,
            physical: true,
            devClientScheme: record.devClientScheme,
          },
          { exec: sdkExecutor },
        )
      : await launchAndroidReleaseApp({ serial: device.serial, packageName: record.bundleId }, { exec: sdkExecutor });
  if (!launched.ok) throw new Error(launched.reason ?? 'Hosted APK launch was not established.');
  if (record.mode === 'development') return 'unverified';
  await new Promise((resolve) => setTimeout(resolve, RELEASE_VERIFY_WAIT_MS));
  return (await androidAppProcess(device.serial, record.bundleId, { exec: sdkExecutor })).state === 'running'
    ? true
    : 'unverified';
}

export async function assertHostedAndroidSerial(home: string, device: HostedAndroidDevice): Promise<void> {
  assertHostedDeviceLedger(home, device.avdName, 'android');
  const current = readHostedDevice(home, 'android');
  if (
    current.avdName !== device.avdName ||
    current.serial !== device.serial ||
    current.systemImage !== device.systemImage ||
    (await getAvdNameForSerialAsync(device.serial, { timeoutMs: 2000 })) !== device.avdName
  )
    throw new Error('The hosted Android device identity changed.');
}

async function assertHostedAndroidTarget(home: string, device: HostedAndroidDevice): Promise<void> {
  await assertHostedAndroidSerial(home, device);
  if ((await androidDeviceAbi(device.serial)) !== device.architecture)
    throw new Error('The hosted Android device identity or running ABI changed.');
}

export function hostedAndroidExecutor(): ReturnType<typeof getExecutor> {
  const executor = getExecutor();
  const adb = androidToolPath('adb');
  const tool = (file: string) => (file === 'adb' ? adb : file);
  return {
    ...executor,
    runFile: (file, args, options) => executor.runFile(tool(file), args, options),
    runFileAsync: (file, args, options) => executor.runFileAsync(tool(file), args, options),
    runFileQuietAsync: (file, args, options) => executor.runFileQuietAsync(tool(file), args, options),
  };
}

export async function restoreHostedAndroidMetro(
  home: string,
  session: string,
  attempt: string,
  device: HostedAndroidDevice,
  metro: { bridgePort: number; devicePort: number },
): Promise<void> {
  const record = readHostedApp(session, attempt, home);
  if (record.state !== 'installed' || record.mode !== 'development')
    throw new Error('Metro restore requires an installed development app.');
  await assertHostedAndroidTarget(home, device);
  const exec = hostedAndroidExecutor();
  const reversed = await reverseMetroPorts(
    { serial: device.serial, metroPort: metro.bridgePort, devicePorts: [metro.devicePort] },
    { exec },
  );
  if (reversed.failed) throw new Error(reversed.reason);
  await assertHostedAndroidTarget(home, device);
  await writeDebugHttpHost(
    { serial: device.serial, packageName: record.bundleId, metroPort: metro.devicePort, physical: true },
    { exec },
  );
}

export interface HostedAndroidReverses {
  add: { devicePort: number; bridgePort: number }[];
  removed: number[];
}

export async function applyHostedAndroidReverses(
  home: string,
  device: HostedAndroidDevice,
  { add, removed }: HostedAndroidReverses,
): Promise<void> {
  await assertHostedAndroidTarget(home, device);
  const exec = hostedAndroidExecutor();
  if (removed.length > 0) await removeMetroReverses(device.serial, removed);
  for (const { devicePort, bridgePort } of add) {
    const reversed = await reverseMetroPorts(
      { serial: device.serial, metroPort: bridgePort, devicePorts: [devicePort] },
      { exec },
    );
    if (reversed.failed) throw new Error(reversed.reason);
  }
  await assertHostedAndroidTarget(home, device);
}
