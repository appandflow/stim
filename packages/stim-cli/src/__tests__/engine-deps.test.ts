import assert from 'node:assert';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { withAmbientContext } from '@stim-cli/core';
import { readClaimSet, releaseClaim, tryAcquireClaim } from '@stim-cli/core/ownership-claim';
import { processContext } from '../cli-operation.ts';
import {
  DEPS_ERROR,
  extractPodDiagnostics,
  podConflictNames,
  runCaptured,
  runPodInstall,
  parseLoginRubyEnv,
  podEnvForRuby,
  podsAreStale,
  readPodState,
} from '../engine/deps.ts';
import { makeChildProcess, makeError, makeWriter } from './_factories.ts';
import { testContext } from './_context.ts';

type WriteRecord = { src: string; level: string; msg: string };

type SpawnCall = { cmd: string; args: string[]; opts: Record<string, unknown> };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-deps-'));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('STIM_HOME', join(root, 'home'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fakePodChild({
  lines = [],
  code = 0,
  signal = null,
  error = null,
}: {
  lines?: string[];
  code?: number;
  signal?: NodeJS.Signals | null;
  error?: Error | null;
} = {}) {
  const child = makeChildProcess({ pid: 4242 });
  setImmediate(() => {
    for (const line of lines) child.stdout?.emit('data', `${line}\n`);
    if (error) child.emit('error', error);
    else child.emit('exit', code, signal);
  });
  return child;
}

function collectingWriter() {
  const records: WriteRecord[] = [];
  const writer = makeWriter({
    write: (r: WriteRecord) => {
      records.push(r);
      return true;
    },
  });
  return Object.assign(writer, { records });
}

describe('podEnvForRuby (#43, #44)', () => {
  test("uses rvm's default Ruby without reading the login shell when the project pins none", () => {
    const rvm = join('/home/u', '.rvm');
    const gems = join(rvm, 'gems', 'ruby-3.4.8');
    const ruby = join(rvm, 'rubies', 'ruby-3.4.8', 'bin');
    const env = podEnvForRuby(null, {
      env: { PATH: '/usr/bin' },
      home: '/home/u',
      exists: (p) => p === ruby || p === join(gems, 'bin'),
      read: (p) => (p === join(rvm, 'config', 'alias') ? 'default=ruby-3.4.8\n' : null),
      loginEnv: () => {
        throw new Error('login shell must not be read when rvm names a default Ruby');
      },
    });
    expect(env.PATH).toBe([join(gems, 'bin'), ruby, '/usr/bin'].join(delimiter));
    expect(env.GEM_HOME).toBe(gems);
    expect(env.GEM_PATH).toBe([gems, `${gems}@global`].join(delimiter));
  });

  describe.skipIf(process.platform === 'win32')('login-shell Ruby, read only on darwin', () => {
    test('keeps the caller PATH order and adds only login Ruby directories it lacks', () => {
      const login = { PATH: '/usr/bin:/gems/bin:/opt/ruby/bin:/usr/local/bin', GEM_HOME: '/gems' };
      const env = podEnvForRuby(null, {
        env: { PATH: '/agent/bin:/usr/local/bin:/usr/bin' },
        home: '/home/u',
        exists: (p) => p === '/usr/bin/ruby' || p === '/opt/ruby/bin/ruby' || p === '/usr/local/bin/pod',
        loginEnv: () => login,
      });
      expect(env.PATH).toBe(['/gems/bin', '/opt/ruby/bin', '/agent/bin', '/usr/local/bin', '/usr/bin'].join(delimiter));
    });
  });

  test('parseLoginRubyEnv ignores shell banners and empty values', () => {
    const out = 'motd\n\n@@ruby-env-begin@@\nPATH=/a:/b\nGEM_HOME=\nGEM_PATH=/g\n@@ruby-env-end@@\n';
    expect(parseLoginRubyEnv(out)).toEqual({ PATH: '/a:/b', GEM_PATH: '/g' });
    expect(parseLoginRubyEnv('nothing here')).toBeNull();
    expect(parseLoginRubyEnv('@@ruby-env-begin@@\nPATH=/a\n')).toBeNull();
  });
});

