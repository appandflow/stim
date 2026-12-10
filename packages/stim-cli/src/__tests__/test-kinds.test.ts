import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectKinds, namedKinds, scriptRunsKinds, skipScriptKinds } from '../engine/test-kinds.ts';

test.each([
  { words: ['js'], expected: { kinds: ['js'] } },
  {
    words: ['e2e', 'js', 'e2e-ios'],
    expected: { kinds: ['e2e-ios', 'e2e-android', 'js'] },
    why: 'e2e stands for both e2e kinds, the order given is kept and repeats are dropped',
  },
  { words: ['js', 'npx', 'jest'], expected: { unknown: 'npx' }, why: 'a command word is not a kind' },
  { words: ['JS'], expected: { unknown: 'JS' }, why: 'kind names are exact' },
])('namedKinds($words)', ({ words, expected }) => {
  expect(namedKinds(words)).toEqual(expected);
});

test.each([
  { script: 'jest --ci', expected: {} },
  {
    script: 'vitest run; cd android && ./gradlew testDebugUnitTest',
    expected: { android: 'gradlew', 'android-device': 'gradlew' },
  },
  { script: 'jest --testPathIgnorePatterns=e2e-cargo-test', expected: {}, why: 'only whole runner words count' },
  { script: 'cargo fmt --check && vitest run', expected: {}, why: 'non-test Cargo subcommands do not run Rust tests' },
  { script: 'vitest run && cargo test --no-run', expected: {}, why: 'compile-only cargo test does not execute tests' },
  {
    script: 'vitest run && cargo test --timings --no-run',
    expected: {},
    why: 'bare --timings does not consume --no-run as its value',
  },
  {
    script: 'vitest run && cargo nextest run --no-run',
    expected: {},
    why: 'compile-only nextest does not execute tests',
  },
  { script: 'vitest run && cargo test -- --list', expected: {}, why: 'listing tests does not execute them' },
  {
    script: 'vitest run && cargo test --doc',
    expected: {},
    why: 'doctest-only cargo test does not run unit or integration tests',
  },
  {
    script: 'vitest run && cargo test --all-targets',
    expected: {},
    why: '--all-targets omits doctests in cargo test',
  },
  {
    script: 'vitest run && cargo test --release',
    expected: {},
    why: 'a release profile changes cfg(debug_assertions) and does not cover the default test profile',
  },
  {
    script: 'vitest run && cargo test -p smoke',
    expected: {},
    why: 'package-filtered cargo test does not cover the workspace',
  },
  {
    script: 'vitest run && cargo test smoke',
    expected: {},
    why: 'positional filter does not run the full suite',
  },
  {
    script: 'vitest run && cargo test --manifest-path smoke/Cargo.toml',
    expected: {},
    why: 'manifest-path targets a single crate rather than the full workspace',
  },
  {
    script: 'cd smoke && cargo test',
    expected: {},
    why: 'changing directory narrows cargo test to a subdirectory',
  },
  {
    script: 'vitest run && cargo nextest run --partition=hash:1/2',
    expected: {},
    why: 'partitioned nextest runs only a shard',
  },
  {
    script: 'vitest run && cargo nextest run --run-ignored=only',
    expected: {},
    why: 'ignored-only nextest skips regular tests',
  },
  {
    script: 'vitest run && cargo nextest run --profile smoke',
    expected: {},
    why: 'named nextest profiles can set a narrower default-filter',
  },
  {
    script: 'vitest run && NEXTEST_PROFILE=smoke cargo nextest run',
    expected: {},
    why: 'env-selected nextest profiles can set a narrower default-filter',
  },
  {
    script: 'vitest run && NEXTEST_PROFILE=$(printf smoke) cargo nextest run',
    expected: {},
    why: 'command substitution can compute a narrower profile or flags',
  },
  {
    script: 'vitest run && NEXTEST_PROFILE=smoke && export NEXTEST_PROFILE && cargo nextest run',
    expected: {},
    why: 'exported narrowing env vars affect subsequent cargo runs',
  },
  {
    script: 'vitest run || cargo test',
    expected: {},
    why: 'a fallback after || does not run when JS passes',
  },
  {
    script: 'vitest run || (cargo test)',
    expected: {},
    why: 'a grouped fallback after || does not run when JS passes',
  },
  {
    script: 'vitest run || { echo failed; cargo test; }',
    expected: {},
    why: 'a braced fallback after || does not run when JS passes',
  },
  {
    script: 'vitest run && if [ "$RUN_RUST" = 1 ]; then cargo test; fi',
    expected: {},
    why: 'an env-gated if branch does not unconditionally run Rust tests',
  },
  {
    script: 'vitest run && if command -v cargo >/dev/null && [ "$RUN_RUST" = 1 ]; then cargo test; fi',
    expected: {},
    why: 'a compound if condition is not a plain cargo-availability guard',
  },
  {
    script: 'vitest run && { [ "$RUN_RUST" = 1 ] && cargo test || :; }',
    expected: {},
    why: 'braced conditional execution may exit 0 without running Rust tests',
  },
  {
    script: 'vitest run && if command -v cargo >/dev/null; then cargo test; fi',
    expected: {},
    why: 'conditional shell guards may skip Cargo on another host or worker',
  },
  {
    script: 'exec vitest run && cargo test',
    expected: {},
    why: 'exec replaces the shell and never reaches Cargo',
  },
  {
    script: 'cargo test; vitest run',
    expected: {},
    why: 'a semicolon-separated command can mask a Cargo failure',
  },
  {
    script: 'cat <<EOF\ncargo test\nEOF',
    expected: {},
    why: 'heredoc content is not a Cargo invocation',
  },
  {
    script: 'vitest run && echo "Run cargo test for Rust"',
    expected: {},
    why: 'quoted text in echo is not a Cargo invocation',
  },
  { script: 'vitest run && cargo test --workspace', expected: { rust: 'cargo' } },
  { script: 'vitest run && (cd tools && npm test) && cargo test', expected: { rust: 'cargo' } },
  { script: 'vitest run && cargo test >/dev/null 2>&1', expected: { rust: 'cargo' } },
  { script: 'vitest run && cargo nextest run', expected: { rust: 'cargo-nextest' } },
  {
    script: 'playwright test && maestro test .maestro',
    expected: { web: 'playwright', 'e2e-ios': 'maestro', 'e2e-android': 'maestro' },
  },
])('the test script $script also runs $expected', ({ script, expected }) => {
  expect(Object.fromEntries(scriptRunsKinds(script))).toEqual(expected);
});

