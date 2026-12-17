import { SETTINGS, settingValueError } from '../state/settings-registry.ts';
import { settingsJsonSchema } from '../state/settings-schema.ts';
import Ajv from 'ajv/dist/2020.js';

test('the editor schema accepts the tailnet-only Metro mode and refuses an unknown provider', () => {
  const validate = new Ajv({ strict: false }).compile(settingsJsonSchema());
  expect(validate({ metro: { tunnel: 'tailscale' } })).toBe(true);
  expect(validate({ metro: { tunnel: 'funnel' } })).toBe(false);
});

test('the published schema covers every committed or machine setting once, at the scope files it may live in', () => {
  const schema = settingsJsonSchema();
  const keys: Record<string, string[]> = {};
  const walk = (node: Record<string, unknown>, where: string) => {
    for (const child of Object.values((node.properties ?? {}) as Record<string, Record<string, unknown>>)) {
      const stim = child['x-stim'] as { key: string } | undefined;
      if (stim) (keys[stim.key] ??= []).push(where);
      else walk(child, where);
    }
  };
  walk(schema, 'committed');
  walk((schema.$defs as Record<string, Record<string, unknown>>).machine!, 'machine');

  const inFiles = SETTINGS.filter((setting) =>
    setting.scopes.some((scope) => scope === 'committed' || scope === 'machine'),
  );
  expect(Object.keys(keys).toSorted()).toEqual(inFiles.map((setting) => setting.key).toSorted());
  expect(keys).toEqual(
    Object.fromEntries(
      inFiles.map((setting) => [
        setting.key,
        (['committed', 'machine'] as const).filter((scope) => setting.scopes.includes(scope)),
      ]),
    ),
  );
});

test('native hosting targets accept tailnet names and ports', () => {
  const validate = new Ajv({ strict: false }).compile(settingsJsonSchema());
  for (const remote of ['eas', 'proxy', 'auto', 'mini', 'mini.tail.ts.net:7443'])
    for (const platform of ['ios', 'android']) expect(validate({ [platform]: { remote } })).toBe(true);
  for (const remote of ['bad name', 'mini:0', 'mini:65536', true])
    for (const platform of ['ios', 'android']) expect(validate({ [platform]: { remote } })).toBe(false);
});

test('the machine schema accepts a config that still uses maintenance.discoverRoots, without listing it as a setting', () => {
  const schema = settingsJsonSchema();
  const validate = new Ajv({ strict: false }).compile({ $defs: schema.$defs, $ref: '#/$defs/machine' });
  expect(validate({ maintenance: { discoverRoots: ['/old'] } })).toBe(true);
  expect(validate({ maintenance: { discoverRoot: ['/old'] } })).toBe(false);
  expect(JSON.stringify(schema)).not.toContain('"key":"maintenance.discoverRoots"');
});

test('share proxy trust takes a boolean in machine config, not a project override', () => {
  const schema = settingsJsonSchema();
  const ajv = new Ajv({ strict: false });
  const machine = ajv.compile({ $defs: schema.$defs, $ref: '#/$defs/machine' });
  const project = ajv.compile(schema);
  expect(machine({ share: { trustForwardedFor: true } })).toBe(true);
  expect(machine({ share: { trustForwardedFor: 'true' } })).toBe(false);
  expect(project({ share: { trustForwardedFor: true } })).toBe(false);
});

test('maintenance.managedFolders refuses relative entries, the home folder and the filesystem root', () => {
  expect(settingValueError('maintenance.managedFolders', ['/data/projects', '~/Developer'])).toBeNull();
  expect(settingValueError('maintenance.managedFolders', ['relative/dir'])).toContain('absolute paths');
  expect(settingValueError('maintenance.managedFolders', ['~'])).toContain('too broad');
  expect(settingValueError('maintenance.managedFolders', ['/'])).toContain('too broad');
});

test('plugins takes absolute directories and npm packages, bare, short or pinned to an exact version', () => {
  expect(
    settingValueError('plugins', [
      'godot',
      '@stim-cli/plugin-godot',
      '@acme/stim-plugin-x@1.2.3',
      '~/src/stim-plugin-godot',
      '/opt/plugins/acme',
    ]),
  ).toBeNull();
  for (const entry of ['./godot', 'plugins/godot', 'Godot', '@acme/stim-plugin-x@^1.2.3', '@acme/stim-plugin-x@latest'])
    expect(settingValueError('plugins', [entry])).toContain('npm plugin packages');
  for (const entry of ['projects', '@stim-cli/plugin-godot'])
    expect(settingValueError('maintenance.managedFolders', [entry])).toContain('absolute paths');
});

test('remote.machineNames takes trimmed names of 1 to 64 characters without control characters', () => {
  expect(
    settingValueError('remote.machineNames', { mini: 'Office Mini', 'local:10.0.0.9': 'x'.repeat(64) }),
  ).toBeNull();
  for (const name of ['', ' Mini', 'x'.repeat(65), 'Office\nMini', 7])
    expect(settingValueError('remote.machineNames', { mini: name })).toContain('names of 1 to 64 characters');
});