test('runCaptured includes stdout and stderr delivered after the build step exits', async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = makeChildProcess({ stdout, stderr });
  const writer = collectingWriter();
  const pending = runCaptured({
    cmd: 'fixture',
    args: [],
    cwd: root,
    env: {},
    event: 'fixture',
    logWriter: writer,
    spawn: () => child,
    now: Date.now,
    heartbeatMs: 500,
    onHeartbeat: () => {},
  });

  child.emit('exit', 1, null);
  await Promise.resolve();
  stdout.end('last stdout\n');
  stderr.end('last stderr');
  child.emit('close', 1, null);

  expect(await pending).toMatchObject({ code: 1, transcript: ['last stdout', 'last stderr'] });
  expect(writer.records.map((record) => record.msg)).toEqual(['last stdout', 'last stderr']);
});

test('runCaptured stops collecting when a descendant keeps stderr open', async () => {
  const stderr = new PassThrough();
  const child = makeChildProcess({ stderr });
  const writer = collectingWriter();
  const pending = runCaptured({
    cmd: 'fixture',
    args: [],
    cwd: root,
    env: {},
    event: 'fixture',
    logWriter: writer,
    spawn: () => child,
    now: Date.now,
    heartbeatMs: 500,
    onHeartbeat: () => {},
  });

  stderr.write('available stderr');
  child.emit('exit', 1, null);
  const result = await pending;
  try {
    stderr.write('\nunrelated output\n');
    expect(result).toMatchObject({ code: 1, transcript: ['available stderr'] });
    expect(writer.records.map((record) => record.msg)).toEqual(['available stderr']);
  } finally {
    stderr.end();
  }
});

