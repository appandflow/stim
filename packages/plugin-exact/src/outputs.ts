import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type {
  ProjectPluginHost,
  ProjectPluginLinkedOutputs,
  ProjectPluginOutputClean,
  ProjectPluginOutputUse,
} from 'stim/plugin';
import { homeOf, isObject, launcherPins, readLauncher } from './toolchain.ts';

const LEDGER = '.exact-sweep.json';
const RECENT = "Exact's ledger stamps a unit in that time";
const BUN_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const HELP_TIMEOUT_MS = 60_000;
// Exact's clean waits up to 60 seconds for its sweep's lock before it reports busy. Stim gives one cleanOutput call
// 240 seconds, the help run included.
const CLEAN_TIMEOUT_MS = 170_000;
const GIT_TIMEOUT_MS = 10_000;
const CHECKOUT_OUTPUTS = ['host/web/dist', 'host/apple/.build', 'host/apple/.launch-parts', 'host/android/build'];

/**
 * The newest stamp per profile in Exact's `.exact-sweep.json` ledger (`{ units: { "<profile>#<hash>": ms } }`), which
 * Exact refreshes from the fingerprint files a build read. Null when the text is not that shape.
 */
function newestPerProfile(text: string): Record<string, number> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const units = isObject(parsed) ? parsed.units : undefined;
  if (!isObject(units)) return null;
  const newest: Record<string, number> = {};
  for (const [key, at] of Object.entries(units)) {
    const profile = key.split('#')[0];
    if (!profile || typeof at !== 'number' || !Number.isFinite(at)) return null;
    newest[profile] = Math.max(newest[profile] ?? 0, at);
  }
  return newest;
}

/**
 * When each Cargo profile of the `target/` `dir` was last used, by Exact's ledger.
 */
export function exactOutputUse(dir: string): ProjectPluginOutputUse {
  const ledgerPath = join(dir, LEDGER);
  if (!lstatSync(ledgerPath, { throwIfNoEntry: false })) return { lastUse: {}, recent: RECENT };
  let text;
  try {
    text = readFileSync(ledgerPath, 'utf8');
  } catch {
    return { unknown: `Exact's ${ledgerPath} cannot be read` };
  }
  const newest = newestPerProfile(text);
  return newest ? { lastUse: newest, recent: RECENT } : { unknown: `Exact's ${ledgerPath} is not a unit ledger` };
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/**
 * The report in `stdout` when it is exactly one version 1 object of Exact's `sweep.mjs clean --json`
 * (appandflow/exact#41), or null.
 */
function parseReport(stdout: string): ProjectPluginOutputClean | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed.version !== 1) return null;
  const { status, remove, kept, held, error } = parsed;
  if (
    (status !== 'ok' && status !== 'busy' && status !== 'refused' && status !== 'failed') ||
    !isStrings(remove) ||
    !isStrings(held) ||
    !Array.isArray(kept)
  )
    return null;
  const keptEntries: { path: string; why: string }[] = [];
  for (const entry of kept) {
    if (!isObject(entry) || typeof entry.path !== 'string' || typeof entry.why !== 'string') return null;
    keptEntries.push({ path: entry.path, why: entry.why });
  }
  return { status, remove, kept: keptEntries, held, ...(typeof error === 'string' ? { error } : {}) };
}

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

/**
 * Runs Exact's own cleaner on the idle Exact app that holds the `target/` `dir`: `<bun> <checkout>/scripts/sweep.mjs
 * clean <app> [--dry-run] --json`. The checkout is the one the app's `exact.mjs` resolves, which its `help` names on its
 * last line (`Exact checkout: <path> at <commit>`), run with the Bun its launcher pins; the cleaner runs with the Bun the
 * checkout's `package.json` pins, both from `~/.bun-<version>`. A dry run without one version 1 report, such as an
 * older checkout that prints no JSON, is `unsupported`, which keeps the target. A clean that ends without one is
 * `unknown`: it may have removed part.
 */
