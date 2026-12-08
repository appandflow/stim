import { testPlacement } from '../offload/test-client.ts';

const loaded = 'all 2 test slots busy';

test.each([
  ['local stays here even when loaded', { selected: 'local', saturation: loaded }, { where: 'local', note: null }],
  ['auto stays here while this machine is not loaded', { selected: 'auto' }, { where: 'local', note: null }],
  [
    'auto goes remote when loaded, and may come back',
    { selected: 'auto', saturation: loaded },
    { where: 'remote', fallback: true, note: expect.stringContaining(loaded) },
  ],
  [
    'remote goes remote first, and may come back',
    { selected: 'remote' },
    { where: 'remote', fallback: true, note: null },
  ],
  ['remote-only never comes back', { selected: 'remote-only' }, { where: 'remote', fallback: false, note: null }],
  ['a machine name never comes back', { selected: 'mini' }, { where: 'remote', fallback: false, note: null }],
  [
    'a nested run stays here when loaded',
    { selected: 'auto', saturation: loaded, nested: true },
    { where: 'local', note: expect.stringContaining('another stim test run') },
  ],
  [
    'a run with services stays here under remote',
    { selected: 'remote', services: true },
    { where: 'local', note: expect.stringContaining('services') },
  ],
  [
    'a Bun project stays here under remote',
    { selected: 'remote', bun: () => true },
    { where: 'local', note: expect.stringContaining('Bun') },
  ],
  [
    'a nested run under remote-only is refused',
    { selected: 'remote-only', nested: true },
    { where: 'refused', message: expect.stringContaining('another stim test run') },
  ],
  [
    'a run with services on a machine test.remote names is refused, naming the setting',
    { selected: 'mini', services: true, source: 'test.remote' },
    { where: 'refused', message: expect.stringContaining('test.remote mini') },
  ],
] as const)('%s', (_name, input, expected) => {
  expect(
    testPlacement({ source: '--remote', nested: false, services: false, bun: () => false, saturation: null, ...input }),
  ).toEqual(expected);
});
