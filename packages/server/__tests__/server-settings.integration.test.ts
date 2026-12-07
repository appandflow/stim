import { CLIENT, connect, pair, returning, start, stimCalls } from './server-harness.ts';
import { generateNoiseKeyPair } from '@stim-cli/core/noise';
import { loadConfig } from '@stim-cli/core/state';
import { readAudit } from '../src/actions.ts';
import { setupClient } from './noise-client.ts';

const PEER = '100.64.0.2';

describe('settings.write', () => {
  test('writes a machine setting for a settings approval and logs who asked, never the value', async () => {
    const port = await start();
    const { keyPair, records } = setupClient(['settings'], 'Laptop');
    const client = await returning(port, keyPair, PEER, 'settings');
    expect(
      await client.request('settings.write', { action: 'set', key: 'concurrency.maxBuilds', value: '3' }),
    ).toMatchObject({ result: { key: 'concurrency.maxBuilds', scope: 'machine' } });
    expect(loadConfig()).toMatchObject({ concurrency: { maxBuilds: 3 } });
    expect(await client.request('settings.write', { action: 'unset', key: 'concurrency.maxBuilds' })).toMatchObject({
      result: { key: 'concurrency.maxBuilds' },
    });
    expect(loadConfig()?.concurrency?.maxBuilds).toBeUndefined();
    expect(stimCalls().filter((call) => call.args?.startsWith('settings'))).toEqual([]);
    const audit = readAudit();
    expect(audit.map((entry) => [entry.action, entry.setting, entry.scope, entry.ok, entry.device.id])).toEqual([
      ['settings.set', 'concurrency.maxBuilds', 'machine', true, records.settings?.id],
      ['settings.unset', 'concurrency.maxBuilds', 'machine', true, records.settings?.id],
    ]);
    expect(JSON.stringify(audit)).not.toContain('"3"');
  });

  test('refuses a machine without settings approval, and a build approval alone', async () => {
    const port = await start();
    const unknown = await connect(port, PEER, { keyPair: generateNoiseKeyPair() });
    expect(await unknown.closedWith).toEqual({ code: 4401, reason: 'unauthorized' });

    const builder = setupClient(['build'], 'Builder');
    const asking = await connect(port, PEER, { keyPair: builder.keyPair });
    expect(await asking.request('hello', { client: CLIENT, access: 'settings' })).toMatchObject({
      error: { code: 'forbidden' },
    });
    const building = await returning(port, builder.keyPair, PEER, 'build');
    expect(
      await building.request('settings.write', { action: 'set', key: 'concurrency.maxBuilds', value: '3' }),
    ).toMatchObject({ error: { code: 'forbidden' } });

    const both = setupClient(['build', 'settings'], 'Both');
    const asBuild = await returning(port, both.keyPair, PEER, 'build');
    expect(
      await asBuild.request('settings.write', { action: 'set', key: 'concurrency.maxBuilds', value: '3' }),
    ).toMatchObject({ error: { code: 'forbidden' } });
    expect(loadConfig()?.concurrency?.maxBuilds).toBeUndefined();
    expect(readAudit().map((entry) => [entry.action, entry.ok])).toEqual([
      ['settings.set', false],
      ['settings.set', false],
    ]);
  });

  test('takes writes from a paired device with control, not from one that only reads', async () => {
    const port = await start();
    const reader = await returning(port, (await pair(port, PEER)).keyPair, PEER);
    expect(
      await reader.request('settings.write', { action: 'set', key: 'concurrency.maxBuilds', value: '3' }),
    ).toMatchObject({ error: { code: 'forbidden' } });
    const controller = await returning(port, (await pair(port, PEER, true)).keyPair, PEER);
    expect(
      await controller.request('settings.write', { action: 'set', key: 'concurrency.maxBuilds', value: '3' }),
    ).toMatchObject({ result: { key: 'concurrency.maxBuilds' } });
    expect(loadConfig()).toMatchObject({ concurrency: { maxBuilds: 3 } });
  });

  test('tells a settings approval only what its write changed, and a control pairing what it deleted', async () => {
    const port = await start();
    const approval = await returning(port, setupClient(['settings']).keyPair, PEER, 'settings');
    const off = { action: 'set', key: 'recording.enabled', value: 'false' };
    const written = await approval.request('settings.write', off);
    expect(written).toMatchObject({ result: { key: 'recording.enabled', setting: { value: false } } });
    expect(written).not.toHaveProperty('result.recordingsDeleted');
    expect(written).toMatchObject({
      result: { setting: { value: false, origin: 'machine', layers: { machine: false } } },
    });
    const controller = await returning(port, (await pair(port, PEER, true)).keyPair, PEER);
    expect(await controller.request('settings.write', off)).toMatchObject({ result: { recordingsDeleted: [] } });
  });

  test.each([
    ['a gate setting', 'server.acceptClientBuilds', 'true', 'is a gate setting', 'machine'],
    ['a folder Stim cleans', 'maintenance.managedFolders', '["/Users"]', 'is a gate setting', 'machine'],
    ['the retention of archived changes', 'archive.maxAgeDays', '0', 'is a gate setting', 'machine'],
    ['the retention of archived recordings', 'archive.recordings.maxAgeDays', '0', 'is a gate setting', 'machine'],
    ['the engine update policy', 'engine.autoUpdate', 'on', 'is a gate setting', 'machine'],
    ['a sensitive setting', 'ios.appStoreConnectKeyPath', '/tmp/key.p8', 'is sensitive', 'machine'],
    ['a setting that is not machine scope', 'ios.scheme', 'App', 'is not a machine setting', 'workspace'],
  ])('refuses %s', async (_, key, value, why, scope) => {
    const port = await start();
    const client = await returning(port, setupClient(['settings']).keyPair, PEER, 'settings');
    expect(await client.request('settings.write', { action: 'set', key, value })).toEqual({
      id: expect.anything(),
      result: {
        code: 'STIM_SETTING_NOT_REMOTE',
        message: `${key} ${why}, so another machine cannot change it.`,
        remedy: `A person on that machine changes it there with \`stim settings set ${key} <value> --scope ${scope}\`.`,
      },
    });
    expect(await client.request('settings.write', { action: 'unset', key })).toMatchObject({
      result: { code: 'STIM_SETTING_NOT_REMOTE' },
    });
    expect(readAudit().map((entry) => [entry.setting, entry.ok, entry.error?.message])).toEqual([
      [key, false, 'STIM_SETTING_NOT_REMOTE'],
      [key, false, 'STIM_SETTING_NOT_REMOTE'],
    ]);
  });

  test('validates the value and the key through the settings registry', async () => {
    const port = await start();
    const client = await returning(port, setupClient(['settings']).keyPair, PEER, 'settings');
    expect(
      await client.request('settings.write', { action: 'set', key: 'concurrency.maxBuilds', value: 'lots' }),
    ).toMatchObject({ result: { code: 'STIM_BAD_ARG', message: expect.stringContaining('concurrency.maxBuilds') } });
    expect(await client.request('settings.write', { action: 'set', key: 'no.such.key', value: '1' })).toMatchObject({
      result: { code: 'STIM_BAD_ARG', message: expect.stringContaining('no.such.key') },
    });
    expect(await client.request('settings.write', { action: 'set', key: 'concurrency.maxBuilds' })).toMatchObject({
      error: { code: 'bad-request' },
    });
    expect(loadConfig()?.concurrency?.maxBuilds).toBeUndefined();
  });
});
