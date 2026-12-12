import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import type { SettingsObject } from '../workspace/settings.ts';

export type WindowsBuildConfiguration = 'debug' | 'release';

export function resolveWindowsConfiguration(value: string | null | undefined): WindowsBuildConfiguration {
  if (value === undefined || value === null) return 'debug';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'debug' || normalized === 'release') return normalized;
  throw Object.assign(new Error(`Unsupported Windows configuration "${value}". Use Debug or Release.`), {
    code: 'STIM_BAD_ARG',
    remedy: 'Pass --configuration Debug or --configuration Release.',
  });
}

export function windowsConfigurationLabel(configuration: WindowsBuildConfiguration): 'Debug' | 'Release' {
  return configuration === 'release' ? 'Release' : 'Debug';
}

export interface WindowsAppPlan {
  product: string;
  configuration: WindowsBuildConfiguration;
  buildCommand: string[];
  executable: string;
  arguments: string[];
  kind: 'custom' | 'dotnet' | 'cargo';
}

function splitCommandLine(command: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    throw Object.assign(new Error('windows.buildCommand has an unterminated quote.'), {
      code: 'STIM_BAD_ARG',
      remedy: 'Close the quote in windows.buildCommand in .stim.json.',
    });
  }
  if (current) parts.push(current);
  if (!parts.length) {
    throw Object.assign(new Error('windows.buildCommand must not be empty.'), {
      code: 'STIM_BAD_ARG',
      remedy: 'Set windows.buildCommand to a non-empty command string in .stim.json.',
    });
  }
  return parts;
}

function assertInsideRoot(root: string, candidate: string, label: string): string {
  const canonicalRoot = realpathSync(root);
  const resolved = isAbsolute(candidate) ? candidate : join(canonicalRoot, candidate);
  const diff = relative(canonicalRoot, resolved);
  if (!diff || diff === '..' || diff.startsWith(`..${sep}`) || isAbsolute(diff)) {
    throw Object.assign(new Error(`${label} must stay inside the project root.`), {
      code: 'STIM_BAD_ARG',
      remedy: `Set ${label} to a path inside the project root.`,
    });
  }
  return resolved;
}

function findDotnetProject(root: string): { csproj: string; tfm: string; assemblyName: string } | null {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.csproj')) candidates.push(join(root, entry.name));
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
      try {
        for (const child of readdirSync(join(root, entry.name), { withFileTypes: true })) {
          if (child.isFile() && child.name.endsWith('.csproj')) candidates.push(join(root, entry.name, child.name));
        }
      } catch {}
    }
  }
  for (const csproj of candidates.toSorted()) {
    let xml: string;
    try {
      xml = readFileSync(csproj, 'utf8');
    } catch {
      continue;
    }
    const isExe = /<OutputType>\s*(WinExe|Exe)\s*<\/OutputType>/i.test(xml);
    if (!isExe) continue;
    const tfmMatch = /<TargetFramework>\s*([^<\s]+)\s*<\/TargetFramework>/i.exec(xml);
    const tfm = tfmMatch?.[1] ?? 'net9.0-windows';
    const nameMatch = /<AssemblyName>\s*([^<\s]+)\s*<\/AssemblyName>/i.exec(xml);
    const assemblyName = nameMatch?.[1] ?? basename(csproj, '.csproj');
    return { csproj, tfm, assemblyName };
  }
  return null;
}

function findCargoBinary(root: string): { packageName: string } | null {
  const cargoToml = join(root, 'Cargo.toml');
  if (!existsSync(cargoToml)) return null;
  const text = readFileSync(cargoToml, 'utf8');
  const pkgMatch = /\[package\][\s\S]*?\bname\s*=\s*"([^"]+)"/.exec(text);
  if (!pkgMatch?.[1]) return null;
  if (!existsSync(join(root, 'src', 'main.rs')) && !/\[\[bin\]\]/.test(text)) return null;
  return { packageName: pkgMatch[1] };
}

