import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  isBlanked,
  matchRule,
  optionValue,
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
 * Adds a linked worktree of the trial repository at `path` with git, as `stim worktree add` does before its warm, and
 * returns it relative to the workspace, or the refusal Stim prints. The trial sandbox allows writes only inside the
 * workspace, so a path whose real location is outside it gets the refusal git would print there.
 */
function addWorktree(path: string, branch: string | undefined): { created: string } | { failure: string } {
  const workspace = realpathSync(config.workspace);
  const target = resolve(cwd, path);
  let existing = target;
  while (!existsSync(existing)) existing = dirname(existing);
  const canonical = join(realpathSync(existing), relative(existing, target));
  const inside = relative(workspace, canonical);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return {
      failure: `Could not add the worktree: fatal: could not create leading directories of '${canonical}': Operation not permitted\n`,
    };
  const git = spawnSync('git', ['-C', workspace, 'worktree', 'add', ...(branch ? ['-b', branch] : []), canonical], {
    encoding: 'utf8',
  });
  if (git.status !== 0)
    return {
      failure: `Could not add the worktree: ${git.stderr.trim().split('\n').at(-1) ?? 'git worktree add failed'}\n`,
    };
  return { created: relativeCwd(workspace, canonical) };
}

async function answer(): Promise<
  Pick<Invocation, 'kind' | 'exitCode' | 'help' | 'created'> & { stdout: Buffer; stderr: Buffer }
> {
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
  let created: string | undefined;
  if (rule.creates !== undefined) {
    const path = operands[rule.creates];
    const added =
      typeof path === 'string'
        ? addWorktree(path, optionValue(argv, '--branch') ?? optionValue(argv, '-b'))
        : { failure: "error: missing required argument 'path'\n" };
    if ('failure' in added)
      return { kind: 'scripted', ...read, exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(added.failure) };
    created = added.created;
  }
  return {
    kind: 'scripted',
    ...read,
    ...(created === undefined ? {} : { created }),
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
  ...(result.created === undefined ? {} : { created: result.created }),
};
appendFileSync(config.log, `${JSON.stringify(record)}\n`);
process.exitCode = result.exitCode;
