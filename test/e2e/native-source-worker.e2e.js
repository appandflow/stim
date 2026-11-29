import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { manifestDigest } from '../../packages/stim-cli/src/offload/manifest.ts';
import { nativeGradleTransfer } from '../../packages/stim-cli/src/integrations/native-gradle-inputs.ts';
import { nativeGradleArtifactSnapshot } from '../../packages/stim-cli/src/integrations/native-gradle-artifact-inputs.ts';
import { nativeAndroidCache } from '../../packages/stim-cli/src/integrations/native-android-cache.ts';
import { workspaceDir } from '../../packages/stim-cli/src/workspace/paths.ts';
import { nativeTransferManifest } from '../../packages/stim-cli/src/offload/native-source.ts';
import { nativeXcodeIosProject } from '../../packages/stim-cli/src/integrations/native-xcode-ios.ts';
import { writeNativeXcodeProject } from '../../packages/stim-cli/src/__tests__/_native-xcode-project.ts';

const sha = (content) => createHash('sha256').update(content).digest('hex');
for (const provider of ['xcode', 'gradle'])
  for (const retained of provider === 'gradle' ? [false, true] : [false])
    test(`native ${provider} mirror validates provider and retained output ownership (${retained})`, () => {
      const area = mkdtempSync(join(tmpdir(), 'stim-native-worker-'));
      try {
        const src = join(area, 'src');
        const blobs = join(area, 'blobs');
        mkdirSync(src);
        if (provider === 'xcode') {
          const initialized = spawnSync('git', ['init', '--quiet'], { cwd: src });
          assert.equal(initialized.status, 0);
        }
        writeFileSync(join(src, '.gitignore'), 'ignored*\n');
        writeFileSync(join(src, 'ignored-secret'), 'stale private bytes');
        mkdirSync(join(src, 'ignored-output'));
        writeFileSync(join(src, 'ignored-output', 'stale'), 'stale compiler input');
        writeFileSync(join(src, 'Main.swift'), 'old');
        mkdirSync(join(src, 'build'));
        writeFileSync(join(src, 'build', 'prior-task-output'), 'reuse');
        mkdirSync(join(src, '.gradle'));
        writeFileSync(join(src, '.gradle', 'cache'), 'reuse');
        mkdirSync(join(src, 'out/app'), { recursive: true });
        writeFileSync(join(src, 'out/app/task-output'), 'retained nested output');
        writeFileSync(join(src, 'out/README'), 'deleted source');
        writeFileSync(
          join(area, 'mirror.json'),
          JSON.stringify({
            out: { kind: 'directory', sha256: sha(''), size: 0, mtimeMs: 0 },
            'out/README': { kind: 'file', sha256: sha('deleted source'), size: 14, mtimeMs: 0 },
          }),
        );
        if (retained)
          writeFileSync(
            join(area, 'gradle-outputs.json'),
            JSON.stringify({ project: '', directories: ['build', '.gradle', 'out/app', 'ignored-output'] }),
          );
        const manifest = [];
        for (const [path, content] of [
          ['.gitignore', 'ignored*\n'],
          ['Main.swift', 'new'],
        ]) {
          const digest = sha(content);
          const blob = join(blobs, digest.slice(0, 2), digest);
          mkdirSync(dirname(blob), { recursive: true });
          writeFileSync(blob, content);
          manifest.push({ path, kind: 'file', size: Buffer.byteLength(content), sha256: digest });
        }
        manifest.push({ path: 'Empty.bundle', kind: 'directory', size: 0, sha256: sha('') });
        const job = {
          job: 'native-mirror',
          area,
          blobs,
          manifest,
          platform: provider === 'gradle' ? 'android' : 'ios',
          project: '',
          packageName: null,
          isExpo: false,
          configuration: 'Debug',
          scheme: 'Missing',
          runtime: 'iOS-26-0',
          macos: null,
          android: null,
          swiftpmCache: join(area, 'swiftpm'),
          expectedFingerprint: provider === 'gradle' ? null : 'input-identity',
          optimizations: null,
          native:
            provider === 'gradle'
              ? {
                  provider,
                  sourceDigest: manifestDigest(manifest),
                  inputs: { complete: true, ignored: [], outputs: ['build', 'out/app'] },
                }
              : {
                  provider: 'xcode',
                  sourceDigest: manifestDigest(manifest),
                  cacheKey: 'artifact-identity',
                  arch: 'arm64',
                },
        };
        const runWorker = () =>
          spawnSync(process.execPath, [resolve('packages/stim-cli/dist/cli.mjs'), '__job', 'offload-worker', 'build'], {
            input: JSON.stringify(job),
            encoding: 'utf8',
            timeout: 15000,
            env: { ...process.env, STIM_HOME: join(area, 'home') },
          });
        const result = runWorker();
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        const records = result.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        assert.equal(records.at(-1).code, 'provider-mismatch', result.stdout + result.stderr);
        assert.equal(records.at(-1).ok, false);
        assert.equal(readFileSync(join(src, 'Main.swift'), 'utf8'), 'new');
        assert.deepEqual(readdirSync(join(src, 'Empty.bundle')), []);
        assert.equal(existsSync(join(src, 'ignored-secret')), false);
        assert.equal(existsSync(join(src, 'ignored-output')), false);
        assert.equal(existsSync(join(src, 'build', 'prior-task-output')), retained);
        assert.equal(existsSync(join(src, '.gradle', 'cache')), retained);
        assert.equal(existsSync(join(src, 'out/app/task-output')), retained);
        assert.equal(existsSync(join(src, 'out/README')), false);
        assert.equal(existsSync(join(area, 'out')), false);
        assert.equal(
          records.some((record) => record.phase === 'build'),
          false,
        );
        if (provider === 'xcode') {
          const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: src, encoding: 'utf8' });
          assert.equal(head.status, 0, head.stderr);
          assert.equal(spawnSync('git', ['ls-tree', 'HEAD'], { cwd: src, encoding: 'utf8' }).stdout, '');
          writeFileSync(join(src, 'Main.swift'), 'previous build mutation');
          const repeated = runWorker();
          assert.equal(repeated.status, 0, repeated.stderr);
          assert.equal(readFileSync(join(src, 'Main.swift'), 'utf8'), 'new');
          assert.equal(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: src, encoding: 'utf8' }).stdout, head.stdout);
        }
      } finally {
        rmSync(area, { recursive: true, force: true });
      }
    });

