import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from '../engine-store/tree.ts';
import { getExecutor } from '../exec.ts';
import { runCli } from '../cli/define-op.ts';
import plugin from '../commands/plugin.ts';

const NAME = '@acme/stim-plugin-fixture';

interface Version {
  manifest: Record<string, unknown>;
  tarball: Buffer;
  integrity: string;
}

let base: string;
let server: Server;
let registry: string;
const versions = new Map<string, Version>();
let latest = '';
function serve(): Promise<void> {
  server = createServer((request, response) => {
    const url = decodeURIComponent(request.url ?? '');
    if (url === `/${NAME}`)
      return response.end(
        JSON.stringify({
          name: NAME,
          'dist-tags': { latest },
          versions: Object.fromEntries(
            [...versions].map(([version, entry]) => [
              version,
              {
                ...entry.manifest,
                dist: { integrity: entry.integrity, tarball: `${registry}tarballs/${version}.tgz` },
              },
            ]),
          ),
        }),
      );
    const tarball = /^\/tarballs\/(.+)\.tgz$/.exec(url)?.[1];
    const entry = tarball ? versions.get(tarball) : undefined;
    if (entry) return response.end(entry.tarball);
    response.statusCode = 404;
    return response.end('{}');
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      registry = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
      resolve();
    }),
  );
}

async function publish(version: string, project: number): Promise<void> {
  const source = join(base, 'source', version);
  mkdirSync(source, { recursive: true });
  const manifest = {
    name: NAME,
    version,
    stimPlugin: { kinds: { project }, project: { id: 'acme', name: 'Acme', markers: ['acme.cfg'] } },
  };
  writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
  const packs = join(base, 'packs');
  mkdirSync(packs, { recursive: true });
  const file = (
    await getExecutor().runFileAsync('npm', ['pack', '--json=false', '--pack-destination', packs], {
      cwd: source,
      timeoutMs: 120_000,
    })
  )
    .trim()
    .split('\n')
    .at(-1);
  if (!file) throw new Error('npm pack printed no file name');
  const tarball = readFileSync(join(packs, file));
  versions.set(version, {
    manifest,
    tarball,
    integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}`,
  });
  latest = version;
}

async function stim(args: string[]): Promise<{ payload: unknown; exitCode: number }> {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await runCli(plugin, args, { version: '9.9.9' });
  const exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  return { payload: JSON.parse(out.join('')), exitCode };
}

const home = () => join(base, 'home');
const installs = () => readdirSync(join(home(), 'plugins')).filter((name) => !name.startsWith('.'));
const plugins = () => JSON.parse(readFileSync(join(home(), 'config.json'), 'utf8')).plugins;

beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-plugin-registry-')));
  mkdirSync(home());
  await serve();
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  try {
    removeTree(join(home(), 'plugins'));
  } catch {}
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv('STIM_HOME', home());
  vi.stubEnv('npm_config_registry', registry);
  vi.stubEnv('npm_config_cache', join(base, 'npm-cache'));
  vi.stubEnv('npm_config_offline', 'false');
  vi.stubEnv('npm_config_save', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

// Real npm against a local registry: add, list, the update rule and remove.
test('add, list, update and remove a plugin through real npm and a local registry', { timeout: 240_000 }, async () => {
  await publish('1.0.0', 1);
  expect(await stim(['add', NAME, '--json'])).toMatchObject({ exitCode: 0, payload: { version: '1.0.0' } });
  expect(plugins()).toEqual([`${NAME}@1.0.0`]);
  expect(await stim(['list', '--json'])).toMatchObject({
    payload: {
      plugins: expect.arrayContaining([
        expect.objectContaining({
          name: `${NAME}@1.0.0`,
          accepted: true,
          install: 'npm',
          version: '1.0.0',
        }),
      ]),
    },
  });

  await publish('2.0.0', 4);
  expect(await stim(['update', '--json'])).toMatchObject({
    exitCode: 0,
    payload: {
      plugins: [
        { status: 'kept', version: '1.0.0', latest: '2.0.0', remedy: expect.stringContaining('stim engine update') },
      ],
    },
  });
  expect(plugins()).toEqual([`${NAME}@1.0.0`]);

  await publish('2.1.0', 2);
  expect(await stim(['update', NAME, '--json'])).toMatchObject({
    payload: { plugins: [{ status: 'updated', previous: '1.0.0', version: '2.1.0' }] },
  });
  expect(plugins()).toEqual([`${NAME}@2.1.0`]);
  expect(installs()).toEqual(['@acme+stim-plugin-fixture@2.1.0']);

  expect(await stim(['remove', NAME, '--json'])).toMatchObject({
    exitCode: 0,
    payload: { entries: [`${NAME}@2.1.0`] },
  });
  expect(plugins()).toEqual([]);
  expect(installs()).toEqual([]);
});
