import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { userHome } from '@stim-cli/core/state';
import { isTomlTable, parseToml, type TomlTable } from './toml.ts';

export function nearestCargoDir(cwd: string): string | null {
  for (let at = cwd; ; at = dirname(at)) {
    if (existsSync(join(at, 'Cargo.toml'))) return at;
    if (dirname(at) === at || existsSync(join(at, '.git'))) return null;
  }
}

export function* cargoConfigs(cwd: string, env: NodeJS.ProcessEnv): Generator<{ file: string; doc: TomlTable }> {
  // Cargo resolves nearest project directory first, walking up to filesystem root, and CARGO_HOME last.
  const dirs: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.push(join(dir, '.cargo'));
    if (dirname(dir) === dir) break;
  }
  dirs.push(resolve(cwd, env.CARGO_HOME || join(userHome(env), '.cargo')));
  for (const dir of new Set(dirs)) {
    // Cargo prefers the extensionless file when both exist.
    const legacy = join(dir, 'config');
    const file = existsSync(legacy) ? legacy : join(dir, 'config.toml');
    try {
      yield { file, doc: parseToml(readFileSync(file, 'utf8')) };
    } catch {}
  }
}

const CARGO_WRAPPERS = [
  'RUSTC_WRAPPER',
  'CARGO_BUILD_RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER',
] as const;

export function cargoWrapperConfigured(cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (CARGO_WRAPPERS.some((key) => env[key] !== undefined)) return true;
  const seen = new Set<string>();
  const hasWrapper = (file: string, doc: ReturnType<typeof parseToml>): boolean => {
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      return false;
    }
    if (seen.has(real)) return false;
    seen.add(real);
    if (
      isTomlTable(doc.build) &&
      (doc.build['rustc-wrapper'] !== undefined || doc.build['rustc-workspace-wrapper'] !== undefined)
    )
      return true;
    const configuredEnv = doc.env;
    if (isTomlTable(configuredEnv) && CARGO_WRAPPERS.some((key) => configuredEnv[key] !== undefined)) return true;
    const includes = Array.isArray(doc.include) ? doc.include : [doc.include];
    return includes.some((entry) => {
      const path = isTomlTable(entry) ? entry.path : entry;
      if (typeof path !== 'string') return false;
      const included = resolve(dirname(file), path);
      try {
        return hasWrapper(included, parseToml(readFileSync(included, 'utf8')));
      } catch {
        return false;
      }
    });
  };
  for (const { file, doc } of cargoConfigs(cwd, env)) {
    if (hasWrapper(file, doc)) return true;
  }
  return false;
}

type MergedCargoEnvEntry = {
  value?: string;
  valueFile?: string;
  force?: boolean;
  relative?: boolean;
  stopped?: boolean;
};

