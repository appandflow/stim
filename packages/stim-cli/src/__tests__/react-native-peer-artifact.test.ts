import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reactNativeArtifactQuery } from '@stim-cli/core';
import type { BuildReactNativeArtifactQuery } from '@stim-cli/core/protocol';
import { getExecutor } from '../exec.ts';
import { BuildArtifactCache } from '../offload/build-artifact-cache.ts';
import {
  archiveMembersContained,
  listArchiveMembers,
  reactNativeArtifactReceipt,
  reusedReactNativeArtifact,
} from '../offload/react-native-artifact.ts';

const PRE = 'a'.repeat(40);
const POST = 'b'.repeat(40);
const toolchain = {
  compat: 2,
  arch: 'arm64',
  xcode: '27.1',
  simulatorSdk: '27.1',
  cocoapods: '1.16.2',
  stimBuild: 'b1',
  os: 'darwin',
};

let directory: string;
let cacheDir: string;
let out: string;

function query(fingerprint: string): BuildReactNativeArtifactQuery {
  const value = reactNativeArtifactQuery({
    project: 'example',
    fingerprint,
    toolchain,
    isExpo: false,
    platform: 'ios',
    ios: {
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1',
      configuration: 'Debug',
      scheme: null,
      projectPath: 'ios',
      optimizations: { compilationCache: true, swiftCompilationCache: null, prefixMapping: true },
    },
  });
  if (!value) throw new Error('invalid query');
  return value;
}

async function retain(
  fingerprint: string,
  customize?: (app: string, staged: string) => void,
  appName = 'App.app',
  extraMembers: readonly string[] = [],
): Promise<string> {
  const staged = join(directory, 'staged');
  rmSync(staged, { recursive: true, force: true });
  const app = join(staged, appName);
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'Info.plist'), `built under ${fingerprint}`);
  customize?.(app, staged);
  const archive = join(directory, 'app.tgz');
  expect(spawnSync('tar', ['-czf', archive, '-C', staged, ...extraMembers, appName]).status).toBe(0);
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  const receipt = reactNativeArtifactReceipt(query(fingerprint), toolchain);
  if (!receipt) throw new Error('invalid receipt');
  await new BuildArtifactCache(cacheDir).storeCompleted(
    receipt.receipt.query,
    { fingerprint: receipt.identity.hash, cacheKey: receipt.identity.key },
    receipt.receipt,
    archive,
    { name: appName, size: statSync(archive).size, sha256 },
    new AbortController().signal,
  );
  return sha256;
}

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'stim-rn-peer-')));
  cacheDir = join(directory, 'artifact-cache');
  out = join(directory, 'out', 'job');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

test('a rekeyed job reuses the app retained under its post-pod-install fingerprint, unpacked for a handoff', async () => {
  const sha256 = await retain(POST);
  const reused = await reusedReactNativeArtifact(
    { artifactCache: cacheDir, reuseArtifact: true, expectedFingerprint: PRE },
    query(POST),
    out,
    new AbortController().signal,
  );
  const archive = join(out, 'app.tgz');
  expect(reused).toEqual({ path: archive, name: 'App.app', size: statSync(archive).size, sha256 });
  expect(createHash('sha256').update(readFileSync(archive)).digest('hex')).toBe(sha256);
  expect(readFileSync(join(out, 'App.app', 'Info.plist'), 'utf8')).toBe(`built under ${POST}`);
});

test('accepts tar listings whose app name differs only in Unicode normalization', async () => {
  const name = 'Caf\u00e9.app';
  const decomposed = name.normalize('NFD');
  const sha256 = await retain(POST, undefined, name);
  const executor = getExecutor();
  const original = executor.runFileAsync.bind(executor);
  const tarSpy = vi
    .spyOn(executor, 'runFileAsync')
    .mockImplementation((file, args, options) =>
      file === 'tar' && args[0] === '-tf'
        ? Promise.resolve(`${decomposed}/\n${decomposed}/Info.plist\n`)
        : original(file, args, options),
    );
  try {
    const reused = await reusedReactNativeArtifact(
      { artifactCache: cacheDir, reuseArtifact: true, expectedFingerprint: PRE },
      query(POST),
      out,
      new AbortController().signal,
    );
    const archive = join(out, 'app.tgz');
    expect(reused).toEqual({ path: archive, name, size: statSync(archive).size, sha256 });
    expect(readFileSync(join(out, name, 'Info.plist'), 'utf8')).toBe(`built under ${POST}`);
  } finally {
    tarSpy.mockRestore();
  }
});

describe.skipIf(process.platform === 'win32')('real tar non-ASCII archive listing under LC_ALL=C', () => {
  test.each(['NFC', 'NFD'] as const)('reuses a non-ASCII %s app archive with real tar under LC_ALL=C', async (form) => {
    const appName = 'Caf\u00e9.app'.normalize(form);
    const sha256 = await retain(POST, undefined, appName);
    vi.stubEnv('LC_ALL', 'C');
    vi.stubEnv('LANG', 'C');
    try {
      const reused = await reusedReactNativeArtifact(
        { artifactCache: cacheDir, reuseArtifact: true, expectedFingerprint: PRE },
        query(POST),
        out,
        new AbortController().signal,
      );
      const archive = join(out, 'app.tgz');
      expect(reused).toEqual({ path: archive, name: appName, size: statSync(archive).size, sha256 });
      expect(archiveMembersContained(await listArchiveMembers(archive), 'Caf\u00e9.app')).toBe(true);
      expect(readFileSync(join(out, appName, 'Info.plist'), 'utf8')).toBe(`built under ${POST}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

test('rejects a real archive whose first member has a leading space beside the app', async () => {
  await retain(
    POST,
    (_app, staged) => {
      writeFileSync(join(staged, ' App.app'), 'outside');
    },
    'App.app',
    [' App.app'],
  );
  await expect(
    reusedReactNativeArtifact(
      { artifactCache: cacheDir, reuseArtifact: true, expectedFingerprint: PRE },
      query(POST),
      out,
      new AbortController().signal,
    ),
  ).rejects.toThrow('paths outside its app');
  expect(existsSync(out)).toBe(false);
});

describe.skipIf(process.platform === 'win32')('reused artifact symlink containment', () => {
  test('rejects a retained archive containing an escaping chained symlink and cleans output', async () => {
    mkdirSync(join(directory, 'out'), { recursive: true });
    writeFileSync(join(directory, 'out', 'outside'), 'secret');
    await retain(POST, (app) => {
      mkdirSync(join(app, 'x', 'y'), { recursive: true });
      writeFileSync(join(app, 'outside'), 'decoy');
      symlinkSync('..', join(app, 'x', 'y', 'up'));
      symlinkSync('x/y/up/../../../outside', join(app, 'escape'));
    });
    await expect(
      reusedReactNativeArtifact(
        { artifactCache: cacheDir, reuseArtifact: true, expectedFingerprint: PRE },
        query(POST),
        out,
        new AbortController().signal,
      ),
    ).rejects.toThrow('symbolic link outside its bundle');
    expect(existsSync(out)).toBe(false);
  });
});
