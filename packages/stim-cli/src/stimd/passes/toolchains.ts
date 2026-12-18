import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { defaultToolchainProbe, projectNodeBin, resolveNodePinSpec, satisfiesNodePin } from '@stim-cli/core/toolchain';
import { canonicalPath } from '../../commands/gc/paths.ts';
import { listedRoots } from '../../commands/gc/worktrees.ts';
import { STAGING } from '../../commands/gc/gradle-versions.ts';
import { androidHome } from '../../devices/android.ts';
import { androidRequirements } from '../../engine/toolchain.ts';
import { getExecutor } from '../../exec.ts';
import { isOnMountedVolume, listMountedVolumes, measuredDirectorySizeAsync } from '../../fs-util.ts';
import { loadConfig } from '../../workspace/config.ts';
import { discoverCheckouts } from '../../workspace/discovery.ts';
import { readOpenExecutablesAsync, readRunningProcessesAsync } from '../../workspace/running-from.ts';
import { machineCleanupRefusal, type ToolCache, type ToolCachePlan } from './unowned.ts';

const SIZE_TIMEOUT_MS = 300_000;

/** A file that exists but cannot be read, so the pin it may hold is unknown. */
class Unreadable extends Error {}

const missing = (error: unknown): boolean => {
  const code = error instanceof Error && 'code' in error ? error.code : null;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR';
};

function readOptional(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw new Unreadable(`${path} cannot be read`);
  }
}

function entries(dir: string, directories: boolean): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (directories ? entry.isDirectory() : entry.isFile()))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Every path the running processes name on their command lines or run as their executable or a library. */
async function processPaths(operation?: StimContext): Promise<string[] | null> {
  const running = await readRunningProcessesAsync(operation?.signal);
  const opened = running && (await readOpenExecutablesAsync(operation?.signal));
  return running && opened ? [...running.commands.map(({ line }) => line), ...opened] : null;
}

