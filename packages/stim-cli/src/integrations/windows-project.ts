import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep, win32 } from 'node:path';
import { isJsonObject } from '@stim-cli/core/state';
import type { SettingsObject } from '../workspace/settings.ts';
import { inPrivacyProtectedFolder } from '../workspace/git-summary.ts';
import { canonicalHome, isBroadFolder } from '../workspace/broad-folder.ts';
import { hasDesktopTarget } from './desktop-target.ts';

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
  customCommand?: string;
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
  let probe = resolved;
  while (probe !== canonicalRoot && !existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (probe !== canonicalRoot && existsSync(probe)) {
    assertCanonicalInsideRoot(canonicalRoot, probe, label);
  }
  return resolved;
}

function assertCanonicalInsideRoot(canonicalRoot: string, targetPath: string, label: string): string {
  const canonicalTarget = realpathSync(targetPath);
  const diff = relative(canonicalRoot, canonicalTarget);
  if (!diff || diff === '..' || diff.startsWith(`..${sep}`) || isAbsolute(diff)) {
    throw Object.assign(new Error(`${label} resolves outside the project root.`), {
      code: 'STIM_BAD_ARG',
      remedy: `Ensure ${label} and its runtime files stay inside the project root.`,
    });
  }
  return canonicalTarget;
}

function copyContainedTree(canonicalRoot: string, srcDir: string, dstDir: string): void {
  const canonicalSrc = assertCanonicalInsideRoot(canonicalRoot, srcDir, 'Windows runtime directory');
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(canonicalSrc, { withFileTypes: true })) {
    const src = join(canonicalSrc, entry.name);
    const dst = join(dstDir, entry.name);
    const canonicalEntry = assertCanonicalInsideRoot(canonicalRoot, src, 'Windows runtime file');
    const st = statSync(canonicalEntry);
    if (st.isFile()) cpSync(canonicalEntry, dst, { force: true });
    else if (st.isDirectory()) copyContainedTree(canonicalRoot, canonicalEntry, dst);
  }
}

function hasDotnetSolution(root: string): boolean {
  try {
    return readdirSync(root, { withFileTypes: true }).some(
      (entry) => entry.isFile() && (entry.name.endsWith('.sln') || entry.name.endsWith('.slnx')),
    );
  } catch {
    return false;
  }
}

function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

interface DotnetProject {
  csproj: string;
  tfm: string;
  assemblyName: string;
}

/**
 * Whether the search for .NET projects opens the child folder `name` of `root`: never in the home folder or a folder
 * above it, and never a folder macOS guards with a privacy prompt unless `root` is in one. A read of a guarded folder
 * waits until someone answers the prompt.
 */
function childFolders(root: string): (name: string) => boolean {
  let folder: string;
  try {
    folder = realpathSync(root);
  } catch {
    return () => false;
  }
  const home = canonicalHome();
  if (isBroadFolder(folder, home)) return () => false;
  if (process.platform !== 'darwin' || inPrivacyProtectedFolder(folder, home)) return () => true;
  return (name) => !inPrivacyProtectedFolder(join(folder, name), home);
}

function findDotnetProjects(root: string, includeChildren = true): DotnetProject[] {
  const opens = includeChildren ? childFolders(root) : () => false;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.csproj')) candidates.push(join(root, entry.name));
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && opens(entry.name)) {
      const childDir = join(root, entry.name);
      if (existsSync(join(childDir, '.git'))) continue;
      try {
        for (const child of readdirSync(childDir, { withFileTypes: true })) {
          if (child.isFile() && child.name.endsWith('.csproj')) candidates.push(join(childDir, child.name));
        }
      } catch {}
    }
  }
  const found: DotnetProject[] = [];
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
    found.push({ csproj, tfm, assemblyName });
  }
  return found;
}

