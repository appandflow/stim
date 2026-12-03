import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repositoryRoot = process.env.PLUGIN_RELEASE_PREP_ROOT ?? join(import.meta.dirname, '..');
const scope = '@stim-cli/plugin-';
const namePattern = /^[a-z][a-z0-9-]*$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const tagPattern = /^plugin-([a-z][a-z0-9-]*)-v(\d+\.\d+\.\d+)$/;
const usage = [
  'usage: node scripts/plugin-release-prep.mjs <name> <X.Y.Z>',
  '       node scripts/plugin-release-prep.mjs --tag plugin-<name>-v<X.Y.Z> [--latest <version>]',
].join('\n');

const fail = (message) => {
  process.stderr.write(`plugin-release-prep: ${message}\n`);
  process.exit(1);
};

const compareVersions = (left, right) => {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
};

const readPlugin = (name) => {
  if (!namePattern.test(name)) fail(`"${name}" is not a plugin name such as godot.\n${usage}`);
  const dir = `packages/plugin-${name}`;
  const path = join(repositoryRoot, dir, 'package.json');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return fail(`${dir}/package.json does not exist`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return fail(`${dir}/package.json is not valid JSON: ${error.message}`);
  }
  if (manifest.name !== `${scope}${name}`)
    fail(`${dir}/package.json is named "${manifest.name}", not "${scope}${name}"`);
  if (manifest.private === true) fail(`${dir}/package.json is private, so npm cannot publish it`);
  if (typeof manifest.version !== 'string' || !versionPattern.test(manifest.version))
    fail(`${dir}/package.json carries "${manifest.version}", not an X.Y.Z version`);
  return { dir, path, text, manifest };
};

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  process.stdout.write(`${usage}\n`);
  process.exit(args.length === 0 ? 1 : 0);
}

if (args[0] === '--tag') {
  const [, tag, flag, latest] = args;
  if (!tag || (flag !== undefined && flag !== '--latest') || args.length > 4) fail(usage);
  if (flag !== undefined && !versionPattern.test(latest ?? ''))
    fail(`--latest takes the X.Y.Z version latest points to, not "${latest ?? ''}"`);
  const match = tagPattern.exec(tag);
  if (!match || !versionPattern.test(match[2]))
    fail(`"${tag}" is not a plugin tag. A plugin tag is plugin-<name>-v<X.Y.Z>, with no prerelease suffix.`);
  const [, name, version] = match;
  const { dir, manifest } = readPlugin(name);
  if (manifest.version !== version) fail(`${dir}/package.json carries ${manifest.version}, but the tag is ${version}`);
  if (latest && compareVersions(version, latest) < 0)
    fail(
      `${manifest.name}@${version} is below ${latest}, which latest points to; publishing it would move latest back`,
    );
  process.stdout.write(`dir=${dir}\nname=${manifest.name}\nversion=${version}\n`);
  process.exit(0);
}

const [name, target] = args;
if (!target || args.length > 2) fail(usage);
const { dir, path, text, manifest } = readPlugin(name);
if (!versionPattern.test(target))
  fail(`"${target}" is not an X.Y.Z version. Plugins publish only to latest, so they take no prerelease suffix.`);
if (compareVersions(target, manifest.version) <= 0)
  fail(`${target} does not come after ${manifest.version}, which ${dir} already carries`);
const line = `  "version": "${manifest.version}",`;
const lines = text.match(/^ {2}"version": "[^"]*",$/gm) ?? [];
if (lines.length !== 1 || lines[0] !== line) fail(`${dir}/package.json has no single top-level ${line.trim()} line`);
writeFileSync(path, text.replace(line, `  "version": "${target}",`));
process.stdout.write(`plugin-release-prep: ${manifest.name} ${manifest.version} -> ${target}\n`);
process.stdout.write(`Next: open the version pull request, then tag its merge commit plugin-${name}-v${target}.\n`);