const under = (dir: string): RegExp => new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`);

interface Installed {
  tool: string;
  label: string;
  dir: string;
  command: readonly string[] | null;
}

/** One tool's installed versions, which of them something on this machine names, or why that is unknown. */
interface Toolchain {
  installed: Installed[];
  pinned: (dir: string) => boolean;
  blocked: string | null;
}

/** `installed` with the pins `pins` reads, or every version kept when a file that may name one cannot be read. */
function pinnedBy(installed: Installed[], pins: () => (dir: string) => boolean): Toolchain {
  try {
    return { installed, pinned: pins(), blocked: null };
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return { installed, pinned: () => false, blocked: `${error.message}, and may name any version` };
  }
}

/**
 * Plans every installed version nothing pins: kept with `blocked` as the reason, or while a process uses it. The
 * staging directories an earlier removal left always go.
 */
function judge(toolchain: Toolchain, blocked: string | null, paths: readonly string[] | null): ToolCachePlan[] {
  return toolchain.installed.flatMap((entry) => {
    const leftover = STAGING.test(basename(entry.dir));
    if (!leftover && toolchain.pinned(entry.dir)) return [];
    const cache: ToolCache = {
      tool: entry.tool,
      label: entry.label,
      paths: [entry.dir],
      command: entry.command,
      running: under(entry.dir),
      opened: true,
    };
    const user = paths?.find((path) => cache.running.test(path));
    const kept = leftover
      ? null
      : (blocked ??
        (paths === null
          ? 'the running processes cannot be listed'
          : user
            ? `a process uses it: ${user.slice(0, 120)}`
            : null));
    return [{ cache, bytes: null, kept }];
  });
}

function leftovers(dir: string, tool: string, label: string): Installed[] {
  return entries(dir, true)
    .filter((name) => STAGING.test(name))
    .map((name) => ({ tool, label: `${label}, an unfinished removal`, dir: join(dir, name), command: null }));
}

/** `root` and every directory above it, nearest first, as rustup searches for a toolchain file. */
function upward(root: string): string[] {
  const dirs = [root];
  for (let dir = root; dir !== parse(root).root;) dirs.push((dir = dirname(dir)));
  return dirs;
}

const SHIPPED_GLOBALS = new Set(['npm', 'corepack']);

/** Whether a Node version holds global packages besides those Node ships, which `nvm install` does not bring back. */
function holdsGlobals(dir: string): boolean {
  try {
    return readdirSync(join(dir, 'lib', 'node_modules')).some(
      (name) => !name.startsWith('.') && !SHIPPED_GLOBALS.has(name),
    );
  } catch (error) {
    return !missing(error);
  }
}

function nodeToolchain(env: NodeJS.ProcessEnv, projects: readonly string[]): Toolchain {
  const nvm = env.NVM_DIR || join(homedir(), '.nvm');
  const root = join(nvm, 'versions', 'node');
  const versions = entries(root, true).filter((name) => /^v\d+\.\d+\.\d+$/.test(name));
  const installed = [
    ...versions.map((version) => ({
      tool: 'node',
      label: `Node ${version} (nvm), used by no known project`,
      dir: join(root, version),
      command: null,
    })),
    ...leftovers(root, 'node', 'Node (nvm)'),
  ];
  return pinnedBy(installed, () => {
    const probe = { ...defaultToolchainProbe(), read: readOptional };
    const keep = new Set(versions.filter((version) => holdsGlobals(join(root, version))));
    for (const alias of entries(join(nvm, 'alias'), false)) {
      const spec = resolveNodePinSpec(readOptional(join(nvm, 'alias', alias))?.trim() ?? '', env, probe);
      const newest = spec
        ? versions
            .filter((version) => satisfiesNodePin(version, spec))
            .toSorted((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
        : undefined;
      if (newest) keep.add(newest);
    }
    for (const project of projects) {
      const bin = projectNodeBin(project, env, probe, parse(project).root)?.bin;
      if (bin && dirname(dirname(bin)) === root) keep.add(basename(dirname(bin)));
    }
    if (dirname(dirname(dirname(process.execPath))) === root) keep.add(basename(dirname(dirname(process.execPath))));
    return (dir) => keep.has(basename(dir));
  });
}

const HOST_TRIPLE = /^[a-z][a-z0-9_]*(-[a-z0-9_.]+){2,3}$/;

/** Whether the rustup toolchain directory `name` is the one `channel` names: itself, or it for a host. */
function namesToolchain(name: string, channel: string): boolean {
  return name === channel || (name.startsWith(`${channel}-`) && HOST_TRIPLE.test(name.slice(channel.length + 1)));
}

function toolchainChannel(text: string): string | null {
  const channel = /^\s*channel\s*=\s*["']([^"']+)["']/m.exec(text)?.[1];
  if (channel) return channel;
  const line = text.trim();
  return /^[\w.-]+$/.test(line) ? line : null;
}

function rustToolchain(env: NodeJS.ProcessEnv, projects: readonly string[]): Toolchain | null {
  const cargoRustup = join(env.CARGO_HOME || join(homedir(), '.cargo'), 'bin', 'rustup');
  const rustup = getExecutor().findExecutable('rustup', { env }) ?? (existsSync(cargoRustup) ? cargoRustup : null);
  if (!rustup) return null;
  const home = env.RUSTUP_HOME || join(homedir(), '.rustup');
  const root = join(home, 'toolchains');
  const installed = entries(root, true)
    .filter((name) => !STAGING.test(name))
    .map((name) => ({
      tool: 'rustup',
      label: `Rust toolchain ${name}, used by no known project`,
      dir: join(root, name),
      command: [rustup, 'toolchain', 'uninstall', name],
    }));
  return pinnedBy(installed, () => {
    const channels = new Set<string>();
    const settings = readOptional(join(home, 'settings.toml')) ?? '';
    const fallback = /^\s*default_toolchain\s*=\s*"([^"]+)"/m.exec(settings)?.[1];
    if (fallback) channels.add(fallback);
    const overrides = settings.split(/^\[overrides\]\s*$/m)[1]?.split(/^\[/m)[0] ?? '';
    for (const [, toolchain] of overrides.matchAll(/^\s*"[^"]*"\s*=\s*"([^"]+)"/gm))
      if (toolchain) channels.add(toolchain);
    for (const project of projects)
      for (const dir of upward(project)) {
        const text = readOptional(join(dir, 'rust-toolchain.toml')) ?? readOptional(join(dir, 'rust-toolchain'));
        if (text === null) continue;
        const channel = toolchainChannel(text);
        if (channel) channels.add(channel);
        break;
      }
    return (dir) => [...channels].some((channel) => namesToolchain(basename(dir), channel));
  });
}

const NDK_VERSION = /\bndkVersion\s*[=(]?\s*["']([\d.]+)["']|^\s*android\.ndkVersion\s*=\s*([\d.]+)/gm;

/** The NDK versions a project's Android build names: in its Gradle files, its version catalog or React Native's. */
function projectNdkVersions(project: string): string[] {
  const files = [project, join(project, 'android')].flatMap((root) =>
    [
      'build.gradle',
      'build.gradle.kts',
      'gradle.properties',
      join('app', 'build.gradle'),
      join('app', 'build.gradle.kts'),
      join('gradle', 'libs.versions.toml'),
    ].map((name) => join(root, name)),
  );
  const versions = files.flatMap((file) =>
    [...(readOptional(file) ?? '').matchAll(NDK_VERSION)].map((match) => match[1] ?? match[2] ?? ''),
  );
  const reactNative = androidRequirements(project).ndk;
  return [...versions, ...(reactNative ? [reactNative] : [])].filter(Boolean);
}

function ndkToolchain(env: NodeJS.ProcessEnv, projects: readonly string[]): Toolchain {
  const root = join(androidHome(env), 'ndk');
  const installed = [
    ...entries(root, true)
      .filter((name) => /^\d+(\.\d+)+$/.test(name))
      .map((version) => ({
        tool: 'ndk',
        label: `Android NDK ${version}, used by no known project`,
        dir: join(root, version),
        command: null,
      })),
    ...leftovers(root, 'ndk', 'Android NDK'),
  ];
  return pinnedBy(installed, () => {
    const used = new Set(projects.flatMap(projectNdkVersions));
    return (dir) => used.has(basename(dir));
  });
}

/**
 * The projects Stim knows, registered and discovered, or why their pins are unknown: no registry, or a project that
 * is missing from a volume that is not mounted. A project gone from a mounted volume pins nothing.
 */
async function knownProjects(operation?: StimContext): Promise<{ projects: string[] } | { unknown: string }> {
  const config = loadConfig();
  if (config === null) return { unknown: 'no Stim config lists the projects that use a version' };
  const listed = listedRoots();
  const discovered = await discoverCheckouts(config, listed, operation);
  const projects = [...new Set([...listed, ...discovered.map(({ path }) => path)].map(canonicalPath))];
  const mounted = listMountedVolumes();
  const unmounted = projects.find((project) => !existsSync(project) && !isOnMountedVolume(project, mounted));
  if (unmounted) return { unknown: `the known project ${unmounted} is on a volume that is not mounted` };
  return { projects: projects.filter((project) => existsSync(project)) };
}

// @ref LLP 0003#toolchains-no-known-project-uses -- keep what a known project, nvm, rustup or a process names
/**
 * The Node versions under nvm, the rustup toolchains and the Android NDKs that no project Stim knows uses, nor nvm's
 * aliases, rustup's default and overrides, or a running process, sized, as tool caches rung 9 removes: a rustup
 * toolchain through `rustup toolchain uninstall`, a Node version or an NDK by deleting its directory. A Node version
 * that holds global packages besides npm and corepack is kept. A tool's versions are all kept when a file that may pin
 * one cannot be read.
 */
export async function surveyToolchains(operation?: StimContext): Promise<ToolCachePlan[]> {
  if (process.platform === 'win32') return [];
  const env = operation?.env ?? process.env;
  // @ref LLP 0002#machine-wide-deletion-refuses-in-a-scoped-home -- tests must not clean the real machine
  const reads = [nodeToolchain, rustToolchain, ndkToolchain].map(
    (read) => (from: NodeJS.ProcessEnv, projects: readonly string[]) => {
      const toolchain = read(from, projects);
      const dirs = toolchain?.installed.map(({ dir }) => dir) ?? [];
      return toolchain && !machineCleanupRefusal(from, dirs) ? toolchain : null;
    },
  );
  if (!reads.some((read) => read(env, [])?.installed.length)) return [];
  const known = await knownProjects(operation);
  const projects = 'projects' in known ? known.projects : [];
  const judged = reads.flatMap((read) => read(env, projects) ?? []);
  const candidates = judged.some((toolchain) => toolchain.installed.some((entry) => !toolchain.pinned(entry.dir)));
  const paths = candidates ? await processPaths(operation) : [];
  const plans: ToolCachePlan[] = [];
  for (const toolchain of judged)
    for (const plan of judge(toolchain, toolchain.blocked ?? ('unknown' in known ? known.unknown : null), paths))
      plans.push({
        ...plan,
        bytes: await measuredDirectorySizeAsync(plan.cache.paths[0] ?? '', {
          timeoutMs: SIZE_TIMEOUT_MS,
          signal: operation?.signal,
        }),
      });
  return plans;
}
