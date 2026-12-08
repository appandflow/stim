import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { localMaxWorkers } from './scripts/test-max-workers.mjs';

// pnpm's bin shims export NODE_PATH with node_modules/.pnpm/node_modules, where
// pnpm hoists every workspace dependency, including apps/mobile's expo and
// react-native. Forked test workers would then resolve them from any temporary
// project directory.
delete process.env.NODE_PATH;

const adbServerPort = await new Promise<number>((resolve, reject) => {
  const server = createServer()
    .once('error', reject)
    .listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
});

export default defineConfig({
  oxc: {
    tsconfig: false,
    jsx: {
      runtime: 'automatic',
    },
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./apps/mobile/src', import.meta.url)),
      '@theme/CodeBlock': fileURLToPath(new URL('./website/src/test/CodeBlock.ts', import.meta.url)),
      '@docusaurus/useIsBrowser': fileURLToPath(new URL('./website/src/test/useIsBrowser.ts', import.meta.url)),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    globalSetup: ['./vitest.global-tmpdir.ts'],
    setupFiles: ['./vitest.setup.ts', './vitest.reap-children.ts'],
    // adb starts a server on ADB_SERVER_SOCKET, else ANDROID_ADB_SERVER_PORT (default 5037), when none answers there and
    // replaces one of another version, so a test that reaches the real adb would take over the machine's server. Each
    // run gets its own free port, as its teardown kills what it started. The compat config replaces env.
    env: { ANDROID_ADB_SERVER_PORT: String(adbServerPort), ADB_SERVER_SOCKET: `tcp:localhost:${adbServerPort}` },
    disableConsoleIntercept: true,
    // Real git and spawn work take several times longer on the hosted Windows
    // runner; a hang still fails, just later.
    testTimeout: process.platform === 'win32' ? 20_000 : 5_000,
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/__tests__/**/*.test.ts',
      'packages/*/__tests__/**/*.test.ts',
      'scripts/**/*.test.mjs',
      '.github/actions/stim-ci/src/**/*.test.ts',
      'website/scripts/**/*.test.mjs',
      'website/src/**/*.test.ts',
    ],
    exclude: ['**/*.compat.test.ts', 'scripts/agent-benchmark/**'],
    pool: 'forks',
    maxWorkers: localMaxWorkers(),
  },
});
