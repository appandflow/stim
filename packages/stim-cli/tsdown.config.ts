import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'tsdown';
import { buildEntries } from './build-entries.ts';
import { SETTINGS_SCHEMA_FILE, settingsJsonSchema } from '@stim-cli/core/state';
import { PROTOCOL_SCHEMA_FILE, protocolJsonSchema } from '../server/src/protocol.ts';
import { copyNativeAssets } from '../server/tsdown-assets.ts';

const { engines, version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
const nodeFloor = /^>=(\d+\.\d+\.\d+)$/.exec(engines.node)?.[1];
if (!nodeFloor) throw new Error(`engines.node must have the form >=X.Y.Z, got ${engines.node}`);

export default defineConfig({
  entry: buildEntries,
  format: 'esm',
  dts: true,
  outDir: 'dist',
  target: 'node22.12',
  platform: 'node',
  alias: {
    '@stim-cli/ci/cli': resolve('../ci/src/cli.ts'),
    '@stim-cli/server/build': resolve('../server/src/build.ts'),
    '@stim-cli/server/cli': resolve('../server/src/cli.ts'),
    '@stim-cli/server/hosted-relay': resolve('../server/src/hosted-relay.ts'),
    '@stim-cli/server/environment': resolve('../server/src/environment.ts'),
    '@stim-cli/server/release-install': resolve('../server/src/release-install.ts'),
    '@stim-cli/server/service-plist': resolve('../server/src/service-plist.ts'),
  },
  noExternal: [/^@stim-cli\//],
  deps: { neverBundle: ['stim', /^stim\//, '@expo/fingerprint', /^@expo\/fingerprint\//] },
  outputOptions: {
    advancedChunks: {
      includeDependenciesRecursively: false,
      groups: [
        {
          name: 'server',
          test: (id) => /[\\/]packages[\\/]server[\\/]/.test(id) && !/[\\/]service-(?:runner|launcher)\.ts$/.test(id),
        },
        { name: 'transport-tailscale', test: /[\\/]packages[\\/]transport-tailscale[\\/]/ },
        // rolldown 1.2.5 emits undeclared named exports for a JSON module grouped into a shared chunk (rolldown/rolldown#10020, #11392), so the manifest stays out of the group.
        {
          name: 'agent-driver-agent-device',
          test: (id) =>
            /[\\/]packages[\\/]agent-driver-agent-device[\\/]/.test(id) &&
            !/(?:package\.json|(?:agent-device-bin|local)\.(?:ts|mjs))$/.test(id),
        },
      ],
    },
  },
  define: { NODE_FLOOR: JSON.stringify(nodeFloor), STIM_CI_VERSION: JSON.stringify(version) },
  tsconfig: 'tsconfig.json',
  fixedExtension: true,
  hooks: {
    'build:done': () => {
      mkdirSync('dist/injected', { recursive: true });
      for (const name of readdirSync('src/injected').filter((entry) => /\.(cjs|d\.cts)$/.test(entry)))
        copyFileSync(`src/injected/${name}`, `dist/injected/${name}`);
      writeFileSync(`dist/${SETTINGS_SCHEMA_FILE}`, `${JSON.stringify(settingsJsonSchema(), null, 2)}\n`);
      copyFileSync('helper/stim-footprint.swift', 'dist/stim-footprint.swift');
      copyFileSync('helper/windows-report.ps1', 'dist/windows-report.ps1');
      writeFileSync(`dist/${PROTOCOL_SCHEMA_FILE}`, `${JSON.stringify(protocolJsonSchema(), null, 2)}\n`);
      copyNativeAssets('../server', 'dist');
    },
  },
});
