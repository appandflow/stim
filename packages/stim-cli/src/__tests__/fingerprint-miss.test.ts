import { describe, expect, test } from 'vitest';
import type { WorkspaceState } from '@stim-cli/core/state';
import { FINGERPRINT_SCHEMA, type Input } from '../fingerprint/key.ts';
import { explainBuildMiss } from '../fingerprint/miss.ts';

const row = (name: string, kind: Input['kind'], hash: string): Input => ({ name, kind, hash });
const before = [
  row('config', 'config', 'a'),
  row('env:APP_TOKEN', 'env', 'a'),
  row('ios/App/AppDelegate.swift', 'file', 'a'),
  row('ios/App/Info.plist', 'file', 'a'),
  row('package:react-native', 'package', 'a'),
];

function explain(stored: unknown, current: Input[], envEnumerators?: readonly string[]) {
  const state = { lastIosBuild: { platform: 'ios', fingerprint: 'old', cacheKey: 'k1', startedAt: '' } };
  return explainBuildMiss({
    root: '/app',
    platform: 'ios',
    current: { inputs: current, envEnumerators },
    deps: {
      storedInputs: (_platform, cacheKey) => (cacheKey === 'k1' ? stored : null),
      readState: (): WorkspaceState => state,
      projectRoots: () => [],
    },
  }).reason;
}

describe('the miss explanation of the own key', () => {
  test('ranks the changes by kind, groups native files by directory and never shows an env value', () => {
    const after = [
      row('config', 'config', 'a'),
      row('env:APP_TOKEN', 'env', 'b'),
      row('ios/App/AppDelegate.swift', 'file', 'b'),
      row('ios/App/Info.plist', 'file', 'b'),
      row('package:react-native', 'package', 'b'),
    ];
    const reason = explain({ schema: FINGERPRINT_SCHEMA, hash: 'old', inputs: before }, after);
    expect(reason.kind).toBe('changed');
    expect(reason.summary).toBe('react-native changed (+2 more)');
    expect(reason.changes.map((change) => change.category)).toEqual(['package', 'native-dir', 'native-dir', 'other']);
    expect(JSON.stringify(reason)).not.toContain('"b"');
  });

  test.each([
    [
      'one changed file by name, with the .fingerprintignore hint',
      ['ios/App/Info.plist'],
      'ios/App/Info.plist changed -- list it in .fingerprintignore if it is build-irrelevant',
    ],
    ['two changed files by their directory', ['ios/App/Info.plist', 'ios/App/AppDelegate.swift'], 'ios/ changed'],
    ['ios/Podfile.lock by name, without the hint', ['ios/Podfile.lock'], 'ios/Podfile.lock changed'],
    ['a config-read file by name, without the hint', ['.env.local'], '.env.local changed'],
    ['a package file by its package', ['npm:expo-camera/ios/Camera.swift'], 'npm:expo-camera/ changed'],
    ['a file name with a line break by its directory', ['ios/a\nb.txt'], 'ios/ changed'],
  ])('names %s', (_case, changed, summary) => {
    const inputs = [
      ...before,
      row('ios/Podfile.lock', 'file', 'a'),
      row('.env.local', 'file', 'a'),
      row('npm:expo-camera/ios/Camera.swift', 'file', 'a'),
      row('ios/a\nb.txt', 'file', 'a'),
    ];
    const after = inputs.map((input) => (changed.includes(input.name) ? row(input.name, input.kind, 'b') : input));
    expect(explain({ schema: FINGERPRINT_SCHEMA, hash: 'old', inputs }, after).summary).toBe(summary);
  });

  test('an added install scripts row reads as a package.json scripts change', () => {
    const reason = explain({ schema: FINGERPRINT_SCHEMA, hash: 'old', inputs: before }, [
      ...before,
      row('package.json#install-scripts', 'manifest', 'a'),
    ]);
    expect(reason.summary).toBe('package.json install scripts changed');
    expect(reason.changes.map((change) => change.category)).toEqual(['package-scripts']);
  });

  test('explains a single env:* or env@embed:* change with enumerators and config hint', () => {
    const withWildcard = [...before, row('env:*', 'env', 'a')];
    const changed = [...before, row('env:*', 'env', 'b')];
    expect(
      explain({ schema: FINGERPRINT_SCHEMA, hash: 'old', inputs: withWildcard }, changed, ['scripts/env.js']).summary,
    ).toBe(
      'environment variable * changed (enumerated by scripts/env.js) -- set cache.fingerprintEnv or cache.ignoreEnv to scope it',
    );
    const withEmbed = [...before, row('env@embed:*', 'env', 'a')];
    const changedEmbed = [...before, row('env@embed:*', 'env', 'b')];
    expect(explain({ schema: FINGERPRINT_SCHEMA, hash: 'old', inputs: withEmbed }, changedEmbed).summary).toBe(
      'environment variable * changed -- set cache.fingerprintEnv or cache.ignoreEnv to scope it',
    );
    const withBoth = [...before, row('env:*', 'env', 'a'), row('env@embed:*', 'env', 'a')];
    const changedBoth = [...before, row('env:*', 'env', 'b'), row('env@embed:*', 'env', 'b')];
    expect(
      explain({ schema: FINGERPRINT_SCHEMA, hash: 'old', inputs: withBoth }, changedBoth, [
        'app.config.js',
        'scripts/env.js',
      ]).summary,
    ).toBe(
      'environment variable * changed (enumerated by app.config.js, scripts/env.js) -- set cache.fingerprintEnv or cache.ignoreEnv to scope it',
    );
  });

  test.each([
    ['another schema', { schema: FINGERPRINT_SCHEMA + 1, inputs: before }],
    ['the source list of the key Stim used before', [{ type: 'dir', filePath: 'ios', hash: 'a', reasons: [] }]],
  ])('explains a baseline stored under %s as a one-time schema change', (_case, stored) => {
    const reason = explain(stored, before);
    expect(reason.summary).toBe("stim's fingerprint definition changed (one-time miss)");
    expect(reason.changes).toEqual([{ source: 'schema', change: 'changed', category: 'other' }]);
  });
});
