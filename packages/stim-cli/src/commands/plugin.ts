import chalk from 'chalk';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { isJsonObject } from '@stim-cli/core/state';
import { runProcessOperation } from '../cli-operation.ts';
import { defineOp, type Op } from '../cli/define-op.ts';
import { operationState } from '../engine/operation-state.ts';
import { BUILTIN_PLUGINS, builtinPlugin } from '../plugin-builtins.ts';
import { PluginStoreRefusal } from '../plugin-store.ts';
import { readSettingsContext } from '../workspace/settings-payload.ts';

interface PluginRefusal {
  code: string;
  message: string;
  remedy: string;
}

class Refusal extends Error {
  readonly code: string;
  readonly remedy: string;

  constructor(code: string, message: string, remedy: string) {
    super(message);
    this.code = code;
    this.remedy = remedy;
  }
}

interface PluginCheck {
  kind: string;
  name: string;
  passed: boolean;
  error?: string;
}

/** The payload `stim plugin test --json` prints. */
interface PluginTestPayload {
  reference: string;
  kinds: Record<string, unknown>;
  /** Declared kinds the command does not run, with the reason. */
  skipped: Array<{ kind: string; reason: string }>;
  checks: PluginCheck[];
  passed: boolean;
}

const TESTED_KINDS = new Set(['transport', 'agent-driver', 'project']);

const CACHE_PROVIDER_SKIP =
  'a cache provider runs in the calling process; test it with runCacheProviderContract from stim/plugin in its own tests';

async function run(json: boolean, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof Refusal) && !(error instanceof PluginStoreRefusal)) throw error;
    const refusal: PluginRefusal = { code: error.code, message: error.message, remedy: error.remedy };
    console.error(chalk.red(`${refusal.code}: ${refusal.message}`));
    console.error(chalk.dim(refusal.remedy));
    if (json) console.log(JSON.stringify(refusal));
    process.exitCode = 1;
  }
}

async function declaredKinds(reference: string, cwd: string): Promise<Record<string, unknown>> {
  const builtin = builtinPlugin(reference);
  if (reference.startsWith('builtin:')) {
    if (!builtin)
      throw new Refusal(
        'STIM_BAD_ARG',
        `This Stim bundles no plugin named ${reference}.`,
        `The built-in plugins are ${Object.keys(BUILTIN_PLUGINS)
          .map((name) => `builtin:${name}`)
          .join(', ')}.`,
      );
    if (builtin.untested)
      throw new Refusal('STIM_BAD_ARG', `${reference} is not tested: ${builtin.untested}.`, 'Test another plugin.');
    const { PLUGIN_API } = await import('../plugin-refs.ts');
    return { [builtin.kind]: PLUGIN_API[builtin.kind] };
  }
  const { manifestKinds } = await import('../plugin-refs.ts');
  try {
    return await manifestKinds(reference, cwd);
  } catch (error) {
    let failure = error;
    try {
      const kinds = directoryKinds(reference, cwd);
      if (kinds) return kinds;
    } catch (manifestError) {
      failure = manifestError;
    }
    throw new Refusal(
      'STIM_BAD_ARG',
      `${reference} does not resolve from ${cwd}: ${(failure instanceof Error ? failure.message : String(failure)).split('\n')[0]}`,
      'Name a plugin directory or module path, a package installed here, or builtin:<name>.',
    );
  }
}

// Node's resolver (require.resolve) finds a directory only through its `main` or index file, which a project plugin
// does not have, so the package.json of a directory that declares the project kind is read directly.
function directoryKinds(reference: string, cwd: string): Record<string, unknown> | null {
  if (!reference.startsWith('.') && !isAbsolute(reference)) return null;
  const file = join(resolve(cwd, reference), 'package.json');
  if (!existsSync(file)) return null;
  const manifest: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const plugin = isJsonObject(manifest) ? manifest.stimPlugin : null;
  const kinds = isJsonObject(plugin) ? plugin.kinds : null;
  return isJsonObject(kinds) && kinds.project !== undefined ? kinds : null;
}

/**
 * A relative path such as `plugins/acme` names that directory when it exists, then a plugin `stim plugin add`
 * installed, by package, package@version or short name, and only then a package resolved from `cwd`.
 */