function isInsideDirectory(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function selectDotnetProject(root: string, projects: DotnetProject[], executableHint?: string): DotnetProject {
  const [sole] = projects;
  if (projects.length === 1 && sole !== undefined) return sole;
  if (executableHint) {
    const dirMatches = projects.filter((project) => {
      const projectDir = dirname(project.csproj);
      if (sameDirectory(projectDir, root)) return false;
      return isInsideDirectory(projectDir, executableHint);
    });
    const exeStem = basename(executableHint, extname(executableHint)).toLowerCase();
    const nameMatches = projects.filter((project) => project.assemblyName.toLowerCase() === exeStem);
    const [soleDirMatch] = dirMatches;
    const [soleNameMatch] = nameMatches;
    if (dirMatches.length === 1 && soleDirMatch !== undefined) {
      if (nameMatches.length === 0 || (nameMatches.length === 1 && soleNameMatch === soleDirMatch)) {
        return soleDirMatch;
      }
    } else if (dirMatches.length === 0 && nameMatches.length === 1 && soleNameMatch !== undefined) {
      return soleNameMatch;
    }
  }
  const listed = projects.map((project) => relative(root, project.csproj)).join(', ');
  throw Object.assign(
    new Error(
      `Multiple Windows .NET executable projects detected (${listed}). Set windows.buildCommand and windows.executable in .stim.json.`,
    ),
    {
      code: 'STIM_BAD_ARG',
      remedy: 'Set windows.buildCommand and windows.executable in .stim.json.',
    },
  );
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === undefined) continue;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

interface CargoBinaryInfo {
  packageName: string;
  defaultRun: string | null;
  binaries: string[];
  hasExplicitBins: boolean;
}

function findCargoBinary(root: string): CargoBinaryInfo | null {
  const cargoToml = join(root, 'Cargo.toml');
  if (!existsSync(cargoToml)) return null;
  let text: string;
  try {
    text = readFileSync(cargoToml, 'utf8');
  } catch {
    return null;
  }
  let section: 'none' | 'package' | 'bin' | 'other' = 'none';
  let packageName: string | null = null;
  let defaultRun: string | null = null;
  let autobins = true;
  const binTables: { name?: string; path?: string }[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const arrayHeader = /^\[\[\s*([^\]]+)\s*\]\]$/.exec(line);
    if (arrayHeader) {
      if (arrayHeader[1]?.trim() === 'bin') {
        section = 'bin';
        binTables.push({});
      } else {
        section = 'other';
      }
      continue;
    }
    const tableHeader = /^\[\s*([^\]]+)\s*\]$/.exec(line);
    if (tableHeader) {
      section = tableHeader[1]?.trim() === 'package' ? 'package' : 'other';
      continue;
    }
    const strMatch = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"$/.exec(line);
    if (section === 'package') {
      if (strMatch?.[1] === 'name' && strMatch[2]) packageName = strMatch[2];
      if (strMatch?.[1] === 'default-run' && strMatch[2]) defaultRun = strMatch[2];
      if (/^autobins\s*=\s*false\b/.test(line)) autobins = false;
    } else if (section === 'bin') {
      const current = binTables.at(-1);
      if (current && strMatch?.[1] === 'name' && strMatch[2]) current.name = strMatch[2];
      if (current && strMatch?.[1] === 'path' && strMatch[2]) current.path = strMatch[2];
    }
  }
  if (!packageName) return null;
  const binaries = new Set<string>();
  let claimsMainRs = false;
  for (const bin of binTables) {
    if (bin.name) binaries.add(bin.name);
    if (bin.path && bin.path.replace(/^\.\//, '').replace(/\\/g, '/') === 'src/main.rs') {
      claimsMainRs = true;
    }
  }
  if (autobins) {
    if (existsSync(join(root, 'src', 'main.rs')) && !claimsMainRs) binaries.add(packageName);
    const srcBinDir = join(root, 'src', 'bin');
    if (existsSync(srcBinDir)) {
      try {
        for (const entry of readdirSync(srcBinDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith('.rs')) binaries.add(basename(entry.name, '.rs'));
          else if (entry.isDirectory() && existsSync(join(srcBinDir, entry.name, 'main.rs'))) binaries.add(entry.name);
        }
      } catch {}
    }
  }
  const list = [...binaries].toSorted();
  if (!list.length) return null;
  return { packageName, defaultRun, binaries: list, hasExplicitBins: binTables.length > 0 };
}

function selectCargoBinary(cargo: CargoBinaryInfo, productSetting: string): string {
  if (cargo.defaultRun) return cargo.defaultRun;
  const [sole] = cargo.binaries;
  if (cargo.binaries.length === 1 && sole !== undefined) return sole;
  if (productSetting && cargo.binaries.includes(productSetting)) return productSetting;
  throw Object.assign(
    new Error(
      `Cargo.toml defines multiple binary targets (${cargo.binaries.join(', ')}). Set default-run in Cargo.toml, or set windows.product or windows.executable in .stim.json.`,
    ),
    {
      code: 'STIM_BAD_ARG',
      remedy: 'Set default-run in Cargo.toml, or set windows.executable and windows.buildCommand in .stim.json.',
    },
  );
}

function hasExplicitWindowsSettingsFile(root: string): boolean {
  for (const name of ['.stim.json', '.stim.local.json']) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isJsonObject(parsed) || !isJsonObject(parsed.windows)) continue;
      const record = parsed.windows;
      if (
        (typeof record.executable === 'string' && record.executable.trim().length > 0) ||
        (typeof record.buildCommand === 'string' && record.buildCommand.trim().length > 0) ||
        (typeof record.product === 'string' && record.product.trim().length > 0)
      ) {
        return true;
      }
    } catch {}
  }
  return false;
}