function resolveCargoConfigEnv(cwd: string, env: NodeJS.ProcessEnv, key: string): string | undefined {
  const seen = new Set<string>();
  const merged: MergedCargoEnvEntry = {};
  const mergeFile = (file: string, doc: ReturnType<typeof parseToml>): void => {
    if (merged.stopped) return;
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    const configuredEnv = doc.env;
    if (isTomlTable(configuredEnv) && configuredEnv[key] !== undefined) {
      const entry = configuredEnv[key];
      if (typeof entry === 'string') {
        if (merged.value === undefined) {
          merged.value = entry;
          merged.valueFile = file;
        }
        // Cargo treats a bare string entry as a complete definition rather than a mergeable table.
        merged.stopped = true;
        return;
      }
      if (isTomlTable(entry)) {
        if (merged.value === undefined && typeof entry.value === 'string') {
          merged.value = entry.value;
          merged.valueFile = file;
        }
        if (merged.force === undefined && typeof entry.force === 'boolean') {
          merged.force = entry.force;
        }
        if (merged.relative === undefined && typeof entry.relative === 'boolean') {
          merged.relative = entry.relative;
        }
        if (merged.value !== undefined && merged.force !== undefined && merged.relative !== undefined) {
          merged.stopped = true;
          return;
        }
      }
    }
    const includes = Array.isArray(doc.include) ? doc.include : [doc.include];
    // Cargo gives later includes precedence over earlier ones.
    for (let i = includes.length - 1; i >= 0; i -= 1) {
      if (merged.stopped) return;
      const entry = includes[i];
      const path = isTomlTable(entry) ? entry.path : entry;
      if (typeof path !== 'string') continue;
      const included = resolve(dirname(file), path);
      try {
        mergeFile(included, parseToml(readFileSync(included, 'utf8')));
      } catch {}
    }
  };
  // cargoConfigs yields files from highest precedence (nearest project dir) to lowest (CARGO_HOME).
  // Cargo merges table fields for the same [env] key across layers instead of replacing the whole table.
  for (const { file, doc } of cargoConfigs(cwd, env)) {
    mergeFile(file, doc);
    if (merged.stopped) break;
  }
  if (merged.value === undefined) return env[key];
  if (!(merged.force === true || env[key] === undefined)) return env[key];
  // Cargo resolves `relative = true` with Path::join against the parent of the config file's directory,
  // preserving `..` segments so symlinks are traversed by the OS rather than collapsed lexically.
  if (merged.relative === true && merged.valueFile) {
    if (isAbsolute(merged.value)) return merged.value;
    const base = dirname(dirname(merged.valueFile));
    return base.endsWith(sep) ? `${base}${merged.value}` : `${base}${sep}${merged.value}`;
  }
  return merged.value;
}

export function cargoConfigEnvValue(cwd: string, env: NodeJS.ProcessEnv, key: string): string | undefined {
  return resolveCargoConfigEnv(cwd, env, key);
}

export function cargoBuildIncremental(cwd: string, env: NodeJS.ProcessEnv): boolean | undefined {
  const seen = new Set<string>();
  const findIncremental = (file: string, doc: ReturnType<typeof parseToml>): boolean | undefined => {
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      return undefined;
    }
    if (seen.has(real)) return undefined;
    seen.add(real);
    if (isTomlTable(doc.build) && typeof doc.build.incremental === 'boolean') return doc.build.incremental;
    const includes = Array.isArray(doc.include) ? doc.include : [doc.include];
    // Cargo gives later includes precedence over earlier ones.
    for (let i = includes.length - 1; i >= 0; i -= 1) {
      const entry = includes[i];
      const path = isTomlTable(entry) ? entry.path : entry;
      if (typeof path !== 'string') continue;
      const included = resolve(dirname(file), path);
      try {
        const found = findIncremental(included, parseToml(readFileSync(included, 'utf8')));
        if (found !== undefined) return found;
      } catch {}
    }
    return undefined;
  };
  for (const { file, doc } of cargoConfigs(cwd, env)) {
    const found = findIncremental(file, doc);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function cargoConfigEnvMatching(cwd: string, env: NodeJS.ProcessEnv, pattern: RegExp): Record<string, string> {
  const keys = new Set<string>();
  const seen = new Set<string>();
  const collect = (file: string, doc: ReturnType<typeof parseToml>): void => {
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    const configuredEnv = doc.env;
    if (isTomlTable(configuredEnv)) {
      for (const [key, entry] of Object.entries(configuredEnv)) {
        if (!pattern.test(key)) continue;
        if (typeof entry === 'string' || (isTomlTable(entry) && typeof entry.value === 'string')) {
          keys.add(key);
        }
      }
    }
    const includes = Array.isArray(doc.include) ? doc.include : [doc.include];
    for (const entry of includes) {
      const path = isTomlTable(entry) ? entry.path : entry;
      if (typeof path !== 'string') continue;
      const included = resolve(dirname(file), path);
      try {
        collect(included, parseToml(readFileSync(included, 'utf8')));
      } catch {}
    }
  };
  for (const { file, doc } of cargoConfigs(cwd, env)) {
    collect(file, doc);
  }
  const resolved: Record<string, string> = {};
  for (const key of keys) {
    const value = resolveCargoConfigEnv(cwd, env, key);
    if (value !== undefined) resolved[key] = value;
  }
  return resolved;
}