async function moduleReference(given: string, cwd: string): Promise<string> {
  if (given.startsWith('builtin:') || given.startsWith('.') || isAbsolute(given)) return given;
  if (existsSync(join(cwd, given))) return `./${given}`;
  const { readProjectPlugins } = await import('../integrations/plugin-projects.ts');
  const { bundledProjectIds } = await import('../integrations/projects.ts');
  const [entry] = readProjectPlugins([given], bundledProjectIds());
  return entry?.source === 'npm' && entry.install && entry.problem === null ? entry.dir : given;
}

async function testPlugin(given: string, cwd: string, context: StimContext): Promise<PluginTestPayload> {
  const reference = await moduleReference(given, cwd);
  const kinds = await declaredKinds(reference, cwd);
  const skipped = Object.keys(kinds)
    .filter((kind) => !TESTED_KINDS.has(kind))
    .map((kind) => ({
      kind,
      reason: kind === 'cache-provider' ? CACHE_PROVIDER_SKIP : `stim plugin test has no kit for ${kind}`,
    }));
  const tested = Object.keys(kinds).filter((kind) => TESTED_KINDS.has(kind));
  if (tested.length === 0)
    throw new Refusal(
      'STIM_BAD_ARG',
      `${reference} declares no plugin kind this command tests (${Object.keys(kinds).join(', ') || 'stimPlugin.kinds is empty'}).`,
      skipped.length
        ? skipped.map(({ kind, reason }) => `${kind}: ${reason}.`).join(' ')
        : 'Declare stimPlugin.kinds in its package.json, such as {"transport": 1}, {"agent-driver": 1} or {"project": 1}.',
    );
  const { runContract } = await import('../plugin-kit.ts');
  const checks: PluginCheck[] = [];
  const scratch = mkdtempSync(join(tmpdir(), 'stim-plugin-test-'));
  const remove = () => rmSync(scratch, { recursive: true, force: true });
  const state = operationState(context);
  state.exitCleanups.add(remove);
  state.handled = true;
  const env = {
    HOME: join(scratch, 'home'),
    PATH: join(scratch, 'bin'),
    STIM_HOME: join(scratch, 'stim-home'),
    STIM_AGENT_DEVICE_BIN: join(scratch, 'missing'),
  };
  try {
    for (const kind of tested) {
      const results =
        kind === 'project'
          ? await runContract('project', { reference, baseDir: cwd })
          : kind === 'transport'
            ? await runContract('transport', { reference, baseDir: cwd, env, options: {} })
            : await runContract('agent-driver', {
                reference,
                baseDir: cwd,
                ...(builtinPlugin(reference) ? { id: reference.slice('builtin:'.length) } : {}),
                unavailableInput: { env, stateDir: join(scratch, 'driver'), claimRoot: join(scratch, 'driver.claims') },
                app: { client: 'stim-plugin-test', session: randomUUID(), bundleId: 'dev.stim.plugin-test', pid: 1 },
              });
      for (const result of results) checks.push({ kind, ...result });
    }
  } finally {
    state.exitCleanups.delete(remove);
    remove();
  }
  return { reference: given, kinds, skipped, checks, passed: checks.every((check) => check.passed) };
}

const list = defineOp({
  name: 'list',
  description: 'List the plugins this Stim bundles and the ones the settings name, with the kind integer each speaks',
  options: { json: { flags: '--json', description: 'print the plugins as JSON' } },
  run: ({ options }) =>
    run(Boolean(options.json), async () => {
      const { listPlugins, PLUGIN_API } = await import('../plugin-refs.ts');
      const plugins = await listPlugins(await readSettingsContext(process.cwd(), process.env));
      if (options.json) {
        console.log(JSON.stringify({ api: PLUGIN_API, plugins }));
        return;
      }
      const width = Math.max(...plugins.map((plugin) => plugin.name.length));
      for (const plugin of plugins) {
        const kinds = Object.entries(plugin.kinds)
          .map(([kind, version]) => `${kind} ${String(version)}`)
          .join(', ');
        const selected = plugin.selectedBy.length ? `  selected by ${plugin.selectedBy.join(', ')}` : '';
        const from =
          plugin.install === 'npm' && plugin.installDir
            ? `  ${plugin.package}@${plugin.version ?? ''} from npm`
            : plugin.install === 'shipped'
              ? '  shipped with Stim'
              : '';
        console.log(`${plugin.name.padEnd(width)}  ${kinds || 'no stimPlugin.kinds'}${selected}${from}`);
        if (!plugin.accepted) console.log(chalk.yellow(`  not loadable: ${plugin.reason}`));
      }
      const speaks = Object.entries(PLUGIN_API)
        .map(([kind, version]) => `${kind} ${version}`)
        .join(', ');
      console.error(chalk.dim(`This Stim speaks ${speaks}.`));
    }),
});