async function runNativeIdentityJob(area, prepareClient, workerEnv) {
  const saved = { PATH: process.env.PATH, STIM_HOME: process.env.STIM_HOME };
  try {
    const tools = join(area, 'tools');
    mkdirSync(tools);
    for (const name of ['xcodebuild', 'xcrun', 'xcode-select'])
      writeFileSync(join(tools, name), '#!/bin/sh\necho "fake $(basename "$0") $*"\n', { mode: 0o755 });
    process.env.PATH = `${tools}${delimiter}${process.env.PATH}`;
    process.env.STIM_HOME = join(area, 'client-home');
    const client = join(area, 'client');
    mkdirSync(client);
    spawnSync('git', ['init', '--quiet', client]);
    writeNativeXcodeProject(client);
    prepareClient(client);
    const unused = () => {
      throw new Error('Identity must not prepare or compile');
    };
    const recipe = nativeXcodeIosProject(client).artifact({
      root: client,
      logFile: join(area, 'client.ndjson'),
      configuration: 'Debug',
      target: {
        udid: null,
        destination: 'generic/platform=iOS Simulator',
        sdk: 'iphonesimulator',
        arch: 'arm64',
        keyArch: 'arm64',
        offloadRuntime: () => 'iOS-26-0',
        offloadRefusal: null,
      },
      device: null,
      optimizations: { compilationCache: false, swiftCompilationCache: null, prefixMapping: false },
      cache: { read: true, write: true, remote: false },
      phase: unused,
      note: unused,
      logWriter: unused,
      estimates: unused,
      step: unused,
      setPodsMs: unused,
    });
    const identity = await recipe.identity();
    assert.equal(identity.cacheIneligible, undefined, identity.cacheIneligible);
    const request = recipe.offload.request('iOS-26-0');
    const visible = [];
    const walk = (directory, prefix) => {
      for (const name of readdirSync(directory, { withFileTypes: true })) {
        if (name.name === '.git') continue;
        const path = prefix ? `${prefix}/${name.name}` : name.name;
        if (name.isDirectory()) walk(join(directory, name.name), path);
        else {
          const content = readFileSync(join(directory, name.name));
          visible.push({ path, kind: 'file', size: content.length, sha256: sha(content) });
        }
      }
    };
    walk(client, '');
    const manifest = await nativeTransferManifest(client, request.native.snapshot, visible);
    const blobs = join(area, 'blobs');
    for (const file of manifest.filter((each) => each.kind === 'file')) {
      const blob = join(blobs, file.sha256.slice(0, 2), file.sha256);
      mkdirSync(dirname(blob), { recursive: true });
      writeFileSync(blob, readFileSync(join(client, file.path)));
    }
    const job = {
      job: 'native-identity',
      area,
      blobs,
      manifest,
      platform: 'ios',
      project: '',
      packageName: null,
      isExpo: false,
      configuration: request.configuration,
      scheme: request.scheme,
      runtime: request.runtime,
      macos: null,
      android: null,
      swiftpmCache: join(area, 'swiftpm'),
      expectedFingerprint: identity.hash,
      optimizations: request.optimizations,
      native: {
        provider: 'xcode',
        sourceDigest: manifestDigest(manifest),
        cacheKey: request.native.cacheKey,
        arch: request.native.arch,
        parameters: request.native.snapshot.parameters,
      },
    };
    const result = spawnSync(
      process.execPath,
      [resolve('packages/stim-cli/dist/cli.mjs'), '__job', 'offload-worker', 'build'],
      {
        input: JSON.stringify(job),
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, STIM_HOME: join(area, 'home'), ...workerEnv },
      },
    );
    assert.equal(result.error, undefined);
    return {
      result,
      records: result.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    };
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('native worker refuses a compiler environment the client did not key before compiling', async () => {
  const area = realpathSync(mkdtempSync(join(tmpdir(), 'stim-native-identity-')));
  try {
    const { result, records } = await runNativeIdentityJob(area, () => {}, {
      SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'WORKER_ONLY',
    });
    assert.deepEqual(
      { code: records.at(-1).code, message: records.at(-1).message },
      {
        code: 'identity-mismatch',
        message:
          'This Mac keys the native build differently in parameters.environment.SWIFT_ACTIVE_COMPILATION_CONDITIONS.',
      },
      result.stdout + result.stderr,
    );
    assert.equal(
      records.some((record) => record.phase === 'build'),
      false,
    );
    assert.equal(existsSync(join(area, 'out')), false);
  } finally {
    rmSync(area, { recursive: true, force: true });
  }
});

test('native worker keys a tracked file that matches .gitignore like the client', async () => {
  const area = realpathSync(mkdtempSync(join(tmpdir(), 'stim-native-tracked-ignored-')));
  try {
    const { result, records } = await runNativeIdentityJob(
      area,
      (client) => {
        writeFileSync(join(client, '.gitignore'), 'Secrets.plist\n');
        writeFileSync(join(client, 'Secrets.plist'), 'tracked despite the ignore rule');
        spawnSync('git', ['-C', client, 'add', '-A']);
        spawnSync('git', ['-C', client, 'add', '-f', 'Secrets.plist']);
      },
      {},
    );
    assert.equal(
      readFileSync(join(area, 'src', 'Secrets.plist'), 'utf8'),
      'tracked despite the ignore rule',
      result.stdout + result.stderr,
    );
    assert.notEqual(records.at(-1).code, 'identity-mismatch', result.stdout + result.stderr);
    assert.equal(
      records.some((record) => record.phase === 'build'),
      true,
      result.stdout + result.stderr,
    );
  } finally {
    rmSync(area, { recursive: true, force: true });
  }
});

test('native Gradle worker reuses only its actual complete input identity without a fresh AGP model', async () => {
  const area = realpathSync(mkdtempSync(join(tmpdir(), 'stim-gradle-worker-cache-')));
  const saved = { ...process.env };
  const client = join(area, 'client');
  const worker = join(area, 'worker');
  const home = join(area, 'home');
  const actions = join(area, 'actions');
  const keptProperties = Buffer.from('org.gradle.parallel=true\nmarker=\xff\n', 'latin1');
  const oldProperties = Buffer.concat([Buffer.from('org.gradle.daemon.idletimeout=60000\n'), keptProperties]);
  const inactiveProperties = join(area, 'inactive-gradle', 'gradle.properties');
  const cli = resolve('packages/stim-cli/dist/cli.mjs');
  const write = (path, text, executable = false) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: executable ? 0o755 : 0o644 });
  };
  const command = (file, args, cwd = client) => {
    const result = spawnSync(file, args, { cwd, env: process.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  try {
    Object.assign(process.env, {
      STIM_HOME: home,
      STIM_BUILD_CACHE: join(area, 'cache'),
      HOME: join(area, 'user'),
      USERPROFILE: join(area, 'user'),
      JAVA_HOME: join(area, 'jdk'),
      ANDROID_HOME: join(area, 'sdk'),
      ANDROID_USER_HOME: join(area, 'user/.android'),
      GRADLE_USER_HOME: join(area, 'gradle'),
      STIM_FIXTURE_WORKER_ACTIONS: actions,
    });
    for (const name of ['ANDROID_PREFS_ROOT', 'ANDROID_SDK_HOME', 'TEST_TMPDIR']) delete process.env[name];
    write(join(client, 'settings.gradle'), "rootProject.name = 'worker-cache'\n");
    write(join(client, '.gitignore'), 'build/\napp/build/\n.gradle/\n');
    const inputs = { complete: true, ignored: [], outputs: ['build', 'app/build'] };
    const artifactInputs = { ...inputs, localFiles: [], environment: [] };
    write(
      join(client, '.stim.json'),
      JSON.stringify({ android: { artifactInputs }, optimizations: { android: { compilerCache: 'none' } } }),
    );
    write(
      join(client, 'gradlew'),
      `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
if (process.argv.includes('--stop')) {
  fs.appendFileSync(process.env.STIM_FIXTURE_WORKER_ACTIONS, 'stop\\n');
  process.exit(0);
}
const model = process.argv.find(arg => arg.startsWith('-Pstim.native.model='));
if (!model) process.exit(0);
if (!fs.readFileSync(path.join(process.env.GRADLE_USER_HOME, 'gradle.properties')).equals(Buffer.from(${JSON.stringify(keptProperties.toString('base64'))}, 'base64')))
  throw new Error('The selected home did not preserve its other properties while clearing the idle limit.');
const root = path.dirname(process.argv[1]);
fs.appendFileSync(process.env.STIM_FIXTURE_WORKER_ACTIONS, 'compile\\n');
const apk = path.join(root, 'app/build/app.apk');
fs.mkdirSync(path.dirname(apk), {recursive:true});
fs.writeFileSync(apk, 'fresh worker bytes');
const output = model.slice('-Pstim.native.model='.length);
fs.mkdirSync(path.dirname(output), {recursive:true});
fs.writeFileSync(output, JSON.stringify({schema:1,module:':app',variant:'debug',applicationId:'dev.stim.worker',sdkDirectory:process.env.ANDROID_HOME,elements:[{path:apk,filters:[]}],buildDirectories:[path.join(root,'build'),path.join(root,'app/build')]}));
console.log('BUILD SUCCESSFUL');
`,
      true,
    );
    write(join(area, 'jdk/release'), 'JAVA_VERSION="17"\n');
    write(join(area, 'gradle/gradle.properties'), oldProperties);
    write(inactiveProperties, oldProperties);
    write(join(area, 'sdk/build-tools/35.0.0/source.properties'), 'Pkg.Revision=35.0.0\n');
    write(
      join(area, 'sdk/build-tools/35.0.0/apksigner'),
      `#!${process.execPath}
if (process.argv.includes('--print-certs')) {
  require('node:fs').appendFileSync(process.env.STIM_FIXTURE_WORKER_ACTIONS, 'cache-inspect\\n');
  console.log('Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}');
}
`,
      true,
    );
    write(
      join(area, 'sdk/build-tools/35.0.0/aapt2'),
      `#!${process.execPath}
require('node:fs').appendFileSync(process.env.STIM_FIXTURE_WORKER_ACTIONS, 'cache-aapt2\\n');
console.log("package: name='dev.stim.worker' versionCode='1'");
`,
      true,
    );
    command(process.execPath, [cli, 'settings', 'set', 'iosSimulatorApp', 'stim-desktop']);
    command(process.execPath, [cli, 'settings', 'set', 'androidEmulatorApp', 'stim-desktop']);
    command('git', ['init', '--quiet']);
    command('git', ['add', '-A']);
    const transfer = await nativeGradleTransfer(client, inputs);
    const identity = await nativeGradleArtifactSnapshot(
      client,
      artifactInputs,
      { variant: 'debug', compilerCache: 'none', gradleBuildCache: true, pch: 'auto', cas: null },
      null,
      process.env,
    );
    const seed = join(area, 'seed.apk');
    write(seed, 'previous cached bytes');
    const cached = await nativeAndroidCache(process.env.ANDROID_HOME, null, () => 'dev.stim.worker').store({
      projectRoot: client,
      platform: 'android',
      key: identity.key,
      sourcePath: seed,
      overwrite: false,
      signal: new AbortController().signal,
    });
    assert.equal(typeof cached, 'string');
    const before = readFileSync(cached);
    write(actions, '');
    const blobs = join(area, 'blobs');
    for (const file of transfer.files.filter((entry) => entry.kind === 'file' || entry.kind === 'exec'))
      write(join(blobs, file.sha256.slice(0, 2), file.sha256), readFileSync(join(client, file.path)));
    const job = {
      job: 'native-cache-isolation',
      area: worker,
      blobs,
      manifest: transfer.files,
      platform: 'android',
      project: '',
      packageName: null,
      isExpo: false,
      configuration: null,
      scheme: null,
      runtime: null,
      macos: null,
      android: { variant: 'debug', abi: null, compilerCache: 'none', pch: 'auto', gradleBuildCache: true },
      swiftpmCache: join(area, 'swiftpm'),
      expectedFingerprint: null,
      optimizations: null,
      native: { provider: 'gradle', inputs, sourceDigest: transfer.digest },
    };
    const workerJdk = join(area, 'worker-jdk');
    write(join(workerJdk, 'release'), 'JAVA_VERSION="21"\n');
    let lastCompleted;
    const run = (id, { succeeds = true, policy = { read: true, write: true, remote: false }, jdk } = {}) => {
      const result = spawnSync(
        process.execPath,
        [resolve('packages/stim-cli/dist/cli.mjs'), '__job', 'offload-worker', 'build'],
        {
          input: JSON.stringify({
            ...job,
            job: id,
            ...(jdk ? { jdk } : {}),
            native: { ...job.native, ...(policy === null ? {} : { cache: { remote: false, ...policy } }) },
          }),
          env: { ...process.env, JAVA_HOME: workerJdk },
          encoding: 'utf8',
          timeout: 30000,
        },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const completed = result.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .at(-1);
      assert.equal(completed.ok, succeeds, result.stdout + result.stderr);
      lastCompleted = completed;
      if (!succeeds) return completed;
      assert.equal(completed.fingerprint, null);
      assert.equal(completed.androidPackage, 'dev.stim.worker');
      return readFileSync(join(worker, 'out', id, 'app.apk'));
    };
    const compilations = () =>
      readFileSync(actions, 'utf8')
        .split('\n')
        .filter((line) => line === 'compile').length;
    const fresh = run('first');
    assert.deepEqual(readFileSync(join(area, 'gradle/gradle.properties')), keptProperties);
    assert.deepEqual(readFileSync(inactiveProperties), oldProperties);
    let completedArtifact = lastCompleted.cacheArtifact;
    assert.ok(completedArtifact);
    const query = (declaration = inputs, android = job.android, jdk) => {
      const result = spawnSync(
        process.execPath,
        [resolve('packages/stim-cli/dist/cli.mjs'), '__job', 'offload-worker', 'native-gradle-artifact'],
        {
          input: JSON.stringify({
            root: join(worker, 'src'),
            receipt: completedArtifact.receipt,
            sourceDigest: transfer.digest,
            inputs: declaration,
            android,
            ...(jdk ? { jdk } : {}),
          }),
          env: { ...process.env, JAVA_HOME: workerJdk },
          encoding: 'utf8',
          timeout: 30000,
        },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout).identity;
    };
    const originalSource = readFileSync(join(worker, 'src/settings.gradle'));
    const beforeQuery = readFileSync(actions);
    write(join(worker, 'src/settings.gradle'), "rootProject.name = 'another-active-build'\n");
    assert.deepEqual(query(), completedArtifact.identity);
    assert.deepEqual(
      query({ outputs: inputs.outputs, ignored: inputs.ignored, complete: true }),
      completedArtifact.identity,
    );
    assert.equal(query(inputs, { ...job.android, variant: 'release' }), undefined);
    assert.deepEqual(readFileSync(actions), beforeQuery);
    writeFileSync(join(worker, 'src/settings.gradle'), originalSource);
    assert.equal(fresh.toString(), 'fresh worker bytes');
    assert.equal(compilations(), 1);
    assert.deepEqual(readFileSync(cached), before);
    rmSync(join(workspaceDir(join(worker, 'src')), 'gradle-build/native-apk-debug.json'));
    assert.deepEqual(run('reused'), fresh);
    assert.equal(compilations(), 1);
    write(join(workerJdk, 'release'), 'JAVA_VERSION="22"\n');
    assert.notDeepEqual(query(), completedArtifact.identity);
    assert.deepEqual(run('changed-jdk'), fresh);
    assert.equal(compilations(), 2);
    write(join(workerJdk, 'release'), 'JAVA_VERSION="23"\n');
    job.native.inputs = { ...inputs, outputs: ['build'] };
    const beforeRefusal = compilations();
    for (const id of ['refused-first', 'refused-again'])
      assert.equal(run(id, { succeeds: false }).code, 'source-moved');
    assert.equal(compilations(), beforeRefusal + 2);
    job.native.inputs = inputs;
    const beforeForced = compilations();
    assert.deepEqual(run('forced', { policy: { read: false, write: true } }), fresh);
    assert.equal(compilations(), beforeForced + 1);
    assert.deepEqual(run('forced-reused'), fresh);
    assert.equal(compilations(), beforeForced + 1);
    write(join(workerJdk, 'release'), 'JAVA_VERSION="24"\n');
    const beforeDisabled = compilations();
    assert.deepEqual(run('disabled', { policy: { read: false, write: false } }), fresh);
    assert.deepEqual(run('after-disabled'), fresh);
    assert.equal(compilations(), beforeDisabled + 2);
    const beforeLegacy = compilations();
    assert.deepEqual(run('legacy-first', { policy: null }), fresh);
    assert.deepEqual(run('legacy-again', { policy: null }), fresh);
    assert.equal(compilations(), beforeLegacy + 2);
    const alternateJdk = join(process.env.HOME, '.sdkman/candidates/java/fixture-17');
    write(join(alternateJdk, 'release'), 'JAVA_VERSION="17"\n');
    write(join(alternateJdk, 'bin/javac'), '', true);
    assert.deepEqual(run('alternate-jdk', { jdk: '17' }), fresh);
    completedArtifact = lastCompleted.cacheArtifact;
    assert.ok(completedArtifact);
    const beforeAlternateQuery = readFileSync(actions);
    assert.deepEqual(query(inputs, job.android, '17'), completedArtifact.identity);
    assert.notDeepEqual(query(inputs, job.android, '24'), completedArtifact.identity);
    assert.equal(query(inputs, job.android, '999'), null);
    assert.deepEqual(readFileSync(actions), beforeAlternateQuery);
    write(join(client, '.stim.json'), JSON.stringify({ optimizations: { android: { compilerCache: 'none' } } }));
    const undeclared = await nativeGradleTransfer(client, inputs);
    for (const file of undeclared.files.filter((entry) => entry.kind === 'file' || entry.kind === 'exec'))
      write(join(blobs, file.sha256.slice(0, 2), file.sha256), readFileSync(join(client, file.path)));
    job.manifest = undeclared.files;
    job.native.sourceDigest = undeclared.digest;
    const beforeUndeclared = compilations();
    assert.deepEqual(run('undeclared-first'), fresh);
    assert.deepEqual(run('undeclared-again'), fresh);
    assert.equal(compilations(), beforeUndeclared + 2);
    assert.equal(readFileSync(actions, 'utf8').includes('stop\n'), false);
    assert.deepEqual(readFileSync(inactiveProperties), oldProperties);
  } finally {
    try {
      if (existsSync(join(worker, 'src/settings.gradle')))
        command(process.execPath, [cli, 'stop'], join(worker, 'src'));
      command(process.execPath, [cli, 'stop']);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      rmSync(area, { recursive: true, force: true });
    }
  }
});

test('Android worker clears only its selected Node home before dependency work', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-worker-idle-')));
  try {
    const area = join(root, 'area');
    const gradle = join(root, 'gradle');
    const observed = join(root, 'installer.json');
    for (const path of [join(area, 'src'), gradle, join(root, 'home')]) mkdirSync(path, { recursive: true });
    const kept = 'other=true\n';
    const old = `org.gradle.daemon.idletimeout=60000\n${kept}`;
    writeFileSync(join(gradle, 'gradle.properties'), old);
    const name = 'owned-worker-idle';
    const version = '1.0.0';
    const files = [
      ['package.json', JSON.stringify({ name, version, private: true, scripts: { preinstall: 'node install.cjs' } })],
      [
        'package-lock.json',
        JSON.stringify({
          name,
          version,
          lockfileVersion: 3,
          requires: true,
          packages: { '': { name, version, hasInstallScript: true } },
        }),
      ],
      [
        'install.cjs',
        `require('node:fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({home:process.env.GRADLE_USER_HOME}));process.exit(1);`,
      ],
    ];
    const manifest = files.map(([path, text]) => {
      const digest = sha(text);
      const blob = join(root, 'blobs', digest.slice(0, 2), digest);
      mkdirSync(dirname(blob), { recursive: true });
      writeFileSync(blob, text);
      return { path, sha256: digest, size: Buffer.byteLength(text), kind: 'file' };
    });
    writeFileSync(
      join(root, 'home/config.json'),
      JSON.stringify({ iosSimulatorApp: 'stim-desktop', androidEmulatorApp: 'stim-desktop' }),
    );
    const run = () => {
      const result = spawnSync(
        process.execPath,
        [resolve('packages/stim-cli/dist/cli.mjs'), '__job', 'offload-worker', 'build'],
        {
          input: JSON.stringify({
            job: 'owned-idle',
            area,
            blobs: join(root, 'blobs'),
            manifest,
            platform: 'android',
            project: '',
            isExpo: false,
            fingerprintSchema: 2,
            fingerprintEnv: { set: {}, absent: [] },
            fingerprintNative: 'tracked',
            fingerprintLayout: { projectPath: null, gradleRoot: 'android', module: ':app' },
            fingerprintRuntime: { node: '22.22', evaluator: '0'.repeat(64), packages: {} },
            expectedSources: [],
          }),
          env: {
            ...process.env,
            STIM_HOME: join(root, 'home'),
            HOME: root,
            USERPROFILE: root,
            GRADLE_USER_HOME: gradle,
            npm_config_offline: 'true',
            npm_config_ignore_scripts: 'false',
            npm_config_audit: 'false',
            npm_config_fund: 'false',
            npm_config_update_notifier: 'false',
          },
          encoding: 'utf8',
          timeout: 15000,
        },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .at(-1);
    };
    assert.equal(run().code, 'deps-failed');
    const selected = JSON.parse(readFileSync(observed, 'utf8')).home;
    assert.equal(dirname(selected), gradle);
    const inactive = join(gradle, 'inactive');
    for (const path of [selected, inactive]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'gradle.properties'), old);
    }
    assert.equal(run().code, 'deps-failed');
    assert.equal(JSON.parse(readFileSync(observed, 'utf8')).home, selected);
    assert.equal(readFileSync(join(selected, 'gradle.properties'), 'utf8'), kept);
    assert.equal(readFileSync(join(gradle, 'gradle.properties'), 'utf8'), old);
    assert.equal(readFileSync(join(inactive, 'gradle.properties'), 'utf8'), old);
    rmSync(join(selected, 'gradle.properties'));
    mkdirSync(join(selected, 'gradle.properties'));
    rmSync(observed);
    assert.equal(run().code, 'worker-crashed');
    assert.equal(existsSync(observed), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
