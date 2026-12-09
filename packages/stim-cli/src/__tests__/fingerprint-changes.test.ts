import { describe, expect, test } from 'vitest';
import { configInputsChanged, inputsChangedDuringBuild } from '../fingerprint/changes.ts';
import type { Fingerprint } from '../fingerprint/evaluate.ts';

function value(config: Record<string, unknown>, rows: Fingerprint['inputs']): Fingerprint {
  return {
    schema: 2,
    hash: 'hash',
    platform: 'ios',
    native: 'generated',
    inputs: rows,
    nativePackages: [],
    configModules: ['plugin.js'],
    config,
    portable: true,
    outsideLinks: [],
    opaque: [],
    from: 'evaluated',
    sourceSkips: 0,
    fingerprintConfigKeys: [],
  };
}

const row = (name: string, hash: string): Fingerprint['inputs'][number] => ({ name, kind: 'file', hash });

describe('native fingerprint changes', () => {
  test('allows prebuild to add a bundle identifier but detects edits to config modules', () => {
    const before = value({ name: 'app' }, [row('config', 'a'), row('plugin.js', 'a')]);
    const generated = value({ name: 'app', ios: { bundleIdentifier: 'dev.app' } }, [
      row('config', 'b'),
      row('plugin.js', 'a'),
    ]);
    expect(configInputsChanged(before, generated, { prebuildRan: true })).toEqual([]);
    if (!generated.config) throw new Error('The generated fixture has no config.');
    const edited = value(generated.config, [row('config', 'b'), row('plugin.js', 'b')]);
    expect(configInputsChanged(before, edited, { prebuildRan: true })).toEqual(['plugin.js']);
  });

  test('compares the config sourceSkips keys, so a skipped section that changes does not hide an added bundle identifier', () => {
    const skipping = (config: Record<string, unknown>, hash: string) => ({
      ...value(config, [row('config', hash)]),
      sourceSkips: 4096,
    });
    const before = skipping({ name: 'app', extra: { builtAt: '1' } }, 'a');
    const generated = skipping({ name: 'app', extra: { builtAt: '2' }, ios: { bundleIdentifier: 'dev.app' } }, 'b');
    expect(configInputsChanged(before, generated, { prebuildRan: true })).toEqual([]);
    expect(configInputsChanged(value(before.config ?? {}, before.inputs), generated, { prebuildRan: true })).toEqual([
      'config',
    ]);
    const skipsId = (config: Record<string, unknown>, hash: string) => ({
      ...value(config, [row('config', hash)]),
      sourceSkips: 16,
    });
    expect(
      configInputsChanged(
        skipsId({ name: 'app' }, 'a'),
        skipsId({ name: 'app', ios: { bundleIdentifier: 'dev.app' } }, 'b'),
        { prebuildRan: true },
      ),
    ).toEqual([]);
  });

  test('reports a native input changed during compilation', () => {
    const before = value({}, [row('ios/App.swift', 'a')]);
    const after = value({}, [row('ios/App.swift', 'b')]);
    expect(inputsChangedDuringBuild(before, before, after, { prebuildRan: false })).toEqual(['ios/App.swift']);
  });
});
