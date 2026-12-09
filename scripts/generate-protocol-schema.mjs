import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGenerator } from 'ts-json-schema-generator';
import {
  ARCHIVED_PAGE_LIMIT,
  BUILD_REPO_PATTERN,
  BUILD_RUBY_VERSION_PATTERN,
  FRAME_EDGE,
  FRAME_FPS,
  KEY_MODIFIERS,
  MAX_CLIPBOARD_BYTES,
  MAX_INPUT_TEXT,
  MAX_LOG_TAIL,
  PROTOCOL_VERSION,
  PUSH_TOKEN_PATTERN,
  RESERVED_SHARE_SLUGS,
  SHARE_SLUG_PATTERN,
  STIM_BUILD_ID_PATTERN,
} from '../packages/core/protocol.ts';
import { HOSTED_MACOS_APP_SLOTS } from '../packages/core/state/hosted-macos.ts';
import { MAX_REVERSE_PORTS } from '../packages/core/state/reverse-ports.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
export const PROTOCOL_SCHEMA_PATH = resolve(root, 'packages/server/src/protocol.schema.json');

const PATTERN_CONSTANTS = {
  BUILD_REPO_PATTERN,
  BUILD_RUBY_VERSION_PATTERN,
  PUSH_TOKEN_PATTERN,
  SHARE_SLUG_PATTERN,
  STIM_BUILD_ID_PATTERN,
};

const ENUM_CONSTANTS = {
  RESERVED_SHARE_SLUGS: [...RESERVED_SHARE_SLUGS],
};

const NUMBER_CONSTANTS = {
  ARCHIVED_PAGE_LIMIT,
  'FRAME_EDGE.min': FRAME_EDGE.min,
  'FRAME_EDGE.max': FRAME_EDGE.max,
  'FRAME_FPS.video': FRAME_FPS.video,
  HOSTED_MACOS_APP_SLOTS,
  'KEY_MODIFIERS.length': KEY_MODIFIERS.length,
  MAX_CLIPBOARD_BYTES,
  MAX_INPUT_TEXT,
  MAX_LOG_TAIL,
  MAX_REVERSE_PORTS,
};

const EXTRA_TAGS = [
  'stimPattern',
  'stimNotEnum',
  'stimNotPattern',
  'stimNotConst',
  'stimPropertyNamesPattern',
  'stimMinimum',
  'stimMaximum',
  'stimMaxLength',
  'stimMaxItems',
];

function lookup(map, key, tag) {
  if (!Object.hasOwn(map, key)) throw new Error(`Unknown @${tag} constant: ${key}`);
  return map[key];
}

function isEmptyRecord(node) {
  const keys = Object.keys(node);
  return (
    keys.length === 2 &&
    node.type === 'object' &&
    node.additionalProperties &&
    typeof node.additionalProperties === 'object' &&
    !Array.isArray(node.additionalProperties) &&
    Object.keys(node.additionalProperties).length === 1 &&
    node.additionalProperties.not &&
    typeof node.additionalProperties.not === 'object' &&
    Object.keys(node.additionalProperties.not).length === 0
  );
}

function transform(node) {
  if (Array.isArray(node)) return node.map(transform);
  if (!node || typeof node !== 'object') return node;

  if (isEmptyRecord(node)) {
    return { type: 'object', maxProperties: 0 };
  }

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string') {
      out.$ref = value.replace(/^#\/definitions\//, '#/$defs/');
      continue;
    }
    if (key === 'stimPattern') {
      out.pattern = lookup(PATTERN_CONSTANTS, value, key);
      continue;
    }
    if (key === 'stimNotEnum') {
      const values = Object.hasOwn(ENUM_CONSTANTS, value)
        ? ENUM_CONSTANTS[value]
        : String(value)
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean);
      out.not = { enum: values };
      continue;
    }
    if (key === 'stimNotPattern') {
      out.not = { pattern: String(value) };
      continue;
    }
    if (key === 'stimNotConst') {
      out.not = { const: value };
      continue;
    }
    if (key === 'stimPropertyNamesPattern') {
      out.propertyNames = { pattern: String(value) };
      continue;
    }
    if (key === 'stimMinimum') {
      out.minimum = lookup(NUMBER_CONSTANTS, value, key);
      continue;
    }
    if (key === 'stimMaximum') {
      out.maximum = lookup(NUMBER_CONSTANTS, value, key);
      continue;
    }
    if (key === 'stimMaxLength') {
      out.maxLength = lookup(NUMBER_CONSTANTS, value, key);
      continue;
    }
    if (key === 'stimMaxItems') {
      out.maxItems = lookup(NUMBER_CONSTANTS, value, key);
      continue;
    }
    out[key] = transform(value);
  }
  return out;
}

export function generateProtocolSchema() {
  const generator = createGenerator({
    path: resolve(root, 'packages/core/protocol.ts'),
    tsconfig: resolve(root, 'scripts/protocol-tsconfig.json'),
    additionalProperties: false,
    jsDoc: 'extended',
    expose: 'export',
    extraTags: EXTRA_TAGS,
  });
  const defs = {};
  for (const type of ['ClientRequest', 'ServerResponse', 'ServerEvent']) {
    const schema = generator.createSchema(type);
    Object.assign(defs, schema.definitions);
  }

  const transformed = transform(defs);

  // Collapse RequestId from anyOf(integer, string) to type: ['integer', 'string'] so it matches the wire contract.
  if (
    transformed.RequestId &&
    Array.isArray(transformed.RequestId.anyOf) &&
    transformed.RequestId.anyOf.length === 2 &&
    transformed.RequestId.anyOf[0]?.type === 'integer' &&
    transformed.RequestId.anyOf[1]?.type === 'string'
  ) {
    transformed.RequestId = { type: ['integer', 'string'] };
  }

  // The three message roots partition disjointly by method / result-vs-error / event.
  for (const rootName of ['ClientRequest', 'ServerResponse', 'ServerEvent']) {
    if (transformed[rootName]?.anyOf) {
      transformed[rootName] = { oneOf: transformed[rootName].anyOf };
    }
  }

  // HostedDeviceOffer cannot have both choice and declined null.
  if (transformed.HostedDeviceOffer) {
    transformed.HostedDeviceOffer.not = { properties: { choice: { type: 'null' }, declined: { type: 'null' } } };
  }

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Stim server protocol',
    description: `Messages exchanged over the stim-server WebSocket, protocol version ${PROTOCOL_VERSION}.`,
    'x-stim-protocol': PROTOCOL_VERSION,
    $defs: transformed,
    oneOf: [{ $ref: '#/$defs/ClientRequest' }, { $ref: '#/$defs/ServerResponse' }, { $ref: '#/$defs/ServerEvent' }],
  };
}

export function serializeProtocolSchema(schema = generateProtocolSchema()) {
  return `${JSON.stringify(schema, null, 2)}\n`;
}

function main() {
  const content = serializeProtocolSchema();
  if (process.argv.includes('--check')) {
    const current = readFileSync(PROTOCOL_SCHEMA_PATH, 'utf8');
    if (current !== content) {
      throw new Error('Protocol schema changed. Run pnpm run protocol:generate.');
    }
  } else {
    writeFileSync(PROTOCOL_SCHEMA_PATH, content);
  }
  const parsed = JSON.parse(content);
  console.log(
    `Protocol schema: ${parsed.$defs.ClientRequest.oneOf.length} requests, ${parsed.$defs.ServerEvent.oneOf.length} events, ${Object.keys(parsed.$defs).length} defs; ${Buffer.byteLength(content)} bytes.`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
