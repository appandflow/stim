'use strict';

// Fingerprint evaluator child: `fp-eval.cjs expo|embed|rn <root> <platform> [mode] [expo-constants dir]`, run with cwd at the project's
// real path and fp-trace.cjs preloaded. Writes one JSON object on fd 3; any failure exits non-zero.

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const outputs = globalThis[Symbol.for('stim.fingerprint.outputs')];
const resultFile = outputs?.result;
const [kind, root, platform, embedMode, constantsDir] = process.argv.slice(2);
const fromRoot = createRequire(path.join(root, 'package.json'));
const requireFrom = (dir, id) => require(createRequire(path.join(dir, 'package.json')).resolve(id));
const packageDir = (from, name) => path.dirname(from.resolve(`${name}/package.json`));

function write(result) {
  if (!resultFile) throw new Error('fingerprint result destination is unavailable');
  const encoded = JSON.stringify(result);
  if (Buffer.byteLength(encoded) > 64 * 1024 * 1024) throw new Error('fingerprint result exceeded its size limit');
  fs.writeFileSync(resultFile, encoded, { mode: 0o600 });
}

// @expo/cli's `getConfigEnvMode` (SDK 58, @expo/env exporting consumeConfigEnvMode) and `setNodeEnv` (SDK 55 to 57,
// which keep an inherited NODE_ENV); EAS_BUILD is parsed by getenv's `boolish`, which throws on other values.
function configMode(expoEnv) {
  if (typeof expoEnv.consumeConfigEnvMode !== 'function') {
    void process.env.BABEL_ENV;
    return process.env.NODE_ENV || 'development';
  }
  const explicit = expoEnv.consumeConfigEnvMode();
  if (explicit) return explicit;
  const eas = process.env.EAS_BUILD;
  if (eas === undefined) return 'development';
  if (!/^(true|false|1|0)$/i.test(eas)) throw new Error(`EAS_BUILD=${eas} is not a boolean`);
  return /^(true|1)$/i.test(eas) ? 'production' : 'development';
}

function loadExpo() {
  const expoDir = packageDir(fromRoot, 'expo');
  const cliDir = packageDir(createRequire(path.join(expoDir, 'package.json')), '@expo/cli');
  return {
    expoDir,
    expoEnv: requireFrom(cliDir, '@expo/env'),
    getConfig: fromRoot('expo/config').getConfig,
  };
}

function applyMode(expoEnv, mode) {
  process.env.NODE_ENV = mode;
  process.env.BABEL_ENV = process.env.BABEL_ENV || mode;
  globalThis['__DEV__'] = mode !== 'production';
  expoEnv.loadProjectEnv(root, { mode, silent: true });
}

// Keeps what @expo/fingerprint's normalizeSourceSkips reads through JSON: a value of another type becomes its type
// name, a string the parent refuses, and non-string array entries, which it ignores, are left out.
function portableSourceSkips(value) {
  if (value === null || typeof value === 'number') return value;
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string');
  return typeof value;
}

function fingerprintConfig() {
  const file = path.join(root, 'fingerprint.config.js');
  if (!fs.existsSync(file)) return null;
  const loaded = require(file);
  const exported = (loaded && loaded.default ? loaded.default : loaded) ?? {};
  const keys = Object.keys(exported);
  const { extraSources, sourceSkips } = exported;
  return Object.assign(
    { keys },
    extraSources === undefined ? {} : { extraSources },
    sourceSkips === undefined ? {} : { sourceSkips: portableSourceSkips(sourceSkips) },
  );
}

async function runtimeVersion(expoDir, config) {
  const updates = requireFrom(expoDir, '@expo/config-plugins').Updates;
  const resolve = updates.getRuntimeVersionAsync ?? updates.getRuntimeVersionNullableAsync;
  return (await resolve(root, config, platform)) ?? null;
}

async function expo() {
  const { expoDir, expoEnv, getConfig } = loadExpo();
  const mode = configMode(expoEnv);
  applyMode(expoEnv, mode);
  getConfig(root, { skipSDKVersionRequirement: true, skipPlugins: true });
  const { exp } = getConfig(root, { skipSDKVersionRequirement: true });
  return {
    mode,
    config: exp,
    runtimeVersion: await runtimeVersion(expoDir, exp),
    fingerprintConfig: fingerprintConfig(),
  };
}