const stderrLog = (line: string) => console.error(chalk.dim(line));

const add = defineOp({
  name: 'add',
  arguments: '<package>',
  argumentDescriptions: {
    package: 'the full npm package name, such as @stim-cli/plugin-godot, optionally with @<version> to pin it',
  },
  description:
    'Install a project plugin from npm into a folder Stim owns and turn it on, writing <package>@<version> into the machine setting plugins',
  options: { json: { flags: '--json', description: 'print the install as JSON' } },
  run: ({ args: [given], options }) =>
    run(Boolean(options.json), async () => {
      const { addPlugin } = await import('../plugin-store.ts');
      const result = await addPlugin(given, { env: process.env, log: stderrLog });
      if (options.json) {
        console.log(JSON.stringify(result));
        return;
      }
      console.log(
        `${result.package}@${result.version} is installed and turned on${result.previous ? ` in place of ${result.previous}` : ''}.`,
      );
    }),
});

const remove = defineOp({
  name: 'remove',
  arguments: '<plugin>',
  argumentDescriptions: { plugin: 'an installed plugin by package, package@version or short name' },
  description: 'Take a plugin out of the machine setting plugins and delete its npm install',
  options: { json: { flags: '--json', description: 'print what was removed as JSON' } },
  run: ({ args: [given], options }) =>
    run(Boolean(options.json), async () => {
      const { removePlugin } = await import('../plugin-store.ts');
      const result = await removePlugin(given);
      if (options.json) {
        console.log(JSON.stringify(result));
        return;
      }
      for (const entry of result.entries) console.log(`Removed the plugins entry ${entry}.`);
      for (const dir of result.installs) console.log(`Deleted ${dir}.`);
    }),
});

const update = defineOp({
  name: 'update',
  arguments: '[plugin]',
  argumentDescriptions: { plugin: 'one installed plugin by package or short name; every npm install when omitted' },
  description:
    'Move npm-installed plugins to their latest version, keeping the installed one when the latest speaks a kind integer this Stim does not',
  options: { json: { flags: '--json', description: 'print each plugin outcome as JSON' } },
  run: ({ args: [given], options }) =>
    run(Boolean(options.json), async () => {
      const { updatePlugins } = await import('../plugin-store.ts');
      const results = await updatePlugins(given, { env: process.env, log: stderrLog });
      if (options.json) {
        console.log(JSON.stringify({ plugins: results }));
        return;
      }
      for (const result of results) {
        if (result.status === 'updated')
          console.log(`${result.package} moved from ${result.previous} to ${result.version}.`);
        else if (result.status === 'current') console.log(`${result.package}@${result.version} is the latest.`);
        else {
          console.log(
            chalk.yellow(`${result.package} stays at ${result.version}: ${result.reason.replace(/\.$/, '')}.`),
          );
          console.log(chalk.dim(result.remedy));
        }
      }
    }),
});

const test = defineOp({
  name: 'test',
  arguments: '<plugin>',
  argumentDescriptions: {
    plugin:
      'a plugin directory or module path, a plugin stim plugin add installed, a package installed here, or builtin:<name>',
  },
  description:
    'Run the contract kit of each kind the plugin declares, with the module loaded in a worker thread as Stim runs it; a project plugin is checked from its package.json and module path, without importing the module',
  options: { json: { flags: '--json', description: 'print the checks as JSON' } },
  run: ({ args: [reference], options }) =>
    run(Boolean(options.json), async () => {
      const cwd = process.cwd();
      const { value: payload } = await runProcessOperation(cwd, (context) => testPlugin(reference, cwd, context));
      if (!payload.passed) process.exitCode = 1;
      if (options.json) {
        console.log(JSON.stringify(payload));
        return;
      }
      for (const { kind, reason } of payload.skipped) console.error(chalk.dim(`${kind} not tested: ${reason}`));
      for (const check of payload.checks) {
        const mark = check.passed ? chalk.green('pass') : chalk.red('FAIL');
        console.log(`${mark}  ${check.kind}: ${check.name}${check.error ? ` (${check.error})` : ''}`);
      }
      const passed = payload.checks.filter((check) => check.passed).length;
      console.log(`${passed} of ${payload.checks.length} checks passed`);
    }),
});

const plugin: Op = defineOp({
  name: 'plugin',
  description: 'Install, remove, update and list plugins, and test one against the plugin contract',
  commands: [add, remove, update, list, test],
});

export default plugin;
