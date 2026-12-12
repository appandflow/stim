import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { isJsonObject } from '@stim-cli/core/state';
import type { SettingsObject } from '../workspace/settings.ts';

export type LinuxBuildConfiguration = 'debug' | 'release';

export function resolveLinuxConfiguration(value: string | null | undefined): LinuxBuildConfiguration {
  if (value === undefined || value === null) return 'debug';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'debug' || normalized === 'release') return normalized;
  throw Object.assign(new Error(`Unsupported Linux configuration "${value}". Use Debug or Release.`), {
    code: 'STIM_BAD_ARG',
    remedy: 'Pass --configuration Debug or --configuration Release.',
  });
}

export function linuxConfigurationLabel(configuration: LinuxBuildConfiguration): 'Debug' | 'Release' {
  return configuration === 'release' ? 'Release' : 'Debug';
}

export interface LinuxAppPlan {
  product: string;
  configuration: LinuxBuildConfiguration;
  configureCommand?: string[];
  configureReadyFile?: string;
  buildCommand: string[];
  executable: string;
  arguments: string[];
  kind: 'custom' | 'cargo' | 'meson' | 'cmake';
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
    throw Object.assign(new Error('linux.buildCommand has an unterminated quote.'), {
      code: 'STIM_BAD_ARG',
      remedy: 'Close the quote in linux.buildCommand in .stim.json.',
    });
  }
  if (current) parts.push(current);
  if (!parts.length) {
    throw Object.assign(new Error('linux.buildCommand must not be empty.'), {
      code: 'STIM_BAD_ARG',
      remedy: 'Set linux.buildCommand to a non-empty command string in .stim.json.',
    });
  }
  return parts;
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

function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function copyContainedTree(canonicalRoot: string, srcDir: string, dstDir: string): void {
  const canonicalSrc = assertCanonicalInsideRoot(canonicalRoot, srcDir, 'Linux runtime directory');
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(canonicalSrc, { withFileTypes: true })) {
    const src = join(canonicalSrc, entry.name);
    const dst = join(dstDir, entry.name);
    const canonicalEntry = assertCanonicalInsideRoot(canonicalRoot, src, 'Linux runtime file');
    const st = statSync(canonicalEntry);
    if (st.isFile()) cpSync(canonicalEntry, dst, { force: true });
    else if (st.isDirectory()) copyContainedTree(canonicalRoot, canonicalEntry, dst);
  }
}

function stripHashComment(line: string): string {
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
    const line = stripHashComment(rawLine).trim();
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
      `Cargo.toml defines multiple binary targets (${cargo.binaries.join(', ')}). Set default-run in Cargo.toml, or set linux.product or linux.executable in .stim.json.`,
    ),
    {
      code: 'STIM_BAD_ARG',
      remedy: 'Set default-run in Cargo.toml, or set linux.executable and linux.buildCommand in .stim.json.',
    },
  );
}

interface BuildTarget {
  name: string;
  relDir: string;
}

function stripCommentsFromText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => stripHashComment(line))
    .join('\n');
}

function containedSubdir(canonicalRoot: string, relSubdir: string): string | null {
  if (!relSubdir || isAbsolute(relSubdir)) return null;
  const candidate = join(canonicalRoot, relSubdir);
  if (!existsSync(candidate)) return null;
  try {
    const canonical = realpathSync(candidate);
    const diff = relative(canonicalRoot, canonical);
    if (!diff || diff === '..' || diff.startsWith(`..${sep}`) || isAbsolute(diff)) return null;
    if (!statSync(canonical).isDirectory() || existsSync(join(canonical, '.git'))) return null;
    return canonical;
  } catch {
    return null;
  }
}