function windowsSettings(settings: SettingsObject): Record<string, unknown> {
  const value = settings.windows;
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

export function detectWindowsRoot(root: string, lexicalStart?: string): 'explicit' | 'candidate' | false {
  if (hasExplicitWindowsSettingsFile(root)) return 'explicit';
  const includeChildren = lexicalStart === undefined || sameDirectory(root, lexicalStart) || hasDotnetSolution(root);
  if (findDotnetProjects(root, includeChildren).length > 0 || findCargoBinary(root) !== null) return 'candidate';
  return false;
}

export function detectWindowsProject(root: string, settings: SettingsObject): boolean {
  return (
    hasDesktopTarget(settings.windows) ||
    findDotnetProjects(root).length > 0 ||
    (!hasDesktopTarget(settings.linux) && findCargoBinary(root) !== null)
  );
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
    const executable = assertInsideRoot(root, win.executable.replaceAll('\\', '/'), 'windows.executable');
    const dotnetProjects = findDotnetProjects(root);
    const localCargoTargetDir = join(realpathSync(root), 'target');
    const defaultCargoOutDir = join(localCargoTargetDir, configuration);
    const exeDir = dirname(executable);
    const cargoTargetArgs =
      sameDirectory(exeDir, defaultCargoOutDir) || win32.relative(exeDir, defaultCargoOutDir) === ''
        ? ['--target-dir', localCargoTargetDir]
        : [];
    const buildCommand =
      typeof win.buildCommand === 'string'
        ? splitCommandLine(win.buildCommand)
        : dotnetProjects.length > 0
          ? ['dotnet', 'build', selectDotnetProject(root, dotnetProjects, executable).csproj, '-c', label]
          : ['cargo', 'build', ...cargoTargetArgs, ...(configuration === 'release' ? ['--release'] : [])];
    const product = productSetting || basename(executable, extname(executable));
    return {
      product,
      configuration,
      buildCommand,
      executable,
      arguments: args,
      kind: 'custom',
      ...(typeof win.buildCommand === 'string' ? { customCommand: win.buildCommand } : {}),
    };
  }

  const dotnetProjects = findDotnetProjects(root);
  if (dotnetProjects.length > 0) {
    const dotnet = selectDotnetProject(root, dotnetProjects);
    const projectDir = dirname(dotnet.csproj);
    const product = productSetting || dotnet.assemblyName;
    const executable = assertInsideRoot(
      root,
      join(projectDir, 'bin', label, dotnet.tfm, `${dotnet.assemblyName}.exe`),
      'Windows executable',
    );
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
    const binaryName = selectCargoBinary(cargo, productSetting);
    const product = productSetting || binaryName;
    const targetDir = join(realpathSync(root), 'target');
    const executable = assertInsideRoot(
      root,
      join(targetDir, configuration, `${binaryName}.exe`),
      'Windows executable',
    );
    const binArgs = cargo.hasExplicitBins || cargo.binaries.length > 1 ? ['--bin', binaryName] : [];
    return {
      product,
      configuration,
      buildCommand: [
        'cargo',
        'build',
        '--target-dir',
        targetDir,
        ...(configuration === 'release' ? ['--release'] : []),
        ...binArgs,
      ],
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
export function stageWindowsApp(root: string, builtExecutable: string, destDir: string): string {
  if (!existsSync(builtExecutable) || !statSync(builtExecutable).isFile()) {
    throw new Error(`Expected built Windows executable at ${builtExecutable}, but it does not exist.`);
  }
  const canonicalRoot = realpathSync(root);
  const canonicalExe = assertCanonicalInsideRoot(canonicalRoot, builtExecutable, 'Windows executable');
  const sourceDir = dirname(canonicalExe);
  const sourceDiff = relative(canonicalRoot, sourceDir);
  if (sourceDiff === '..' || sourceDiff.startsWith(`..${sep}`) || isAbsolute(sourceDiff)) {
    throw Object.assign(new Error('Windows build output directory resolves outside the project root.'), {
      code: 'STIM_BAD_ARG',
      remedy: 'Ensure the built executable resides inside the project root.',
    });
  }
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const exeName = basename(canonicalExe);
  const runtimeExts = new Set(['.exe', '.dll', '.json', '.pdb', '.pri', '.winmd', '.mui', '.xbf']);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const src = join(sourceDir, entry.name);
    const dst = join(destDir, entry.name);
    if (entry.name === exeName || runtimeExts.has(extname(entry.name).toLowerCase())) {
      const canonicalFile = assertCanonicalInsideRoot(canonicalRoot, src, 'Windows runtime file');
      if (statSync(canonicalFile).isFile()) cpSync(canonicalFile, dst, { force: true });
    } else if (entry.name === 'runtimes' || entry.name === 'Assets') {
      const canonicalSubdir = assertCanonicalInsideRoot(canonicalRoot, src, 'Windows runtime directory');
      if (statSync(canonicalSubdir).isDirectory()) copyContainedTree(canonicalRoot, canonicalSubdir, dst);
    }
  }
  const staged = join(destDir, exeName);
  if (!existsSync(staged)) {
    throw new Error(`Staging failed to produce ${staged}.`);
  }
  return staged;
}