export async function exactCleanOutput(
  host: ProjectPluginHost,
  dir: string,
  { dryRun }: { dryRun: boolean },
): Promise<ProjectPluginOutputClean> {
  const app = dirname(dir);
  const home = homeOf(process.env);
  const bunAt = (version: string) => join(home, `.bun-${version}`, 'bin', 'bun');
  let launcher;
  try {
    launcher = readFileSync(join(app, 'exact.mjs'), 'utf8');
  } catch {
    return { unsupported: `${app}/exact.mjs cannot be read` };
  }
  const launcherBun = /ensureBun\(\s*["'](\d+\.\d+\.\d+)["']\s*\)/.exec(launcher)?.[1];
  if (!launcherBun) return { unsupported: `${app}/exact.mjs names no Bun version the way Stim reads it` };
  let help;
  try {
    const ran = await host.exec(bunAt(launcherBun), [join(app, 'exact.mjs'), 'help'], { timeoutMs: HELP_TIMEOUT_MS });
    if (ran.code !== 0) return { unsupported: `bun exact.mjs help failed: it exited with ${ran.code ?? 'a signal'}` };
    help = ran.stdout;
  } catch (error) {
    host.signal.throwIfAborted();
    return { unsupported: `bun exact.mjs help failed: ${firstLine(error)}` };
  }
  const checkout = /^Exact checkout: (\/.*) at [0-9a-f]+$/m.exec(help.trim().split('\n').at(-1) ?? '')?.[1];
  if (!checkout) return { unsupported: 'bun exact.mjs help does not name its Exact checkout' };
  let pinned: unknown;
  try {
    pinned = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));
  } catch {
    return { unsupported: `${checkout}/package.json cannot be read` };
  }
  const manager = isObject(pinned) ? pinned.packageManager : null;
  const version = typeof manager === 'string' && manager.startsWith('bun@') ? manager.slice('bun@'.length) : '';
  if (!BUN_VERSION.test(version)) return { unsupported: `${checkout}/package.json pins no Bun version` };
  let stdout = '';
  let why = 'it printed no version 1 report';
  try {
    const ran = await host.exec(
      bunAt(version),
      [join(checkout, 'scripts', 'sweep.mjs'), 'clean', app, ...(dryRun ? ['--dry-run'] : []), '--json'],
      { timeoutMs: CLEAN_TIMEOUT_MS },
    );
    stdout = ran.stdout;
    if (ran.code !== 0) why = `it exited with ${ran.code ?? 'a signal'}`;
  } catch (error) {
    host.signal.throwIfAborted();
    why = firstLine(error);
  }
  const report = parseReport(stdout);
  if (report) return report;
  return dryRun
    ? {
        unsupported: `the Exact checkout at ${checkout} has no clean that reports version 1 JSON (appandflow/exact#41): ${why}`,
      }
    : { unknown: why };
}

/**
 * The Exact checkout the app's launcher names by default and what builds leave in it, read without running the
 * launcher. As the launcher does, a path that leads nowhere from a linked worktree is tried from the main checkout. A
 * checkout named only by `EXACT` or `EXACT2` in a shell is not seen. Exact's own `target/`, the vendored Hermes
 * installer's and `node_modules` are left out.
 */
export async function exactLinkedOutputs({
  root,
  exec,
}: Pick<ProjectPluginHost, 'root' | 'exec'>): Promise<ProjectPluginLinkedOutputs> {
  const path = launcherPins(readLauncher(root) ?? '').exact2Default;
  if (path === null) return { unknown: `${root}/exact.mjs names no default Exact checkout the way Stim reads it` };
  const from = (base: string) =>
    existsSync(resolve(base, path, 'scripts', 'app-cli.mjs')) ? resolve(base, path) : null;
  let checkout = from(root);
  if (!checkout) {
    const args = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'];
    const { code, stdout } = await exec('git', args, { timeoutMs: GIT_TIMEOUT_MS });
    const [top, common] = stdout.trim().split('\n');
    if (code !== 0 || !top || !common) return { unknown: `git cannot tell whether ${root} is a linked worktree` };
    if (basename(common) === '.git') checkout = from(resolve(dirname(common), relative(top, realpathSync(root))));
  }
  if (!checkout) {
    const named = resolve(root, path);
    return existsSync(named) ? { unknown: `${named} is not an Exact checkout` } : { checkout: named, dirs: [] };
  }
  const android = join(checkout, 'host', 'android');
  const modules = existsSync(android) ? readdirSync(android, { withFileTypes: true }) : [];
  return {
    checkout,
    dirs: [
      ...CHECKOUT_OUTPUTS,
      ...modules.filter((entry) => entry.isDirectory()).map(({ name }) => `host/android/${name}/build`),
    ],
  };
}
