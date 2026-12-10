import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { StatusPayload } from '@stim-cli/core/state';
import type { MainContext } from '../../bin/cli.ts';
import { currentOnly } from '../status-current.ts';
import { STIM_VERSION } from '../stim-version.ts';

const ANSWER_MS = 5000;
const FRESH_ANSWER_MS = 30_000;
const BUILD_ID = /^[0-9a-f]{12}$/;

/**
 * This dist's build id, as `stimBuildId` computes it: the 12-hex build recorded in its engine-store manifest when
 * sealed directly under `engineRoot`, else the first 12 hex of the sha256 over its `*.mjs` names and bytes.
 */
function buildId(dir: string, engineRoot: string): string | null {
  if (!statSync(dir).isDirectory()) return null;
  try {
    const tree = dirname(realpathSync.native(dir));
    const manifest: unknown = JSON.parse(readFileSync(join(tree, '.stim-manifest.json'), 'utf8'));
    if (
      typeof manifest === 'object' &&
      manifest !== null &&
      'build' in manifest &&
      typeof manifest.build === 'string' &&
      BUILD_ID.test(manifest.build) &&
      basename(tree) === manifest.build &&
      dirname(tree) === realpathSync.native(engineRoot)
    ) {
      return manifest.build;
    }
  } catch {}
  const hash = createHash('sha256');
  for (const name of readdirSync(dir)
    .filter((entry) => entry.endsWith('.mjs'))
    .toSorted()) {
    hash.update(name);
    hash.update(readFileSync(join(dir, name)));
  }
  return hash.digest('hex').slice(0, 12);
}

/** This process's `STIM_` variables, each value as a short sha256, for stimd to compare with its own. */
function stimEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      name.startsWith('STIM_') && value !== undefined
        ? [[name, createHash('sha256').update(value).digest('hex').slice(0, 16)]]
        : [],
    ),
  );
}

/** stimd's answer to `status`, or null when no stimd of this build answers in time. */
function askStimd(fresh: boolean): Promise<Record<string, unknown> | null> {
  const configured = process.env.STIM_HOME;
  for (const name of ['STIM_HOME', 'STIM_BUILD_CACHE', 'STIM_METRO_CACHE', 'STIM_ENGINE_ROOT', 'STIM_AGENT_DEVICE_BIN'])
    if (process.env[name] && !isAbsolute(String(process.env[name]))) return Promise.resolve(null);
  let socketPath: unknown;
  let build: string | null;
  try {
    socketPath = JSON.parse(
      readFileSync(join(configured || join(homedir(), '.stim'), 'run', 'stimd.json'), 'utf8'),
    ).socket;
    const engineRoot = process.env.STIM_ENGINE_ROOT || join(homedir(), '.stim', 'engine');
    build = buildId(dirname(fileURLToPath(import.meta.url)), engineRoot);
  } catch {
    return Promise.resolve(null);
  }
  if (typeof socketPath !== 'string' || !build) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const lines: Record<string, unknown>[] = [];
    let buffer = '';
    const end = (answer: Record<string, unknown> | null) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(fresh ? FRESH_ANSWER_MS : ANSWER_MS, () => end(null));
    socket.on('error', () => end(null));
    socket.on('close', () => end(null));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        try {
          lines.push(JSON.parse(buffer.slice(0, at)));
        } catch {
          return end(null);
        }
        buffer = buffer.slice(at + 1);
        const [hello, answer] = lines;
        if (hello?.op !== 'hello') return end(null);
        if (answer) return end(answer.op === 'status' && !('error' in answer) ? answer : null);
      }
    });
    socket.once('connect', () =>
      socket.write(
        `${JSON.stringify({ kind: 'cli', build, version: STIM_VERSION })}\n${JSON.stringify({ op: 'status', params: { cwd: process.cwd(), fresh, env: stimEnv() } })}\n`,
      ),
    );
  });
}

function isStatusPayload(value: unknown): value is StatusPayload {
  return typeof value === 'object' && value !== null && 'environments' in value && Array.isArray(value.environments);
}

/**
 * Runs `stim status` for `argv`, in `process.argv`'s shape. With `--json` (and without `--watch`) it prints the home's
 * stimd's last status snapshot with its `ageMs`; `--fresh` makes stimd read the state first, and `--current` narrows
 * it to the current workspace. Without a snapshot or a stimd of this build, with `--current` when the snapshot marks
 * no workspace current, and for every other form, it runs the `status` command of the CLI.
 */
export async function main(argv: string[], ctx: MainContext = {}): Promise<void> {
  let values: { json?: boolean; watch?: boolean; fresh?: boolean; current?: boolean } = {};
  try {
    ({ values } = parseArgs({
      args: argv.slice(3),
      options: {
        json: { type: 'boolean' },
        watch: { type: 'boolean' },
        fresh: { type: 'boolean' },
        current: { type: 'boolean' },
      },
    }));
  } catch {}
  const answer = values.json && !values.watch ? await askStimd(values.fresh === true) : null;
  if (answer && !answer.booting) {
    const { status, ageMs } = answer;
    const shown = typeof status === 'object' ? status : {};
    const narrowed = values.current && isStatusPayload(shown) ? currentOnly(shown) : null;
    if (!values.current || narrowed?.environments.length) {
      process.stdout.write(`${JSON.stringify({ ...(narrowed ?? shown), ageMs })}\n`);
      return;
    }
  }
  Reflect.set(globalThis, Symbol.for('stim.main'), true);
  let cli: typeof import('../../bin/node-check.ts');
  try {
    cli = await import('../../bin/node-check.ts');
  } catch (error) {
    if (!ctx.onLoadError) throw error;
    await ctx.onLoadError(error);
    return;
  }
  await cli.main(argv, ctx);
}

if (!Reflect.get(globalThis, Symbol.for('stim.main'))) void main(process.argv);