// expo-constants' getAppConfig.js evaluates the config embedded in the binary. Versions that call loadProjectEnv
// take the mode from the build configuration; earlier ones call @expo/env's load(), which follows the build env's
// NODE_ENV. `embedMode` is `env` for the second kind.
function embed() {
  const { expoEnv, getConfig } = loadExpo();
  if (embedMode === 'env') requireFrom(constantsDir, '@expo/env').load(root);
  else applyMode(expoEnv, embedMode);
  return { config: getConfig(root, { isPublicConfig: true, skipSDKVersionRequirement: true }).exp };
}

// @react-native-community/cli 21 (PR #2817) bundles iOS and Android as core platforms instead of loading them from
// react-native's react-native.config.js, passing them to cli-config via `options.platforms`.
function bundledPlatforms(cliDir) {
  const platforms = {};
  for (const [name, id] of [
    ['ios', '@react-native-community/cli-platform-ios'],
    ['android', '@react-native-community/cli-platform-android'],
  ]) {
    let mod;
    try {
      mod = requireFrom(cliDir, id);
    } catch (error) {
      if (error?.code === 'MODULE_NOT_FOUND') continue;
      throw error;
    }
    platforms[name] = { projectConfig: mod.projectConfig, dependencyConfig: mod.dependencyConfig };
  }
  return platforms;
}

// cli-config's lazy getters run platform code only when serialized, so the result goes through JSON.stringify.
async function rn() {
  const cliDir = packageDir(fromRoot, '@react-native-community/cli');
  const cliConfig = requireFrom(cliDir, '@react-native-community/cli-config');
  const options = { projectRoot: root, selectedPlatform: platform };
  // cli-config 13 (React Native 0.74) takes the project root as its only argument; 14 and later take options.
  const { version } = requireFrom(cliDir, '@react-native-community/cli-config/package.json');
  const asyncLoad = typeof cliConfig.loadConfigAsync === 'function';
  let loaded = asyncLoad
    ? await cliConfig.loadConfigAsync(options)
    : (cliConfig.default ?? cliConfig.loadConfig)(Number.parseInt(version, 10) < 14 ? root : options);
  if (asyncLoad && !loaded?.platforms?.[platform]) {
    const platforms = bundledPlatforms(cliDir);
    if (platforms[platform]) loaded = await cliConfig.loadConfigAsync({ ...options, platforms });
  }
  const config = JSON.parse(JSON.stringify(loaded));
  const project = config.project?.[platform];
  if (!config.platforms?.[platform] || !project || Object.keys(project).length === 0)
    throw new Error(`react-native config has no ${platform} platform or project; is cwd the project root?`);
  return { config, fingerprintConfig: fingerprintConfig() };
}

// Stderr reaches the user, so every write masks the env values by the parent's rule (LLP 0033), including those .env
// files load here, which the parent never sees. fp-trace.cjs hands over the unproxied env, so masking records no reads.
const realEnv = outputs?.env ?? process.env;
const spawnNames = new Set(Object.keys(realEnv));
const secretName = new RegExp(outputs?.secretName ?? '(?!)', 'i');
function mask(text) {
  const values = Object.entries(realEnv)
    .filter(
      ([name, value]) =>
        value &&
        (spawnNames.has(name) || (name !== 'NODE_ENV' && name !== 'BABEL_ENV')) &&
        (value.length >= 8 || secretName.test(name)),
    )
    .map(([, value]) => value)
    // oxlint-disable-next-line unicorn/no-array-sort -- this runs on the project's Node, and toSorted needs Node 20
    .sort((a, b) => b.length - a.length);
  return values.reduce((acc, value) => acc.split(value).join('***'), text);
}
const writeStderr = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) =>
  writeStderr(typeof chunk === 'string' || Buffer.isBuffer(chunk) ? mask(String(chunk)) : chunk, ...rest);
const fail = (error) => {
  process.stderr.write(`${error && error.stack ? error.stack : String(error)}\n`);
  process.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

const modes = { expo, embed, rn };
Promise.resolve()
  .then(() => {
    if (!modes[kind]) throw new Error(`unknown evaluator ${kind}`);
    return modes[kind]();
  })
  .then((result) => {
    write(result);
    process.exit(0);
  }, fail);
