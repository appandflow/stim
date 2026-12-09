import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'index.ts',
    local: 'local.ts',
    'call-log': 'call-log.ts',
    actions: 'actions.ts',
    doctor: 'doctor.ts',
    plan: 'plan.ts',
  },
  format: 'esm',
  dts: true,
  outDir: 'dist',
  target: 'node22.12',
  platform: 'node',
  tsconfig: 'tsconfig.json',
  fixedExtension: true,
});
