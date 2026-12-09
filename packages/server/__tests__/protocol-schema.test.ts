import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { isJsonObject } from '@stim-cli/core/state';
import { METHODS, protocolJsonSchema } from '../src/protocol.ts';

const generator = fileURLToPath(new URL('../../../scripts/generate-protocol-schema.mjs', import.meta.url));

test('the checked-in generated protocol schema matches the core types', () => {
  expect(() => execFileSync(process.execPath, [generator, '--check'], { encoding: 'utf8' })).not.toThrow();
});

test('the request schema has one branch for every protocol method', () => {
  const { $defs } = protocolJsonSchema();
  assert(isJsonObject($defs) && isJsonObject($defs.ClientRequest) && Array.isArray($defs.ClientRequest.oneOf));
  const methods = $defs.ClientRequest.oneOf.map((branch: unknown) => {
    assert(isJsonObject(branch) && isJsonObject(branch.properties) && isJsonObject(branch.properties.method));
    return branch.properties.method.const;
  });

  expect(methods.toSorted()).toEqual(METHODS.toSorted());
});

test('the worker path rules are in the schema for test.start dir and build.area.drop repo', () => {
  const validate = new Ajv2020({ strict: false }).compile({ ...protocolJsonSchema(), $ref: '#/$defs/ClientRequest' });
  const start = (dir: string) => ({
    id: 1,
    method: 'test.start',
    params: { repo: 'a'.repeat(16), dir, argv: ['x'], script: null, manager: 'pnpm', extra: [] },
  });
  for (const dir of ['', 'app', 'apps/mobile']) expect(validate(start(dir))).toBe(true);
  for (const dir of ['/app', 'a//b', '.', 'a/../b', '.GIT', 'a/.git/b', 'a/']) expect(validate(start(dir))).toBe(false);
  const drop = (repo: string) => ({ id: 1, method: 'build.area.drop', params: { repo } });
  expect(validate(drop('a'.repeat(16)))).toBe(true);
  for (const repo of ['abc.claims', 'abc.CLAIMS']) expect(validate(drop(repo))).toBe(false);
});

test('the event schema carries the remote test output and exit events', () => {
  const validate = new Ajv2020({ strict: false }).compile({ ...protocolJsonSchema(), $ref: '#/$defs/ServerEvent' });
  expect(validate({ event: 'test.output', job: 'j', stream: 'stderr', data: 'aGk=' })).toBe(true);
  expect(validate({ event: 'test.exit', job: 'j', code: 0, signal: null, started: true })).toBe(true);
  expect(
    validate({
      event: 'test.exit',
      job: 'j',
      code: null,
      signal: null,
      started: false,
      error: { code: 'x', message: 'y' },
    }),
  ).toBe(true);
  expect(validate({ event: 'test.output', job: 'j', stream: 'other', data: '' })).toBe(false);
});
