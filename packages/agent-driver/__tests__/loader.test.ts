import { AGENT_DRIVER_API_VERSION, loadAgentDriverModule } from '../index.ts';

const manifest = () => ({ stimPlugin: { kinds: { 'agent-driver': AGENT_DRIVER_API_VERSION } } });
const source = (module: unknown) => ({ manifest, load: () => Promise.resolve(module) });

const fake = (overrides: Record<string, unknown> = {}) => ({
  id: 'fake',
  platforms: ['ios', 'android'],
  available: () => true,
  ...overrides,
});

test('a module that is not a version 2 driver with the expected id and shape is unavailable, never a throw', async () => {
  const unavailable = async (load: () => Promise<unknown>) => {
    const loaded = await loadAgentDriverModule('fake', { load, manifest }, 20);
    return 'unavailable' in loaded ? loaded.unavailable : null;
  };
  expect(await unavailable(() => Promise.reject(new Error('Cannot find package x\n  at stack')))).toBe(
    'Cannot find package x',
  );
  const incompatible = await loadAgentDriverModule('fake', {
    manifest: () => ({ stimPlugin: { kinds: { 'agent-driver': 1 } } }),
    load: () => {
      throw new Error('imported');
    },
  });
  expect(incompatible).toEqual({
    unavailable: 'plugin fake speaks agent-driver 1, this stim speaks 2: stim engine update',
  });
  expect(await unavailable(() => Promise.resolve({ default: fake() }))).toBeNull();
  expect(await unavailable(() => Promise.resolve(fake({ id: 'other' })))).toBe('expected id "fake", found "other"');
  expect(await unavailable(() => Promise.resolve(fake({ platforms: [] })))).toBe(
    'the module must export a non-empty platforms array of ios, android, or macos',
  );
  expect(await unavailable(() => Promise.resolve(fake({ platforms: ['web'] })))).toBe(
    'the module must export a non-empty platforms array of ios, android, or macos',
  );
  expect(await unavailable(() => Promise.resolve(fake({ available: undefined })))).toBe(
    'the module does not export available()',
  );
  const blocked = unavailable(() => new Promise(() => undefined));
  await vi.advanceTimersByTimeAsync(20);
  expect(await blocked).toBe('the module did not load within 20ms');
});

test('a module that fails in an unusual way is unavailable, never a rejection', async () => {
  const unhandled = vi.fn<(reason: unknown) => void>();
  process.on('unhandledRejection', unhandled);
  try {
    expect(await loadAgentDriverModule('fake', source(null))).toEqual({
      unavailable: expect.any(String),
    });
    const getter = fake();
    Object.defineProperty(getter, 'platforms', {
      get() {
        throw new Error('no platforms');
      },
    });
    expect(await loadAgentDriverModule('fake', source(getter))).toEqual({ unavailable: 'no platforms' });
    await vi.advanceTimersByTimeAsync(10);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});
