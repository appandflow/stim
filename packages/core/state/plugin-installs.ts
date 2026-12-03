import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { configDir } from '../index.ts';
import { isJsonObject } from './json-file.ts';
import { parsePluginPackageEntry, SHIPPED_PLUGIN_PACKAGE_PREFIX } from './settings-registry.ts';

export const PLUGIN_INSTALL_RECORD = 'install.json';

/** `$STIM_HOME/plugins`, where `stim plugin add` installs project plugins from npm. */
export function pluginsRoot(): string {
  return join(configDir(), 'plugins');
}

/** The short name a package goes by once installed: its name without `@stim-cli/plugin-`, else the name itself. */
export function pluginShortName(pkg: string): string {
  return pkg.startsWith(SHIPPED_PLUGIN_PACKAGE_PREFIX) ? pkg.slice(SHIPPED_PLUGIN_PACKAGE_PREFIX.length) : pkg;
}

/** The folder name of an install: the package with `/` as `+`, then `@<version>`. */
export function pluginInstallFolder(pkg: string, version: string): string {
  return `${pkg.replace('/', '+')}@${version}`;
}

function parseInstallFolder(name: string): { package: string; version: string } | null {
  const parsed = parsePluginPackageEntry(name.replace('+', '/'));
  return parsed?.version && pluginInstallFolder(parsed.package, parsed.version) === name
    ? { package: parsed.package, version: parsed.version }
    : null;
}

/**
 * The claim root of the install folder `installDir`: an offloaded build that loads the install holds a shared claim
 * there, and the store deletes the folder only while none is held.
 */
export function pluginInstallClaimRoot(installDir: string): string {
  return join(dirname(installDir), '.claims', basename(installDir));
}

/** The plugin package's own directory inside an install folder. */
export function pluginPackageDir(installDir: string, pkg: string): string {
  return join(installDir, 'node_modules', ...pkg.split('/'));
}

/** What `stim plugin add` records about an install in its `install.json`. */
export interface PluginInstallRecord {
  package: string;
  version: string;
  /** The lockfile's integrity for the plugin package. */
  integrity: string;
  installedAt: string;
}

export interface PluginInstall {
  package: string;
  version: string;
  /** The install folder under `pluginsRoot()`. */
  dir: string;
  record: PluginInstallRecord;
}

export function readPluginInstallRecord(dir: string): PluginInstallRecord | null {
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(join(dir, PLUGIN_INSTALL_RECORD), 'utf8'));
  } catch {
    return null;
  }
  if (
    !isJsonObject(record) ||
    typeof record.package !== 'string' ||
    typeof record.version !== 'string' ||
    typeof record.integrity !== 'string' ||
    typeof record.installedAt !== 'string'
  )
    return null;
  return {
    package: record.package,
    version: record.version,
    integrity: record.integrity,
    installedAt: record.installedAt,
  };
}

/**
 * Every install folder under `root`, in name order: a folder named `<package>@<version>` whose `install.json` records
 * that package and version. Any other folder, such as a user's own plugin directory, is not Stim's.
 */
export function pluginInstalls(root: string = pluginsRoot()): PluginInstall[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names.toSorted().flatMap((name) => {
    const parsed = parseInstallFolder(name);
    if (!parsed) return [];
    const dir = join(root, name);
    const record = readPluginInstallRecord(dir);
    return record?.package === parsed.package && record.version === parsed.version ? [{ ...parsed, dir, record }] : [];
  });
}

/** The lockfile's integrity for `pkg` in the install folder `dir`, or null when it has none. */
export function lockfileIntegrity(dir: string, pkg: string): string | null {
  try {
    const lock: unknown = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    const packages = isJsonObject(lock) && isJsonObject(lock.packages) ? lock.packages : null;
    const entry = packages?.[`node_modules/${pkg}`];
    return isJsonObject(entry) && typeof entry.integrity === 'string' ? entry.integrity : null;
  } catch {
    return null;
  }
}

/**
 * Why the install folder `install` cannot serve its package, or null when it can: its record, lockfile integrity and
 * package manifest must agree with the folder name.
 */
export function pluginInstallProblem(install: PluginInstall): string | null {
  if (lockfileIntegrity(install.dir, install.package) !== install.record.integrity)
    return `the lockfile at ${install.dir} does not hold the integrity ${PLUGIN_INSTALL_RECORD} recorded`;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(pluginPackageDir(install.dir, install.package), 'package.json'), 'utf8'));
  } catch {
    return `the install at ${install.dir} has no readable ${install.package}/package.json`;
  }
  if (!isJsonObject(manifest) || manifest.name !== install.package || manifest.version !== install.version)
    return `the package in ${install.dir} is not ${install.package}@${install.version}`;
  return null;
}
