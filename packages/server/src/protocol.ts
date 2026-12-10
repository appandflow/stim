export * from '@stim-cli/core/protocol';
import { createRequire } from 'node:module';
import { PROTOCOL_VERSION } from '@stim-cli/core/protocol';
import { isJsonObject } from '@stim-cli/core/state';

type JsonSchema = Record<string, unknown>;

interface GeneratedProtocolSchema {
  $schema: unknown;
  $defs: unknown;
}

let cachedGeneratedSchema: GeneratedProtocolSchema | undefined;

function loadGeneratedProtocolSchema(): GeneratedProtocolSchema {
  if (!cachedGeneratedSchema) {
    const loaded: unknown = createRequire(import.meta.url)('./protocol.schema.json');
    if (!isJsonObject(loaded)) throw new Error('Generated protocol schema must be a JSON object.');
    cachedGeneratedSchema = { $schema: loaded.$schema, $defs: loaded.$defs };
  }
  return cachedGeneratedSchema;
}

/** The JSON Schema of every message on the wire, written to `dist/protocol.schema.json` at build time. */
export function protocolJsonSchema(): JsonSchema {
  const generatedProtocolSchema = loadGeneratedProtocolSchema();
  return {
    $schema: generatedProtocolSchema.$schema,
    title: 'Stim server protocol',
    description: `Messages exchanged over the stim-server WebSocket, protocol version ${PROTOCOL_VERSION}.`,
    'x-stim-protocol': PROTOCOL_VERSION,
    $defs: generatedProtocolSchema.$defs,
    oneOf: [{ $ref: '#/$defs/ClientRequest' }, { $ref: '#/$defs/ServerResponse' }, { $ref: '#/$defs/ServerEvent' }],
  };
}
