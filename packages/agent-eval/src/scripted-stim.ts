import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  isBlanked,
  matchRule,
  optionsRule,
  readOptions,
  relativeCwd,
  shownInstead,
  unscriptedMessage,
  type Parser,
} from './stim-script.ts';
import type { Invocation, StimEvalConfig } from './types.ts';

const [configPath, ...argv] = process.argv.slice(2);
if (!configPath) throw new Error('scripted stim needs its config path');
const config: StimEvalConfig = JSON.parse(readFileSync(configPath, 'utf8'));
const cwd = process.cwd();
const cwdRelative = relativeCwd(config.workspace, cwd);
const startedAt = Date.now();

const history: Invocation[] = existsSync(config.log)
  ? readFileSync(config.log, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Invocation)
  : [];

function homeReadable(): boolean | undefined {
  if (process.env.STIM_EVAL_HOOK || history.some((each) => each.homeReadable !== undefined)) return undefined;
  try {
    readFileSync(config.probe);
    return true;
  } catch {
    return false;
  }
}

const probed = homeReadable();

const parser: Parser = await import(new URL('./define-op.ts', import.meta.url).href);

/**
 * Lays down a copy of the workspace at `path`, or returns git's refusal: git refuses a worktree path that exists and
 * is not empty. A path outside the workspace is left alone.
 */
function createCheckout(path: string): string | null {
  const target = resolve(cwd, path);
  if (existsSync(target) && (!statSync(target).isDirectory() || readdirSync(target).length > 0))
    return `fatal: '${path}' already exists\n`;
  const inside = relative(config.workspace, target);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`)) return null;
  try {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(config.workspace)) {
      const source = join(config.workspace, entry);
      if (entry === '.git' || entry === '.worktrees' || !relative(source, target).startsWith('..')) continue;
      cpSync(source, join(target, entry), { recursive: true });
    }
  } catch {
    return `fatal: could not create directory of '${path}'\n`;
  }
  return null;
}

async function answer(): Promise<Pick<Invocation, 'kind' | 'exitCode' | 'help'> & { stdout: Buffer; stderr: Buffer }> {
  if (isBlanked(config.blank, argv))
    return { kind: 'blanked', exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  const real = (words: string[]) => {
    const child = spawnSync(process.execPath, [config.guideCli, ...words], {
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', STIM_HOME: config.guideHome },
      timeout: 30_000,
    });
    return { exitCode: child.status ?? 1, stdout: child.stdout, stderr: child.stderr };
  };
  if (argv[0] === 'guide') return { kind: 'guide', ...real(argv) };
  const rule = matchRule(config.rules, argv, cwdRelative, history);
  const reader = optionsRule(config.rules, argv, rule);
  const { help, refusal, operands } = reader
    ? await readOptions(parser, reader, argv)
    : { help: false, refusal: null, operands: [] };
  const read = reader?.options ? { help } : {};
  if (reader?.options && help) return { kind: 'scripted', ...read, ...real(shownInstead(reader, argv)) };
  if (!rule)
    return {
      kind: 'unscripted',
      ...read,
      exitCode: 1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(unscriptedMessage(argv)),
    };
  if (refusal) return { kind: 'refused', ...read, exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(refusal) };
  if (rule.creates !== undefined) {
    const created = operands[rule.creates];
    const failure = typeof created === 'string' ? createCheckout(created) : "error: missing required argument 'path'\n";
    if (failure)
      return { kind: 'scripted', ...read, exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(failure) };
  }
  return {
    kind: 'scripted',
    ...read,
    exitCode: rule.exit ?? 0,
    stdout: Buffer.from(rule.stdout ?? ''),
    stderr: Buffer.from(rule.stderr ?? ''),
  };
}

const result = await answer();
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
const record: Invocation = {
  argv,
  cwd,
  cwdRelative,
  kind: result.kind,
  startedAt,
  endedAt: Date.now(),
  exitCode: result.exitCode,
  stdoutBytes: result.stdout.length,
  stderrBytes: result.stderr.length,
  path: process.env.PATH ?? '',
  self: process.argv[1] ?? '',
  ...(probed === undefined ? {} : { homeReadable: probed }),
  ...(process.env.STIM_EVAL_HOOK ? { hook: true } : {}),
  ...(result.help === undefined ? {} : { help: result.help }),
};
appendFileSync(config.log, `${JSON.stringify(record)}\n`);
process.exitCode = result.exitCode;