describe('runPodInstall', () => {
  test('another workspace waits for the shared CocoaPods cache even across Stim homes', async () => {
    const other = join(root, 'other');
    mkdirSync(join(root, 'ios'));
    mkdirSync(join(other, 'ios'), { recursive: true });
    const first = makeChildProcess();
    const installing = withAmbientContext(testContext(), () => runPodInstall(root, null, { spawnFn: () => first }));
    await vi.advanceTimersByTimeAsync(0);

    const spawn = vi.fn<() => typeof first>(() => fakePodChild());
    const progress: string[] = [];
    const queued = withAmbientContext(testContext({ home: join(root, 'other-home') }), () =>
      runPodInstall(other, null, { spawnFn: spawn, onHeartbeat: (line) => progress.push(line) }),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(spawn).not.toHaveBeenCalled();
    expect(progress).toEqual([expect.stringMatching(/waiting.*CocoaPods/)]);

    first.emit('exit', 1, null);
    expect((await installing).failed).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect((await queued).ok).toBe(true);
    expect(spawn).toHaveBeenCalledOnce();
  });

  test('cancelling a wait for the CocoaPods cache never starts the installer', async () => {
    mkdirSync(join(root, 'ios'));
    const first = makeChildProcess();
    const installing = runPodInstall(root, null, { spawnFn: () => first });
    await vi.advanceTimersByTimeAsync(0);
    const controller = new AbortController();
    const spawn = vi.fn<() => typeof first>(() => fakePodChild());
    const queued = withAmbientContext(testContext({ signal: controller.signal }), () =>
      runPodInstall(root, null, { spawnFn: spawn, onHeartbeat: () => controller.abort() }),
    );
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    first.emit('exit', 0, null);
    await installing;
    expect(spawn).not.toHaveBeenCalled();
  });

  test('uses HOME from the ambient environment for the CocoaPods lock root', async () => {
    mkdirSync(join(root, 'ios'));
    const customHome = join(root, 'custom-home');
    const customLock = join(customHome, '.stim', 'machine', 'cocoapods.lock');
    const hold = tryAcquireClaim({ root: customLock, mode: 'exclusive', label: 'cocoapods lock' });
    assert(hold.acquired);
    const spawn = vi.fn<() => ReturnType<typeof fakePodChild>>(() => fakePodChild());
    const progress: string[] = [];
    const queued = withAmbientContext(
      testContext({ env: { ...process.env, HOME: customHome, USERPROFILE: customHome } }),
      () => runPodInstall(root, null, { spawnFn: spawn, onHeartbeat: (line) => progress.push(line) }),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(spawn).not.toHaveBeenCalled();
    expect(progress).toEqual([expect.stringMatching(/waiting.*CocoaPods/)]);
    expect(existsSync(join(root, '.stim', 'machine', 'cocoapods.lock'))).toBe(false);

    releaseClaim(hold.acquired);
    await vi.advanceTimersByTimeAsync(100);
    expect((await queued).ok).toBe(true);
    expect(spawn).toHaveBeenCalledOnce();
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'wraps an unwritable CocoaPods lock directory as ClaimUnavailableError',
    async () => {
      mkdirSync(join(root, 'ios'));
      const machineDir = join(root, '.stim', 'machine');
      mkdirSync(machineDir, { recursive: true });
      chmodSync(machineDir, 0o500);
      try {
        await expect(runPodInstall(root, null, { spawnFn: () => fakePodChild() })).rejects.toMatchObject({
          code: 'STIM_CLAIM_UNAVAILABLE',
          message: expect.stringContaining(join(machineDir, 'cocoapods.lock')),
        });
      } finally {
        chmodSync(machineDir, 0o700);
      }
    },
  );

  test('records the spawned pod child on the CocoaPods lock claim when an ambient context is active', async () => {
    mkdirSync(join(root, 'ios'));
    const child = makeChildProcess({ pid: process.pid });
    const context = processContext(root, new AbortController().signal);
    const pending = withAmbientContext(context, () => runPodInstall(root, null, { spawnFn: () => child }));
    await vi.advanceTimersByTimeAsync(0);
    const lockPath = join(root, '.stim', 'machine', 'cocoapods.lock');
    expect(readClaimSet(lockPath).live).toMatchObject([{ child: { pid: process.pid } }]);
    child.emit('exit', 0, null);
    expect((await pending).ok).toBe(true);
  });

  test("a `pods` heartbeat carries this project's last pod install when stats have one", async () => {
    mkdirSync(join(root, 'ios'), { recursive: true });
    const beats: string[] = [];
    const child = makeChildProcess({ pid: 4243 });
    const pending = runPodInstall(root, collectingWriter(), {
      spawnFn: () => {
        setTimeout(() => child.emit('exit', 0, null), 120);
        return child;
      },
      heartbeatMs: 25,
      estimateMs: 100_000,
      onHeartbeat: (l: string) => beats.push(l),
    });
    await vi.advanceTimersByTimeAsync(120);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(beats[0]).toMatch(/^ {2}pods\s+still installing \(\d+s of ~1m40s\)$/);
  });

  test('an ENOENT delivered as a spawn `error` event is recognized the same way', async () => {
    mkdirSync(join(root, 'ios'), { recursive: true });
    const err = makeError('spawn pod ENOENT', { code: 'ENOENT' });
    const result = await runPodInstall(root, collectingWriter(), {
      spawnFn: () => fakePodChild({ error: err }),
    });
    expect(result.reason).toMatch(/CocoaPods is not installed/);
  });
});

describe('runPodInstall build configuration markers (#4377)', () => {
  const MARKER = '.last_build_configuration';
  const markerPath = (pod: string) => join(root, 'ios', 'Pods', pod, MARKER);

  function installPod(pod: string, marker: string | null) {
    mkdirSync(join(root, 'ios', 'Pods', pod, 'React.xcframework'), { recursive: true });
    if (marker !== null) writeFileSync(markerPath(pod), marker);
  }

  test('puts the marker back when pod install fails after cleaning', async () => {
    installPod('React-Core-prebuilt', 'Release');
    const result = await runPodInstall(root, collectingWriter(), {
      spawnFn: () => {
        rmSync(markerPath('React-Core-prebuilt'));
        return fakePodChild({ code: 1 });
      },
    });
    expect(result.failed).toBe(true);
    expect(readFileSync(markerPath('React-Core-prebuilt'), 'utf-8')).toBe('Release');
  });
});

describe('runPodInstall through bundler (#137)', () => {
  const COCOAPODS_LOCK = [
    'GEM',
    '  remote: https://rubygems.org/',
    '  specs:',
    '    activesupport (7.2.3.2)',
    '    cocoapods (1.15.2)',
    '      cocoapods-core (= 1.15.2)',
    '    cocoapods-core (1.15.2)',
    '',
    'DEPENDENCIES',
    '  cocoapods (~> 1.15)',
    '',
  ].join('\n');

  function pinnedProject({ lock = COCOAPODS_LOCK, at = '.' }: { lock?: string | null; at?: string } = {}) {
    mkdirSync(join(root, 'ios'), { recursive: true });
    writeFileSync(join(root, at, 'Gemfile'), "source 'https://rubygems.org'\ngem 'cocoapods'\n");
    if (lock !== null) writeFileSync(join(root, at, 'Gemfile.lock'), lock);
  }

  function router(
    calls: SpawnCall[],
    replies: Record<string, () => ReturnType<typeof fakePodChild>>,
  ): (cmd: string, args: string[], opts: Record<string, unknown>) => ReturnType<typeof fakePodChild> {
    return (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const key = [cmd, ...args].join(' ');
      const reply = replies[key];
      if (!reply) throw new Error(`unexpected spawn: ${key}`);
      return reply();
    };
  }

  const ok = () => fakePodChild({ lines: ['Pod installation complete!'] });

  test('bundler never gets to write the lockfile: --dry-run on check, BUNDLE_FROZEN on every spawn', async () => {
    pinnedProject();
    const calls: SpawnCall[] = [];
    await runPodInstall(root, collectingWriter(), {
      spawnFn: router(calls, {
        'bundle check --dry-run': () => fakePodChild({ code: 1, lines: ['The following gems are missing'] }),
        'bundle install': ok,
        'bundle exec pod install': ok,
      }),
    });
    expect(calls.map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
      'bundle check --dry-run',
      'bundle install',
      'bundle exec pod install',
    ]);
    for (const call of calls) {
      const env = call.opts.env as NodeJS.ProcessEnv;
      expect(env.BUNDLE_FROZEN).toBe('true');
      expect(env.BUNDLE_GEMFILE).toBe(join(root, 'Gemfile'));
      expect(env.FORCE_COLOR).toBe('0');
      expect(env.CLICOLOR).toBe('0');
    }
  });

  test('no `bundle` on PATH falls back to plain `pod install` with a note, not a failure', async () => {
    pinnedProject();
    const calls: SpawnCall[] = [];
    const result = await runPodInstall(root, collectingWriter(), {
      spawnFn: (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        if (cmd === 'bundle') throw makeError('spawn bundle ENOENT', { code: 'ENOENT' });
        return ok();
      },
    });
    expect(result.ok).toBe(true);
    expect(result.command).toBe('pod install');
    expect(result.failed).toBe(undefined);
    expect(result.notes?.join('\n')).toMatch(/`bundle` is not on PATH/);
    expect(calls.map((c) => c.cmd)).toEqual(['bundle', 'pod']);
    const podEnvOnly = calls[1]?.opts.env as NodeJS.ProcessEnv;
    expect(podEnvOnly.BUNDLE_FROZEN).toBe(undefined);
    expect(podEnvOnly.BUNDLE_GEMFILE).toBe(undefined);
  });

  test('a failed `bundle install` fails the run with STIM_DEPS_FAILED and never runs pods', async () => {
    pinnedProject();
    writeFileSync(join(root, '.ruby-version'), 'ruby-3.4.1\n');
    const calls: SpawnCall[] = [];
    const result = await runPodInstall(root, collectingWriter(), {
      spawnFn: router(calls, {
        'bundle check --dry-run': () => fakePodChild({ code: 1 }),
        'bundle install': () =>
          fakePodChild({ code: 5, lines: ["Could not find gem 'activesupport (= 7.1.3)' in locally installed gems."] }),
      }),
    });
    expect(result.failed).toBe(true);
    expect(result.code).toBe(DEPS_ERROR);
    expect(result.reason).toMatch(/`bundle install` failed \(exit code 5\)/);
    expect(result.remedy).toMatch(/ruby 3\.4\.1/);
    expect(result.remedy).toMatch(/bundle install/);
    assert(result.lastLines);
    expect(result.lastLines.join('\n')).toMatch(/Could not find gem/);
    expect(calls.map((c) => c.cmd)).toEqual(['bundle', 'bundle']);
  });

  test('a frozen-mode refusal from `bundle exec pod install` gets the same remedy', async () => {
    pinnedProject();
    const result = await runPodInstall(root, collectingWriter(), {
      spawnFn: router([], {
        'bundle check --dry-run': () => fakePodChild({ lines: ['satisfied'] }),
        'bundle exec pod install': () =>
          fakePodChild({
            code: 1,
            lines: [
              "definition.rb:469:in 'ensure_equivalent_gemfile_and_lockfile': the lockfile can't be updated because frozen mode is set (Bundler::ProductionError)",
            ],
          }),
      }),
    });
    expect(result.failed).toBe(true);
    expect(result.command).toBe('bundle exec pod install');
    expect(result.reason).toMatch(/`bundle exec pod install` failed \(exit code 1\)/);
    expect(result.remedy).toMatch(/BUNDLE_FROZEN/);
  });

  test('a bundle without the pinned pod binary points at the bundle that is actually loaded', async () => {
    pinnedProject();
    const result = await runPodInstall(root, collectingWriter(), {
      spawnFn: router([], {
        'bundle check --dry-run': () => fakePodChild({ lines: ['satisfied'] }),
        'bundle exec pod install': () =>
          fakePodChild({
            code: 1,
            lines: [
              "can't find executable pod for gem cocoapods. cocoapods is not currently included in the bundle, perhaps you meant to add it to your Gemfile? (Gem::Exception)",
            ],
          }),
      }),
    });
    expect(result.failed).toBe(true);
    expect(result.remedy).toMatch(/resolves cocoapods/);
    expect(result.remedy).toMatch(/belong to a different Gemfile/);
    expect(result.remedy).toMatch(/bundle exec pod --version/);
    expect(result.remedy).not.toMatch(/remove .*Gemfile\.lock/);
  });

  test('an ENOENT at the pod step in the bundler branch names `bundle`, not CocoaPods', async () => {
    pinnedProject();
    const result = await runPodInstall(root, collectingWriter(), {
      spawnFn: (_cmd, args) => {
        if (args[0] === 'check') return fakePodChild({ lines: ['satisfied'] });
        throw makeError('spawn bundle ENOENT', { code: 'ENOENT' });
      },
    });
    expect(result.failed).toBe(true);
    expect(result.code).toBe(DEPS_ERROR);
    expect(result.reason).toMatch(/Bundler is not installed/);
    expect(result.reason).not.toMatch(/CocoaPods is not installed/);
    expect(result.remedy).toMatch(/gem install bundler/);
  });

  test('`bundle install` reports the project-local BUNDLE_PATH it filled, and only that', async () => {
    pinnedProject();
    mkdirSync(join(root, '.bundle'), { recursive: true });
    writeFileSync(join(root, '.bundle', 'config'), 'BUNDLE_PATH: "vendor/bundle"\nBUNDLE_FORCE_RUBY_PLATFORM: 1\n');
    const withPath = await runPodInstall(root, collectingWriter(), {
      spawnFn: router([], {
        'bundle check --dry-run': () => fakePodChild({ code: 1 }),
        'bundle install': ok,
        'bundle exec pod install': ok,
      }),
    });
    expect(withPath.notes?.join('\n')).toContain(`gems in ${join('vendor', 'bundle')}${sep}`);
    expect(withPath.notes?.join('\n')).toMatch(/Gemfile\.lock itself is never written/);

    writeFileSync(join(root, '.bundle', 'config'), 'BUNDLE_PATH: "/opt/gems"\n');
    const outside = await runPodInstall(root, collectingWriter(), {
      spawnFn: router([], {
        'bundle check --dry-run': () => fakePodChild({ code: 1 }),
        'bundle install': ok,
        'bundle exec pod install': ok,
      }),
    });
    expect(outside.notes).toEqual([]);

    writeFileSync(join(root, '.bundle', 'config'), 'BUNDLE_PATH: "~/gems-probe"\n');
    const home = await runPodInstall(root, collectingWriter(), {
      spawnFn: router([], {
        'bundle check --dry-run': () => fakePodChild({ code: 1 }),
        'bundle install': ok,
        'bundle exec pod install': ok,
      }),
    });
    expect(home.notes).toEqual([]);
  });
});

describe('podsAreStale against the PODFILE CHECKSUM (#7076)', () => {
  const PODFILE = "platform :ios, '16.0'\ntarget 'Fixture' do\nend\n";
  const lock =
    'PODS:\n  - Fixture (1.0.0)\n\nPODFILE CHECKSUM: c52a6acd1c7f86724ca3b972047216f2f95e89a8\n\nCOCOAPODS: 1.16.2\n';
  const verdict = (podfile: string, lockText = lock) => {
    const ios = join(root, 'ios');
    mkdirSync(join(ios, 'Pods'), { recursive: true });
    writeFileSync(join(ios, 'Podfile'), podfile);
    writeFileSync(join(ios, 'Podfile.lock'), lockText);
    writeFileSync(join(ios, 'Pods', 'Manifest.lock'), lockText);
    const state = readPodState(root);
    return podsAreStale(state.lockText, state.manifestText, state.dir, state.podfileChecksum);
  };

  test.each([
    ['the Podfile pod install hashed', PODFILE, lock],
    ['a lock with no PODFILE CHECKSUM', `${PODFILE}pod 'Extra'\n`, 'PODS:\n  - Fixture (1.0.0)\n'],
  ])('%s is current', (_, podfile, lockText) => {
    expect(verdict(podfile, lockText)).toEqual({ stale: false });
  });

  test('an edited Podfile is stale even though Podfile.lock and Manifest.lock agree', () => {
    expect(verdict(`${PODFILE}pod 'Extra'\n`)).toEqual({
      stale: true,
      reason: 'ios/Podfile changed since pod install wrote ios/Podfile.lock',
    });
  });
});

describe('extractPodDiagnostics', () => {
  test('a resolver conflict block is captured whole, generic advice excluded (case 3)', () => {
    const block = [
      '[!] CocoaPods could not find compatible versions for pod "GoogleUtilities":',
      '  In snapshot (Podfile.lock):',
      '    GoogleUtilities (= 13.6.1)',
      '  In Podfile:',
      '    FirebaseCoreInternal was resolved to 9.6.0, which depends on',
      '      GoogleUtilities (= 13.6.3)',
    ];
    const transcript = [
      'Analyzing dependencies',
      ...block,
      '',
      'You have either:',
      ' * out-of-date source repos which you can update with `pod repo update` or with `pod install --repo-update`.',
      ' * changed the constraints of dependency `GoogleUtilities` inside your development pod.',
    ].join('\n');
    const extracted = extractPodDiagnostics(transcript);
    assert(extracted);
    expect(extracted.source).toBe('cocoapods');
    expect(extracted.lines).toEqual(block);
  });

  test('a Ruby crash extracts the exception head and its prologue, never the frames (case 2)', () => {
    const rubyRoot = '/opt/homebrew/Cellar/ruby/3.4.1/lib/ruby/3.4.0';
    const transcript = [
      'Could not find proper version of cocoapods (1.15.2) in any of the sources',
      'Run `bundle install` to install missing gems.',
      `${rubyRoot}/rubygems/specification.rb:1408:in 'Gem::Specification.gem': Could not find 'minitest' (>= 5.1) among 81 total gem(s) (Gem::MissingSpecError)`,
      `\tfrom ${rubyRoot}/rubygems.rb:239:in 'block in Gem.find_and_activate_spec_for_exe'`,
      `\tfrom ${rubyRoot}/rubygems.rb:238:in 'Thread::Mutex#synchronize'`,
      `\tfrom ${rubyRoot}/rubygems.rb:238:in 'Gem.find_and_activate_spec_for_exe'`,
      `\tfrom ${rubyRoot}/rubygems.rb:282:in 'Gem.activate_and_load_bin_path'`,
      "\tfrom /opt/homebrew/bin/pod:25:in '<main>'",
    ].join('\n');
    const extracted = extractPodDiagnostics(transcript);
    assert(extracted);
    expect(extracted.source).toBe('ruby');
    expect(extracted.lines).toEqual([
      'Could not find proper version of cocoapods (1.15.2) in any of the sources',
      'Run `bundle install` to install missing gems.',
      `${rubyRoot}/rubygems/specification.rb:1408:in 'Gem::Specification.gem': Could not find 'minitest' (>= 5.1) among 81 total gem(s) (Gem::MissingSpecError)`,
    ]);
  });

  test('the cap falls on the warnings at the end, never the error at the front', () => {
    const transcript = [
      '[!] The one line that matters',
      ...Array.from({ length: 20 }, (_, i) => `[!] [Expo] package-${i} was not linked: requires iOS 16.4`),
    ].join('\n');
    const extracted = extractPodDiagnostics(transcript);
    assert(extracted);
    expect(extracted.lines).toHaveLength(16);
    expect(extracted.lines[0]).toBe('[!] The one line that matters');
    expect(extracted.lines[15]).toBe('(+6 more [!] lines in the build log)');
  });

  test('skips the CocoaPods crash banner to extract the ### Error section', () => {
    const transcript = [
      '### Error',
      '```',
      'Errno::ENOENT - No such file or directory @ apply2files - /tmp/Caches/CocoaPods/a.lock',
      '```',
      '[!] Oh no, an error occurred.',
      '',
      'Search for existing GitHub issues similar to yours:',
      'https://github.com/CocoaPods/CocoaPods/search?q=ENOENT',
    ].join('\n');
    const extracted = extractPodDiagnostics(transcript);
    assert(extracted);
    expect(extracted.source).toBe('cocoapods');
    expect(extracted.lines).toEqual([
      'Errno::ENOENT - No such file or directory @ apply2files - /tmp/Caches/CocoaPods/a.lock',
    ]);
  });

  test('matches Ruby 3.4 <internal:...rb> LoadError heads', () => {
    const transcript = [
      "<internal:/Users/dev/.rvm/rubies/ruby-3.4.8/lib/ruby/3.4.0/rubygems/core_ext/kernel_require.rb>:136:in 'Kernel#require': linked to incompatible /Users/dev/.rvm/rubies/ruby-3.3.10/lib/libruby.3.3.dylib - /Users/dev/.rvm/gems/ruby-3.4.8/gems/bigdecimal-4.1.3/lib/bigdecimal.bundle (LoadError)",
      "\tfrom <internal:/Users/dev/.rvm/rubies/ruby-3.4.8/lib/ruby/3.4.0/rubygems/core_ext/kernel_require.rb>:136:in 'Kernel#require'",
    ].join('\n');
    const extracted = extractPodDiagnostics(transcript);
    assert(extracted);
    expect(extracted.source).toBe('ruby');
    expect(extracted.lines[0]).toContain('bigdecimal.bundle (LoadError)');
  });
});

test('podEnvForRuby replaces non-UTF-8 locales with en_US.UTF-8', () => {
  const env = podEnvForRuby(null, {
    env: { PATH: '/usr/bin', LANG: 'C', LC_ALL: 'POSIX', GEM_HOME: '/gems' },
    home: '/home/u',
    exists: () => false,
  });
  expect(env.LANG).toBe('en_US.UTF-8');
  expect(env.LC_ALL).toBe('en_US.UTF-8');
});

test('runPodInstall gives a gem pristine remedy for incompatible libruby LoadError', async () => {
  mkdirSync(join(root, 'ios'), { recursive: true });
  const result = await runPodInstall(root, collectingWriter(), {
    spawnFn: () =>
      fakePodChild({
        code: 1,
        lines: [
          "<internal:/ruby/kernel_require.rb>:136:in 'Kernel#require': linked to incompatible /ruby-3.3/libruby.3.3.dylib - /gems/ruby-3.4/bigdecimal-4.1.3/lib/bigdecimal.bundle (LoadError)",
        ],
      }),
  });
  expect(result.failed).toBe(true);
  expect(result.remedy).toContain('gem pristine bigdecimal');
});

describe('podConflictNames', () => {
  const conflict = (pods: string) =>
    [
      '[NitroModules] Found react-native 0.86.3 (86)',
      `[!] CocoaPods could not find compatible versions for pod${pods.includes(',') ? 's' : ''} ${pods}:`,
      '  In snapshot (Podfile.lock):',
      '    FirebaseCoreExtension (= 12.8.0)',
      '',
      'You have either:',
      ' * changed the constraints of dependency `FirebaseCoreExtension` inside your development pod `RNFBMessaging`.',
      "   You should run `pod update FirebaseCoreExtension` to apply changes you've made.",
    ].join('\n');

  test.each([
    ['a conflict names one pod', conflict('"FirebaseCoreExtension"'), ['FirebaseCoreExtension']],
    ['a subspec is named by its pod', conflict('"Firebase/Core"'), ['Firebase']],
    [
      'several pods are listed once each',
      conflict('"GoogleUtilities", "FirebaseCore", "GoogleUtilities"'),
      ['GoogleUtilities', 'FirebaseCore'],
    ],
    ['a name that could be read as an option is dropped', conflict('"-Dx", "Real"'), ['Real']],
    ['other resolver failures name none', '[!] Unable to find a specifier for the `Foo` pod', []],
  ])('%s', (_name, transcript, names) => {
    expect(podConflictNames(transcript)).toEqual(names);
  });

  test('a failed pod install reports the conflicting pods, and the requested pod arguments run', async () => {
    mkdirSync(join(root, 'ios'), { recursive: true });
    const calls: SpawnCall[] = [];
    const result = await runPodInstall(root, collectingWriter(), {
      podArgs: ['install', '--clean-install'],
      spawnFn: (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return fakePodChild({
          lines: ['[!] CocoaPods could not find compatible versions for pod "FirebaseCoreExtension":'],
          code: 1,
        });
      },
    });
    expect(calls[0]).toMatchObject({ cmd: 'pod', args: ['install', '--clean-install'] });
    expect(result).toMatchObject({
      failed: true,
      command: 'pod install --clean-install',
      conflictPods: ['FirebaseCoreExtension'],
    });
  });
});