test('detectKinds stops walking for Cargo.toml at the current repository root', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-detect-kinds-'));
  try {
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = []\n');
    const nested = join(root, 'js-app');
    const sub = join(nested, 'src');
    mkdirSync(join(nested, '.git'), { recursive: true });
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: 'js-app', scripts: { test: 'vitest run' } }));

    expect(detectKinds(sub).map((each) => each.kind)).toEqual(['js']);

    writeFileSync(join(nested, 'Cargo.toml'), '[package]\nname = "in-repo"\nversion = "0.1.0"\n');
    expect(detectKinds(sub).map((each) => ({ kind: each.kind, cwd: each.cwd }))).toEqual([
      { kind: 'js', cwd: nested },
      { kind: 'rust', cwd: nested },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('skipScriptKinds matches the manifest Cargo resolves from the JS directory rather than raw cwd equality', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-skip-kinds-'));
  try {
    const member = join(root, 'b', 'src');
    const frontend = join(root, 'frontend');
    mkdirSync(member, { recursive: true });
    mkdirSync(frontend, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', scripts: { test: 'cargo test' } }));
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["a", "b"]\ndefault-members = ["a"]\n');
    writeFileSync(join(root, 'b', 'Cargo.toml'), '[package]\nname = "b"\nversion = "0.1.0"\n');
    writeFileSync(
      join(frontend, 'package.json'),
      JSON.stringify({ name: 'frontend', scripts: { test: 'true && cargo test' } }),
    );

    const detectedMember = detectKinds(member);
    expect(detectedMember.map((each) => ({ kind: each.kind, cwd: each.cwd }))).toEqual([
      { kind: 'js', cwd: root },
      { kind: 'rust', cwd: join(root, 'b') },
    ]);
    expect(skipScriptKinds(detectedMember)).toEqual({ run: detectedMember, skipped: [] });

    const detectedFrontend = detectKinds(frontend);
    expect(detectedFrontend.map((each) => ({ kind: each.kind, cwd: each.cwd }))).toEqual([
      { kind: 'js', cwd: frontend },
      { kind: 'rust', cwd: root },
    ]);
    expect(skipScriptKinds(detectedFrontend).skipped).toEqual([{ kind: 'rust', reason: 'the test script runs cargo' }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('skipScriptKinds does not let a cargo nextest run script suppress a detected cargo test fallback', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-skip-nextest-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', scripts: { test: 'cargo nextest run' } }));
    writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n');

    const cargoFallback = detectKinds(root);
    expect(cargoFallback.find((each) => each.kind === 'rust')?.argv).toEqual(['cargo', 'test']);
    expect(skipScriptKinds(cargoFallback)).toEqual({ run: cargoFallback, skipped: [] });

    mkdirSync(join(root, '.config'), { recursive: true });
    writeFileSync(join(root, '.config', 'nextest.toml'), '[profile.default]\n');
    const nextestDetected = detectKinds(root, { findExecutable: () => '/usr/bin/cargo-nextest' });
    expect(nextestDetected.find((each) => each.kind === 'rust')?.argv).toEqual(['cargo', 'nextest', 'run']);
    expect(skipScriptKinds(nextestDetected).skipped).toEqual([
      { kind: 'rust', reason: 'the test script runs cargo-nextest' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
