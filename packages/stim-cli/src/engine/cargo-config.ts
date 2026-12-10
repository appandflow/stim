import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { userHome } from '@stim-cli/core/state';
import { isTomlTable, parseToml, type TomlTable } from './toml.ts';

export function nearestCargoDir(cwd: string): string | null {
  for (let at = cwd; ; at = dirname(at)) {
    if (existsSync(join(at, 'Cargo.toml'))) return at;
    if (dirname(at) === at || existsSync(join(at, '.git'))) return null;
  }
}

export function* cargoConfigs(cwd: string, env: NodeJS.ProcessEnv): Generator<{ file: string; doc: TomlTable }> {
  const dirs = [resolve(cwd, env.CARGO_HOME || join(userHome(env), '.cargo'))];
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.push(join(dir, '.cargo'));
    if (dirname(dir) === dir) break;
  }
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
