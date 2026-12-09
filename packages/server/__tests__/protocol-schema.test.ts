import assert from 'node:assert/strict';
import { isJsonObject } from '@stim-cli/core/state';
import { METHODS, protocolJsonSchema } from '../src/protocol.ts';

test('the request schema has one branch for every protocol method', () => {
  const { $defs } = protocolJsonSchema();
  assert(isJsonObject($defs) && isJsonObject($defs.ClientRequest) && Array.isArray($defs.ClientRequest.oneOf));
  const methods = $defs.ClientRequest.oneOf.map((branch: unknown) => {
    assert(isJsonObject(branch) && isJsonObject(branch.properties) && isJsonObject(branch.properties.method));
    return branch.properties.method.const;
  });

  expect(methods.toSorted()).toEqual(METHODS.toSorted());
});
