import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { compileSwiftpm } from '../integrations/swiftpm-compilation-cache.ts';
import { testContext } from './_context.ts';

afterEach(resetExecutor);

const finalEnable = '--enable-build-caching';
const experimentalEnable = '--enable-experimental-build-caching';

test.each([
  [{ compilationCache: false }, finalEnable, '--disable-build-caching'],
  [{ swiftCompilationCache: false }, experimentalEnable, '--disable-experimental-build-caching'],
  [{ prefixMapping: false }, experimentalEnable, '--disable-experimental-build-cache-prefix-mapping'],
] as const)(
  'SwiftPM opt-out %j overrides config with the advertised disable flag',
  async (settings, enable, disable) => {
    await expect(buildWithHelp(`${enable}\n${disable}`, settings)).resolves.toEqual({
      args: [disable],
      prefixMapped: false,
    });
  },
);

test.each([
  [{ compilationCache: false }, experimentalEnable],
  [{ swiftCompilationCache: false }, finalEnable],
  [{ prefixMapping: false }, finalEnable],
] as const)(
  'SwiftPM opt-out %j treats configured mapping as possible when it cannot disable it',
  async (settings, enable) => {
    await expect(buildWithHelp(enable, settings)).resolves.toEqual({
      args: [],
      prefixMapped: true,
    });
  },
);

test('a failed SwiftPM help probe does not establish that a build was unmapped', async () => {
  await expect(buildWithHelp(null, { prefixMapping: false })).resolves.toEqual({ args: [], prefixMapped: true });
});

async function buildWithHelp(help: string | null, settings: Record<string, boolean>) {
  setExecutor({ ...getExecutor(), runFileQuietAsync: async () => help });
  const context = testContext();
  const build = vi.fn<(args: string[]) => Promise<void>>(async () => {});
  const prefixMapped = await compileSwiftpm({
    context,
    root: context.projectRoot,
    optimizations: { compilationCache: true, swiftCompilationCache: null, prefixMapping: true, ...settings },
    note: () => {},
    build,
  });
  return { args: build.mock.calls[0]?.[0], prefixMapped };
}