function parseMesonExecutables(text: string, projectName: string | null): string[] {
  const cleaned = stripCommentsFromText(text);
  const names = new Set<string>();
  const re = /\bexecutable\s*\(\s*(?:'([A-Za-z0-9._-]+)'|"([A-Za-z0-9._-]+)"|(meson\.project_name\s*\(\s*\)))/g;
  for (const match of cleaned.matchAll(re)) {
    const literal = match[1] ?? match[2];
    if (literal) names.add(literal);
    else if (match[3] && projectName) names.add(projectName);
  }
  return [...names].toSorted();
}

function findMesonBinaries(root: string): BuildTarget[] {
  const rootBuild = join(root, 'meson.build');
  if (!existsSync(rootBuild)) return [];
  let canonicalRoot: string;
  let rootText: string;
  try {
    canonicalRoot = realpathSync(root);
    rootText = readFileSync(rootBuild, 'utf8');
  } catch {
    return [];
  }
  const cleanedRoot = stripCommentsFromText(rootText);
  const projectMatch = /\bproject\s*\(\s*(?:'([A-Za-z0-9._-]+)'|"([A-Za-z0-9._-]+)")/.exec(cleanedRoot);
  const projectName = projectMatch?.[1] ?? projectMatch?.[2] ?? null;

  const targets: BuildTarget[] = [];
  const seen = new Set<string>();
  const add = (relDir: string, name: string) => {
    const key = `${relDir}\0${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ relDir, name });
  };

  for (const name of parseMesonExecutables(rootText, projectName)) add('', name);

  const subdirRe = /\bsubdir\s*\(\s*(?:'([^']+)'|"([^"]+)")\s*\)/g;
  for (const match of cleanedRoot.matchAll(subdirRe)) {
    const rel = (match[1] ?? match[2] ?? '').trim();
    const subDir = containedSubdir(canonicalRoot, rel);
    if (!subDir) continue;
    const subFile = join(subDir, 'meson.build');
    if (!existsSync(subFile)) continue;
    try {
      const subText = readFileSync(subFile, 'utf8');
      for (const name of parseMesonExecutables(subText, projectName)) add(rel, name);
    } catch {}
  }

  return targets.toSorted((a, b) => a.name.localeCompare(b.name) || a.relDir.localeCompare(b.relDir));
}

function parseCmakeExecutables(text: string, projectName: string | null): string[] {
  const cleaned = stripCommentsFromText(text);
  const names = new Set<string>();
  const re = /\badd_executable\s*\(([^)]+)\)/gi;
  for (const match of cleaned.matchAll(re)) {
    const body = match[1]?.trim();
    if (!body) continue;
    const tokens = body.split(/\s+/).filter(Boolean);
    const rawTarget = tokens[0]?.replace(/^["']|["']$/g, '');
    if (!rawTarget) continue;
    if (tokens.some((token) => token === 'IMPORTED' || token === 'ALIAS')) continue;
    const resolved = rawTarget === '${PROJECT_NAME}' || rawTarget === '${CMAKE_PROJECT_NAME}' ? projectName : rawTarget;
    if (resolved && /^[A-Za-z0-9._-]+$/.test(resolved)) names.add(resolved);
  }
  return [...names].toSorted();
}

function findCmakeBinaries(root: string): BuildTarget[] {
  const rootLists = join(root, 'CMakeLists.txt');
  if (!existsSync(rootLists)) return [];
  let canonicalRoot: string;
  let rootText: string;
  try {
    canonicalRoot = realpathSync(root);
    rootText = readFileSync(rootLists, 'utf8');
  } catch {
    return [];
  }
  const cleanedRoot = stripCommentsFromText(rootText);
  const projectMatch = /\bproject\s*\(\s*["']?([A-Za-z0-9._-]+)["']?/i.exec(cleanedRoot);
  const projectName = projectMatch?.[1] ?? null;

  const targets: BuildTarget[] = [];
  const seen = new Set<string>();
  const add = (relDir: string, name: string) => {
    const key = `${relDir}\0${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ relDir, name });
  };

  for (const name of parseCmakeExecutables(rootText, projectName)) add('', name);

  const subdirRe = /\badd_subdirectory\s*\(\s*["']?([^"'\s)]+)["']?/gi;
  for (const match of cleanedRoot.matchAll(subdirRe)) {
    const rel = match[1]?.trim() ?? '';
    const subDir = containedSubdir(canonicalRoot, rel);
    if (!subDir) continue;
    const subFile = join(subDir, 'CMakeLists.txt');
    if (!existsSync(subFile)) continue;
    try {
      const subText = readFileSync(subFile, 'utf8');
      for (const name of parseCmakeExecutables(subText, projectName)) add(rel, name);
    } catch {}
  }

  return targets.toSorted((a, b) => a.name.localeCompare(b.name) || a.relDir.localeCompare(b.relDir));
}

function selectBuildTarget(targets: BuildTarget[], tool: 'Meson' | 'CMake', productSetting: string): BuildTarget {
  const [sole] = targets;
  if (targets.length === 1 && sole !== undefined) return sole;
  if (productSetting) {
    const matches = targets.filter((target) => target.name === productSetting);
    if (matches.length === 1 && matches[0] !== undefined) return matches[0];
  }
  const listed = targets.map((target) => (target.relDir ? `${target.relDir}/${target.name}` : target.name)).join(', ');
  throw Object.assign(
    new Error(
      `Multiple Linux ${tool} executable targets detected (${listed}). Set linux.product, or set linux.buildCommand and linux.executable in .stim.json.`,
    ),
    {
      code: 'STIM_BAD_ARG',
      remedy: 'Set linux.product or linux.buildCommand and linux.executable in .stim.json.',
    },
  );
}

function hasExplicitLinuxSettingsFile(root: string): boolean {
  for (const name of ['.stim.json', '.stim.local.json']) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isJsonObject(parsed) || !isJsonObject(parsed.linux)) continue;
      const record = parsed.linux;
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

function linuxSettings(settings: SettingsObject): Record<string, unknown> {
  const value = settings.linux;
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

export function detectLinuxRoot(root: string): 'explicit' | 'candidate' | false {
  if (hasExplicitLinuxSettingsFile(root)) return 'explicit';
  if (findCargoBinary(root) !== null || findMesonBinaries(root).length > 0 || findCmakeBinaries(root).length > 0) {
    return 'candidate';
  }
  return false;
}

export function detectLinuxProject(root: string, settings: SettingsObject): boolean {
  const linux = linuxSettings(settings);
  if (
    typeof linux.executable === 'string' ||
    typeof linux.buildCommand === 'string' ||
    typeof linux.product === 'string'
  ) {
    return true;
  }
  return findCargoBinary(root) !== null || findMesonBinaries(root).length > 0 || findCmakeBinaries(root).length > 0;
}

export function resolveLinuxAppPlan(
  root: string,
  settings: SettingsObject,
  configuration: LinuxBuildConfiguration,
): LinuxAppPlan {
  const linux = linuxSettings(settings);
  const rawArgs = linux.arguments;
  const args = Array.isArray(rawArgs) ? rawArgs.filter((each): each is string => typeof each === 'string') : [];
  const label = linuxConfigurationLabel(configuration);
  const productSetting = typeof linux.product === 'string' ? linux.product.trim() : '';
  const canonicalRoot = realpathSync(root);

  if (typeof linux.buildCommand === 'string' || typeof linux.executable === 'string') {
    if (typeof linux.executable !== 'string' || !linux.executable.trim()) {
      throw Object.assign(
        new Error('Set linux.executable relative to the project root in .stim.json. See stim guide linux.'),
        {
          code: 'STIM_BAD_ARG',
          remedy: 'Set linux.executable relative to the project root in .stim.json.',
        },
      );
    }
    const executable = assertInsideRoot(root, linux.executable, 'linux.executable');
    const product = productSetting || basename(executable, extname(executable));
    if (typeof linux.buildCommand === 'string') {
      return {
        product,
        configuration,
        buildCommand: splitCommandLine(linux.buildCommand),
        executable,
        arguments: args,
        kind: 'custom',
      };
    }
    if (existsSync(join(canonicalRoot, 'Cargo.toml'))) {
      const localCargoTargetDir = join(canonicalRoot, 'target');
      const defaultCargoOutDir = join(localCargoTargetDir, configuration);
      const exeDir = dirname(executable);
      const cargoTargetArgs =
        sameDirectory(exeDir, defaultCargoOutDir) || relative(exeDir, defaultCargoOutDir) === ''
          ? ['--target-dir', localCargoTargetDir]
          : [];
      return {
        product,
        configuration,
        buildCommand: ['cargo', 'build', ...cargoTargetArgs, ...(configuration === 'release' ? ['--release'] : [])],
        executable,
        arguments: args,
        kind: 'custom',
      };
    }
    if (existsSync(join(canonicalRoot, 'meson.build'))) {
      const buildDir = join(canonicalRoot, 'build', configuration);
      return {
        product,
        configuration,
        configureCommand: ['meson', 'setup', buildDir, `--buildtype=${configuration}`],
        configureReadyFile: join(buildDir, 'build.ninja'),
        buildCommand: ['meson', 'compile', '-C', buildDir],
        executable,
        arguments: args,
        kind: 'custom',
      };
    }
    if (existsSync(join(canonicalRoot, 'CMakeLists.txt'))) {
      const buildDir = join(canonicalRoot, 'build', configuration);
      return {
        product,
        configuration,
        configureCommand: ['cmake', '-S', canonicalRoot, '-B', buildDir, `-DCMAKE_BUILD_TYPE=${label}`],
        configureReadyFile: join(buildDir, 'CMakeCache.txt'),
        buildCommand: ['cmake', '--build', buildDir],
        executable,
        arguments: args,
        kind: 'custom',
      };
    }
    throw Object.assign(
      new Error('Set linux.buildCommand in .stim.json when no Cargo, Meson, or CMake project is present.'),
      {
        code: 'STIM_BAD_ARG',
        remedy: 'Set linux.buildCommand and linux.executable in .stim.json. See stim guide linux.',
      },
    );
  }

  const cargo = findCargoBinary(root);
  if (cargo) {
    const binaryName = selectCargoBinary(cargo, productSetting);
    const product = productSetting || binaryName;
    const targetDir = join(canonicalRoot, 'target');
    const executable = assertInsideRoot(root, join(targetDir, configuration, binaryName), 'Linux executable');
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

  const mesonTargets = findMesonBinaries(root);
  if (mesonTargets.length > 0) {
    const target = selectBuildTarget(mesonTargets, 'Meson', productSetting);
    const buildDir = join(canonicalRoot, 'build', configuration);
    const executable = assertInsideRoot(root, join(buildDir, target.relDir, target.name), 'Linux executable');
    return {
      product: productSetting || target.name,
      configuration,
      configureCommand: ['meson', 'setup', buildDir, `--buildtype=${configuration}`],
      configureReadyFile: join(buildDir, 'build.ninja'),
      buildCommand: ['meson', 'compile', '-C', buildDir],
      executable,
      arguments: args,
      kind: 'meson',
    };
  }

  const cmakeTargets = findCmakeBinaries(root);
  if (cmakeTargets.length > 0) {
    const target = selectBuildTarget(cmakeTargets, 'CMake', productSetting);
    const buildDir = join(canonicalRoot, 'build', configuration);
    const executable = assertInsideRoot(root, join(buildDir, target.relDir, target.name), 'Linux executable');
    return {
      product: productSetting || target.name,
      configuration,
      configureCommand: ['cmake', '-S', canonicalRoot, '-B', buildDir, `-DCMAKE_BUILD_TYPE=${label}`],
      configureReadyFile: join(buildDir, 'CMakeCache.txt'),
      buildCommand: ['cmake', '--build', buildDir],
      executable,
      arguments: args,
      kind: 'cmake',
    };
  }

  throw Object.assign(
    new Error(
      'No Linux desktop app detected here. Add a Cargo binary crate, Meson or CMake executable target, or set linux.buildCommand and linux.executable in .stim.json.',
    ),
    {
      code: 'STIM_NO_PROJECT',
      remedy: 'Set linux.buildCommand and linux.executable in .stim.json. See stim guide linux.',
    },
  );
}

export function isLinuxSharedLibrary(name: string): boolean {
  return /\.so(\.\d+)*$/i.test(name);
}

/**
 * Copies the built Linux executable and sibling shared libraries / runtime resources into `destDir`
 * so the running app stays isolated from subsequent rebuilds in the project's build output directory.
 */
export function stageLinuxApp(root: string, builtExecutable: string, destDir: string): string {
  if (!existsSync(builtExecutable) || !statSync(builtExecutable).isFile()) {
    throw new Error(`Expected built Linux executable at ${builtExecutable}, but it does not exist.`);
  }
  const canonicalRoot = realpathSync(root);
  const canonicalExe = assertCanonicalInsideRoot(canonicalRoot, builtExecutable, 'Linux executable');
  const sourceDir = dirname(canonicalExe);
  const sourceDiff = relative(canonicalRoot, sourceDir);
  if (sourceDiff === '..' || sourceDiff.startsWith(`..${sep}`) || isAbsolute(sourceDiff)) {
    throw Object.assign(new Error('Linux build output directory resolves outside the project root.'), {
      code: 'STIM_BAD_ARG',
      remedy: 'Ensure the built executable resides inside the project root.',
    });
  }
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const exeName = basename(canonicalExe);
  const inSubdir = sourceDiff !== '';
  const runtimeExts = new Set(['.gresource', '.pak', '.dat', '.json']);
  const runtimeDirs = new Set(['assets', 'Assets', 'resources', 'Resources', 'share', 'locales']);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const src = join(sourceDir, entry.name);
    const dst = join(destDir, entry.name);
    if (
      entry.name === exeName ||
      isLinuxSharedLibrary(entry.name) ||
      (inSubdir && runtimeExts.has(extname(entry.name).toLowerCase()))
    ) {
      const canonicalFile = assertCanonicalInsideRoot(canonicalRoot, src, 'Linux runtime file');
      if (statSync(canonicalFile).isFile()) cpSync(canonicalFile, dst, { force: true });
    } else if (inSubdir && runtimeDirs.has(entry.name)) {
      const canonicalSubdir = assertCanonicalInsideRoot(canonicalRoot, src, 'Linux runtime directory');
      if (statSync(canonicalSubdir).isDirectory()) copyContainedTree(canonicalRoot, canonicalSubdir, dst);
    }
  }
  const staged = join(destDir, exeName);
  if (!existsSync(staged)) {
    throw new Error(`Staging failed to produce ${staged}.`);
  }
  return staged;
}
