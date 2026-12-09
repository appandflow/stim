import { readFileSync, writeFileSync } from 'node:fs';
import { defineConfig } from 'tsdown';
import { PROTOCOL_SCHEMA_FILE, protocolJsonSchema } from './src/protocol.ts';
import { copyNativeAssets } from './tsdown-assets.ts';

const { engines } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
const nodeFloor = /^>=(\d+\.\d+\.\d+)$/.exec(engines.node)?.[1];
if (!nodeFloor) throw new Error(`engines.node must have the form >=X.Y.Z, got ${engines.node}`);

export default defineConfig({
  entry: {
    'stim-server': 'bin/stim-server.ts',
    cli: 'src/cli.ts',
    build: 'src/build.ts',
    environment: 'src/environment.ts',
    'hosted-relay': 'src/hosted-relay.ts',
    'release-install': 'src/release-install.ts',
    'service-plist': 'src/service-plist.ts',
    'stim-service-runner': 'src/service-runner.ts',
    protocol: 'src/protocol.ts',
  },
  format: 'esm',
  dts: true,
  outDir: 'dist',
  target: 'node22.12',
  platform: 'node',
  define: { NODE_FLOOR: JSON.stringify(nodeFloor) },
  tsconfig: 'tsconfig.json',
  fixedExtension: true,
  hooks: {
    'build:done': () => {
      writeFileSync(`dist/${PROTOCOL_SCHEMA_FILE}`, `${JSON.stringify(protocolJsonSchema(), null, 2)}\n`);
      copyNativeAssets('.', 'dist');
    },
  },
});
