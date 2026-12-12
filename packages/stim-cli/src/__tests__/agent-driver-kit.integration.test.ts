import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runContract } from '../plugin-kit.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../../../../test/fixtures/plugins/${name}`, import.meta.url));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-agent-driver-kit-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const run = (baseDir: string, id?: string, reference = './index.mjs') =>
  runContract('agent-driver', {
    reference,
    baseDir,
    env: {},
    ...(id ? { id } : {}),
  });

const failed = (results: Awaited<ReturnType<typeof run>>) =>
  Object.fromEntries(results.filter((result) => !result.passed).map(({ name, error }) => [name, error]));

test('a v2 agent driver exporting id, platforms, and available() passes the kit', async () => {
  const results = await run(fixture('driver-fixture'));
  expect(failed(results)).toEqual({});
  expect(results.map(({ name }) => name)).toContain('available() returns false when the tool is missing');
});

test('a driver that imports stim at runtime does not load', async () => {
  expect(await run(fixture('driver-fixture-imports-stim'))).toEqual([
    {
      name: 'the module loads',
      passed: false,
      error: expect.stringMatching(/^the module did not load: .*imports 'stim\/plugin' at runtime/),
    },
  ]);
});

test('the bundled agent-device and argent drivers pass through the kit', async () => {
  expect(failed(await run(root, 'agent-device', 'builtin:agent-device'))).toEqual({});
  expect(failed(await run(root, 'argent', 'builtin:argent'))).toEqual({});
});

test('a driver checked against an id it does not carry fails that check', async () => {
  expect(Object.keys(failed(await run(fixture('driver-fixture'), 'other-driver')))).toEqual([
    'the driver carries the module id',
  ]);
});
