export * from '@stim-cli/core/protocol';
import { PROTOCOL_VERSION } from '@stim-cli/core/protocol';
import generatedProtocolSchema from './protocol.schema.json' with { type: 'json' };

type JsonSchema = Record<string, unknown>;

/** The JSON Schema of every message on the wire, written to `dist/protocol.schema.json` at build time. */
export function protocolJsonSchema(): JsonSchema {
  return {
    $schema: generatedProtocolSchema.$schema,
    title: 'Stim server protocol',
    description: `Messages exchanged over the stim-server WebSocket, protocol version ${PROTOCOL_VERSION}.`,
    'x-stim-protocol': PROTOCOL_VERSION,
    $defs: generatedProtocolSchema.$defs,
    oneOf: [{ $ref: '#/$defs/ClientRequest' }, { $ref: '#/$defs/ServerResponse' }, { $ref: '#/$defs/ServerEvent' }],
  };
}