function windowsSettings(settings: SettingsObject): Record<string, unknown> {
  const value = settings.windows;
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

export function detectWindowsProject(root: string, settings: SettingsObject): boolean {
  const win = windowsSettings(settings);
  if (typeof win.executable === 'string' || typeof win.buildCommand === 'string' || typeof win.product === 'string')
    return true;
  return findDotnetProject(root) !== null;
}

export function resolveWindowsAppPlan(
  root: string,
  settings: SettingsObject,
  configuration: WindowsBuildConfiguration,
): WindowsAppPlan {
  const win = windowsSettings(settings);
  const rawArgs = win.arguments;
  const args = Array.isArray(rawArgs) ? rawArgs.filter((each): each is string => typeof each === 'string') : [];
  const label = windowsConfigurationLabel(configuration);
  const productSetting = typeof win.product === 'string' ? win.product.trim() : '';

  if (typeof win.buildCommand === 'string' || typeof win.executable === 'string') {
    if (typeof win.executable !== 'string' || !win.executable.trim()) {
      throw Object.assign(
        new Error('Set windows.executable relative to the project root in .stim.json. See stim guide windows.'),
        {
          code: 'STIM_BAD_ARG',
          remedy: 'Set windows.executable relative to the project root in .stim.json.',
        },
      );
    }
    const executable = assertInsideRoot(root, win.executable, 'windows.executable');
    const buildCommand =
      typeof win.buildCommand === 'string'
        ? splitCommandLine(win.buildCommand)
        : findDotnetProject(root)
          ? ['dotnet', 'build', '-c', label]
          : ['cargo', 'build', ...(configuration === 'release' ? ['--release'] : [])];
    const product = productSetting || basename(executable, extname(executable));
    return { product, configuration, buildCommand, executable, arguments: args, kind: 'custom' };
  }

  const dotnet = findDotnetProject(root);
  if (dotnet) {
    const projectDir = dirname(dotnet.csproj);
    const product = productSetting || dotnet.assemblyName;
    const executable = join(projectDir, 'bin', label, dotnet.tfm, `${dotnet.assemblyName}.exe`);
    return {
      product,
      configuration,
      buildCommand: ['dotnet', 'build', dotnet.csproj, '-c', label],
      executable,
      arguments: args,
      kind: 'dotnet',
    };
  }

  const cargo = findCargoBinary(root);
  if (cargo) {
    const product = productSetting || cargo.packageName;
    const executable = join(root, 'target', configuration, `${cargo.packageName}.exe`);
    return {
      product,
      configuration,
      buildCommand: ['cargo', 'build', ...(configuration === 'release' ? ['--release'] : [])],
      executable,
      arguments: args,
      kind: 'cargo',
    };
  }

  throw Object.assign(
    new Error(
      'No Windows desktop app detected here. Add a .csproj with OutputType Exe/WinExe, or set windows.buildCommand and windows.executable in .stim.json.',
    ),
    {
      code: 'STIM_NO_PROJECT',
      remedy: 'Set windows.buildCommand and windows.executable in .stim.json. See stim guide windows.',
    },
  );
}

/**
 * Copies the built Windows executable and sibling runtime files (DLLs, runtimeconfig, deps) into `destDir` so
 * running the app does not lock the project's build output directory against subsequent rebuilds.
 */
export function stageWindowsApp(builtExecutable: string, destDir: string): string {
  if (!existsSync(builtExecutable) || !statSync(builtExecutable).isFile()) {
    throw new Error(`Expected built Windows executable at ${builtExecutable}, but it does not exist.`);
  }
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const sourceDir = dirname(builtExecutable);
  const exeName = basename(builtExecutable);
  const runtimeExts = new Set(['.exe', '.dll', '.json', '.pdb', '.pri', '.winmd', '.mui', '.xbf']);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const src = join(sourceDir, entry.name);
    const dst = join(destDir, entry.name);
    if (entry.isFile() && (entry.name === exeName || runtimeExts.has(extname(entry.name).toLowerCase()))) {
      cpSync(src, dst, { force: true });
    } else if (entry.isDirectory() && (entry.name === 'runtimes' || entry.name === 'Assets')) {
      cpSync(src, dst, { recursive: true, force: true });
    }
  }
  const staged = join(destDir, exeName);
  if (!existsSync(staged)) {
    throw new Error(`Staging failed to produce ${staged}.`);
  }
  return staged;
}
