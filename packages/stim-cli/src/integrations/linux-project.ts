import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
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

export interface CargoTargetSpec {
  packageName: string;
  binaryName: string;
}

export interface LinuxAppPlan {
  product: string;
  configuration: LinuxBuildConfiguration;
  customCommand?: string;
  configureCommand?: string[];
  buildCommand: string[];
  executable: string;
  arguments: string[];
  kind: 'custom' | 'cargo' | 'meson' | 'cmake';
  cargoTarget?: CargoTargetSpec;
  buildTarget?: string;
  containmentDir?: string;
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
  const resolved = isAbsolute(candidate) ? resolve(candidate) : resolve(canonicalRoot, candidate);
  if (!isInsideDirectory(canonicalRoot, resolved)) {
    throw Object.assign(new Error(`${label} must stay inside the project root.`), {
      code: 'STIM_BAD_ARG',
      remedy: `Set ${label} to a path inside the project root.`,
    });
  }
  const canonicalTarget = canonicalizeExistingPrefix(resolved);
  if (!isInsideDirectory(canonicalRoot, canonicalTarget)) {
    throw Object.assign(new Error(`${label} resolves outside the project root.`), {
      code: 'STIM_BAD_ARG',
      remedy: `Ensure ${label} and its runtime files stay inside the project root.`,
    });
  }
  return resolved;
}

function isInsideDirectory(parent: string, candidate: string): boolean {
  const diff = relative(parent, candidate);
  return diff !== '' && diff !== '..' && !diff.startsWith(`..${sep}`) && !isAbsolute(diff);
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function canonicalizeExistingPrefix(targetPath: string): string {
  let current = resolve(targetPath);
  for (let hops = 0; hops < 40; hops += 1) {
    let probe = current;
    const suffix: string[] = [];
    let redirected = false;
    while (!existsSync(probe)) {
      try {
        if (lstatSync(probe).isSymbolicLink()) {
          current = resolve(dirname(probe), readlinkSync(probe), ...suffix);
          redirected = true;
          break;
        }
      } catch {}
      const parent = dirname(probe);
      if (parent === probe) return current;
      suffix.unshift(basename(probe));
      probe = parent;
    }
    if (redirected) continue;
    try {
      return join(realpathSync(probe), ...suffix);
    } catch {
      return current;
    }
  }
  throw Object.assign(new Error(`Too many symbolic links while resolving ${targetPath}.`), {
    code: 'STIM_BAD_ARG',
    remedy: 'Remove circular symbolic links in the project build path.',
  });
}

export function crossesGitBoundary(ancestor: string, start: string): boolean {
  const check = (top: string, from: string): boolean => {
    if (top === from || !isInsideDirectory(top, from)) return false;
    let cur = from;
    while (cur !== top) {
      if (existsSync(join(cur, '.git'))) return true;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return false;
  };
  return check(canonicalDir(ancestor), canonicalDir(start)) || check(resolve(ancestor), resolve(start));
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

function parseTomlStringAssignment(line: string): [string, string] | null {
  const match = /^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')$/.exec(line);
  if (!match?.[1]) return null;
  return [match[1], match[2] ?? match[3] ?? ''];
}

interface CargoBinaryInfo {
  packageName: string;
  defaultRun: string | null;
  binaries: string[];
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
    const parsed = parseTomlStringAssignment(line);
    if (section === 'package') {
      if (parsed?.[0] === 'name' && parsed[1]) packageName = parsed[1];
      if (parsed?.[0] === 'default-run' && parsed[1]) defaultRun = parsed[1];
      if (/^autobins\s*=\s*false\b/.test(line)) autobins = false;
    } else if (section === 'bin') {
      const current = binTables.at(-1);
      if (current && parsed?.[0] === 'name' && parsed[1]) current.name = parsed[1];
      if (current && parsed?.[0] === 'path' && parsed[1]) current.path = parsed[1];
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
  return { packageName, defaultRun, binaries: list };
}

function selectCargoBinary(cargo: CargoBinaryInfo, productSetting: string): string {
  if (productSetting && cargo.binaries.includes(productSetting)) return productSetting;
  if (cargo.defaultRun) return cargo.defaultRun;
  const [sole] = cargo.binaries;
  if (cargo.binaries.length === 1 && sole !== undefined) return sole;
  throw Object.assign(
    new Error(
      `Cargo.toml defines multiple binary targets (${cargo.binaries.join(', ')}). Set default-run in Cargo.toml, set linux.product, or set linux.buildCommand and linux.executable in .stim.json.`,
    ),
    {
      code: 'STIM_BAD_ARG',
      remedy:
        'Set default-run in Cargo.toml, set linux.product, or set linux.buildCommand and linux.executable in .stim.json.',
    },
  );
}

interface CargoBuildConfig {
  target: string | null;
  unsupportedTargetReason: string | null;
}

function isValidCargoTargetTriple(value: string): boolean {
  return (
    value.length > 0 && value !== '.' && value !== '..' && !value.endsWith('.json') && /^[A-Za-z0-9_.-]+$/.test(value)
  );
}

function findClosingBracketOutsideQuotes(text: string): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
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
    if (ch === ']') return i;
  }
  return -1;
}

function parseTomlStringArrayStrict(body: string): string[] | null {
  const items: string[] = [];
  let i = 0;
  const len = body.length;
  const skipWs = () => {
    while (i < len && /\s/.test(body[i] ?? '')) i += 1;
  };
  skipWs();
  while (i < len) {
    const ch = body[i];
    if (ch !== '"' && ch !== "'") return null;
    if (body.startsWith(ch.repeat(3), i)) return null;
    const quote = ch;
    i += 1;
    let value = '';
    let closed = false;
    while (i < len) {
      const c = body[i];
      if (c === undefined) break;
      if (quote === '"' && c === '\\') {
        i += 1;
        const next = body[i];
        if (next === undefined) return null;
        if (next === '"' || next === '\\') value += next;
        else return null;
        i += 1;
        continue;
      }
      if (c === quote) {
        i += 1;
        closed = true;
        break;
      }
      value += c;
      i += 1;
    }
    if (!closed) return null;
    items.push(value);
    skipWs();
    if (i < len) {
      if (body[i] !== ',') return null;
      i += 1;
      skipWs();
    }
  }
  return items;
}

function resolveCargoTargetArray(buffer: string): { target: string | null; unsupportedTargetReason: string | null } {
  const closeIdx = findClosingBracketOutsideQuotes(buffer);
  if (closeIdx < 0 || buffer.slice(closeIdx + 1).trim() !== '') {
    return {
      target: null,
      unsupportedTargetReason: 'Cargo config [build].target uses an unsupported or unparseable value.',
    };
  }
  const items = parseTomlStringArrayStrict(buffer.slice(0, closeIdx));
  if (items === null) {
    return {
      target: null,
      unsupportedTargetReason: 'Cargo config [build].target uses a non-string or unparseable array value.',
    };
  }
  if (items.length === 0) {
    return {
      target: null,
      unsupportedTargetReason: 'Cargo config [build].target is an empty array.',
    };
  }
  if (items.length > 1) {
    return {
      target: null,
      unsupportedTargetReason: `Cargo config [build].target configures multiple targets (${items.join(', ')}).`,
    };
  }
  const sole = items[0]?.trim() ?? '';
  if (!isValidCargoTargetTriple(sole)) {
    return {
      target: null,
      unsupportedTargetReason: `Cargo config [build].target (${sole || 'empty'}) is not a supported target triple.`,
    };
  }
  return { target: sole, unsupportedTargetReason: null };
}

function assertSupportedCargoTarget(cargoConfig: CargoBuildConfig): void {
  if (!cargoConfig.unsupportedTargetReason) return;
  throw Object.assign(
    new Error(`${cargoConfig.unsupportedTargetReason} Set linux.buildCommand and linux.executable in .stim.json.`),
    {
      code: 'STIM_BAD_ARG',
      remedy: 'Set explicit linux.buildCommand and linux.executable in .stim.json.',
    },
  );
}

function findEqualsOutsideQuotes(text: string): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) continue;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '=') {
      return i;
    }
  }
  return -1;
}

function parseTomlQuotedSegment(text: string, start: number): { value: string; next: number } | null {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return null;
  if (text.startsWith(quote.repeat(3), start)) return null;
  let i = start + 1;
  let value = '';
  while (i < text.length) {
    const ch = text[i];
    if (ch === undefined) break;
    if (quote === '"' && ch === '\\') {
      i += 1;
      const esc = text[i];
      if (esc === undefined || (esc !== '"' && esc !== '\\')) return null;
      value += esc;
      i += 1;
      continue;
    }
    if (ch === quote) return { value, next: i + 1 };
    value += ch;
    i += 1;
  }
  return null;
}

function parseTomlKeySegments(raw: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const skipWs = () => {
    while (i < raw.length && /\s/.test(raw[i] ?? '')) i += 1;
  };
  skipWs();
  if (i >= raw.length) return null;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const parsed = parseTomlQuotedSegment(raw, i);
      if (!parsed) return null;
      segments.push(parsed.value);
      i = parsed.next;
    } else {
      const start = i;
      while (i < raw.length && /[A-Za-z0-9_-]/.test(raw[i] ?? '')) i += 1;
      if (i === start) return null;
      segments.push(raw.slice(start, i));
    }
    skipWs();
    if (i < raw.length) {
      if (raw[i] !== '.') return null;
      i += 1;
      skipWs();
      if (i >= raw.length) return null;
    }
  }
  return segments;
}

function parseTomlStringValue(rhs: string): string | null {
  const trimmed = rhs.trim();
  const parsed = parseTomlQuotedSegment(trimmed, 0);
  if (!parsed || trimmed.slice(parsed.next).trim() !== '') return null;
  return parsed.value;
}

function parseCargoTargetValue(rhs: string): {
  target: string | null;
  unsupportedTargetReason: string | null;
  collecting: string | null;
} {
  if (rhs.startsWith('[')) {
    const body = rhs.slice(1);
    if (findClosingBracketOutsideQuotes(body) >= 0) {
      return { ...resolveCargoTargetArray(body), collecting: null };
    }
    return { target: null, unsupportedTargetReason: null, collecting: body };
  }
  const value = parseTomlStringValue(rhs)?.trim();
  if (!value) {
    return {
      target: null,
      unsupportedTargetReason: 'Cargo config [build].target uses an unsupported or unparseable value.',
      collecting: null,
    };
  }
  if (!isValidCargoTargetTriple(value)) {
    return {
      target: null,
      unsupportedTargetReason: `Cargo config [build].target (${value}) is not a supported target triple.`,
      collecting: null,
    };
  }
  return { target: value, unsupportedTargetReason: null, collecting: null };
}

function parseCargoConfigFile(filePath: string): CargoBuildConfig {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return { target: null, unsupportedTargetReason: null };
  }
  let sectionSegments: string[] = [];
  let target: string | null = null;
  let unsupportedTargetReason: string | null = null;
  let collectingTargetArray: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripHashComment(rawLine).trim();
    if (!line) continue;
    if (collectingTargetArray !== null) {
      collectingTargetArray += `\n${line}`;
      if (findClosingBracketOutsideQuotes(collectingTargetArray) >= 0) {
        const resolved = resolveCargoTargetArray(collectingTargetArray);
        target = resolved.target;
        unsupportedTargetReason = resolved.unsupportedTargetReason;
        collectingTargetArray = null;
      }
      continue;
    }
    const header = /^\[\[?\s*(.+?)\s*\]\]?$/.exec(line);
    if (header?.[1] !== undefined && line.startsWith('[') && line.endsWith(']')) {
      sectionSegments = parseTomlKeySegments(header[1]) ?? [];
      continue;
    }
    const eqIdx = findEqualsOutsideQuotes(line);
    if (eqIdx < 0) continue;
    const keySegments = parseTomlKeySegments(line.slice(0, eqIdx));
    if (!keySegments) continue;
    const fullPath = [...sectionSegments, ...keySegments];
    const rhs = line.slice(eqIdx + 1).trim();
    if (fullPath.length === 1 && fullPath[0] === 'build' && rhs.startsWith('{')) {
      if (/(?:^|[{,\s])(?:target|"target"|'target')\s*=/.test(rhs)) {
        target = null;
        unsupportedTargetReason = 'Cargo config inline [build] table target setting is unsupported.';
      }
      continue;
    }
    if (fullPath.length === 2 && fullPath[0] === 'build' && fullPath[1] === 'target') {
      const parsed = parseCargoTargetValue(rhs);
      target = parsed.target;
      unsupportedTargetReason = parsed.unsupportedTargetReason;
      collectingTargetArray = parsed.collecting;
    }
  }
  if (collectingTargetArray !== null) {
    target = null;
    unsupportedTargetReason = 'Cargo config [build].target uses an unsupported or unparseable value.';
  }
  return { target, unsupportedTargetReason };
}

function readCargoConfigInDir(configDir: string): CargoBuildConfig | null {
  // Cargo prioritizes extensionless `config` over `config.toml` when both exist in the same directory.
  for (const name of ['config', 'config.toml']) {
    const file = join(configDir, name);
    try {
      if (!existsSync(file) || !statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    return parseCargoConfigFile(file);
  }
  return null;
}

function readCargoBuildConfig(canonicalRoot: string, env: NodeJS.ProcessEnv): CargoBuildConfig {
  const envTarget = env.CARGO_BUILD_TARGET?.trim();
  let target: string | null = null;
  let unsupportedTargetReason: string | null = null;
  let hasTargetSetting = false;
  if (envTarget) {
    hasTargetSetting = true;
    if (isValidCargoTargetTriple(envTarget)) target = envTarget;
    else unsupportedTargetReason = `CARGO_BUILD_TARGET (${envTarget}) is not a supported target triple.`;
  }

  let dir = canonicalRoot;
  while (!hasTargetSetting) {
    const cfg = readCargoConfigInDir(join(dir, '.cargo'));
    if (cfg && (cfg.target !== null || cfg.unsupportedTargetReason !== null)) {
      target = cfg.target;
      unsupportedTargetReason = cfg.unsupportedTargetReason;
      hasTargetSetting = true;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const envCargoHome = env.CARGO_HOME?.trim();
  const cargoHomeRaw = envCargoHome || (env.HOME?.trim() ? join(env.HOME.trim(), '.cargo') : '');
  if (!hasTargetSetting && cargoHomeRaw) {
    const cargoHome = canonicalizeExistingPrefix(cargoHomeRaw);
    const cfg = readCargoConfigInDir(cargoHome);
    if (cfg && (cfg.target !== null || cfg.unsupportedTargetReason !== null)) {
      target = cfg.target;
      unsupportedTargetReason = cfg.unsupportedTargetReason;
    }
  }
  return { target, unsupportedTargetReason };
}

/** Parses one JSON message line emitted by `cargo build --message-format=json-render-diagnostics`. */
export function parseCargoJsonMessage(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isJsonObject(parsed) || typeof parsed.reason !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Verifies that Cargo's `compiler-artifact` JSON stream reported exactly one built executable
 * for the planned package binary and that its canonical path matches `plannedExecutable`.
 */
export function verifyCargoBuiltExecutable(
  root: string,
  cargoTarget: CargoTargetSpec,
  plannedExecutable: string,
  messages: readonly Record<string, unknown>[],
): string {
  const canonicalRoot = realpathSync(root);
  const canonicalManifest = realpathSync(join(canonicalRoot, 'Cargo.toml'));
  const emittedRaw: string[] = [];
  const emittedCanonical = new Set<string>();
  for (const msg of messages) {
    if (msg.reason !== 'compiler-artifact') continue;
    if (!isJsonObject(msg.target)) continue;
    const kinds = msg.target.kind;
    if (!Array.isArray(kinds) || !kinds.includes('bin')) continue;
    if (msg.target.name !== cargoTarget.binaryName) continue;
    if (typeof msg.manifest_path !== 'string') continue;
    if (canonicalizeExistingPrefix(msg.manifest_path) !== canonicalManifest) continue;
    if (typeof msg.executable !== 'string' || !msg.executable.trim()) continue;
    emittedRaw.push(msg.executable);
    emittedCanonical.add(
      existsSync(msg.executable) ? realpathSync(msg.executable) : canonicalizeExistingPrefix(msg.executable),
    );
  }
  if (emittedCanonical.size === 0) {
    throw Object.assign(
      new Error(
        `Cargo build did not emit an executable artifact for "${cargoTarget.packageName}" binary "${cargoTarget.binaryName}".`,
      ),
      {
        code: 'STIM_BAD_ARG',
        remedy:
          'Check Cargo.toml binary targets or set explicit linux.buildCommand and linux.executable in .stim.json.',
      },
    );
  }
  if (emittedCanonical.size > 1) {
    throw Object.assign(
      new Error(
        `Cargo build emitted multiple executable artifacts for "${cargoTarget.binaryName}" (${emittedRaw.join(', ')}).`,
      ),
      {
        code: 'STIM_BAD_ARG',
        remedy: 'Set explicit linux.buildCommand and linux.executable in .stim.json.',
      },
    );
  }
  const [actualCanonical] = emittedCanonical;
  const plannedCanonical = existsSync(plannedExecutable)
    ? realpathSync(plannedExecutable)
    : canonicalizeExistingPrefix(plannedExecutable);
  if (!actualCanonical || actualCanonical !== plannedCanonical) {
    throw Object.assign(
      new Error(
        `Cargo built "${emittedRaw[0] ?? 'unknown'}" instead of the planned executable "${plannedExecutable}".`,
      ),
      {
        code: 'STIM_BAD_ARG',
        remedy:
          'Check Cargo target configuration or set explicit linux.buildCommand and linux.executable in .stim.json.',
      },
    );
  }
  return actualCanonical;
}

interface BuildTarget {
  name: string;
  relDir: string;
  unsupportedBinaryDir?: string;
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
    if (!isInsideDirectory(canonicalRoot, canonical)) return null;
    if (!statSync(canonical).isDirectory()) return null;
    if (crossesGitBoundary(canonicalRoot, canonical) || crossesGitBoundary(canonicalRoot, candidate)) return null;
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

function tokenizeCmakeArgs(body: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuote = false;
  let escaped = false;
  for (const ch of body) {
    if (inQuote) {
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuote = false;
        tokens.push(current);
        current = '';
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (current) {
        tokens.push(current);
        current = '';
      }
      inQuote = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function normalizeCmakeBinaryDir(raw: string): { ok: true; relDir: string } | { ok: false; raw: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('$') || trimmed.startsWith('/') || trimmed.startsWith('\\') || isAbsolute(trimmed)) {
    return { ok: false, raw: trimmed };
  }
  const normalized = posix.normalize(trimmed.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (normalized === '.' || normalized === '') return { ok: true, relDir: '' };
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return { ok: false, raw: trimmed };
  }
  return { ok: true, relDir: normalized };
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
  const add = (relDir: string, name: string, unsupportedBinaryDir?: string) => {
    const key = `${relDir}\0${name}\0${unsupportedBinaryDir ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(unsupportedBinaryDir !== undefined ? { relDir, name, unsupportedBinaryDir } : { relDir, name });
  };

  for (const name of parseCmakeExecutables(rootText, projectName)) add('', name);

  const subdirRe = /\badd_subdirectory\s*\(([^)]+)\)/gi;
  for (const match of cleanedRoot.matchAll(subdirRe)) {
    const tokens = tokenizeCmakeArgs(match[1] ?? '');
    const sourceArg = tokens[0]?.trim() ?? '';
    if (!sourceArg) continue;
    const subDir = containedSubdir(canonicalRoot, sourceArg);
    if (!subDir) continue;
    const subFile = join(subDir, 'CMakeLists.txt');
    if (!existsSync(subFile)) continue;
    const second = tokens[1]?.trim();
    const explicitBinaryDir = second && second !== 'EXCLUDE_FROM_ALL' && second !== 'SYSTEM' ? second : undefined;
    const binDir = normalizeCmakeBinaryDir(explicitBinaryDir ?? sourceArg);
    try {
      const subText = readFileSync(subFile, 'utf8');
      for (const name of parseCmakeExecutables(subText, projectName)) {
        if (binDir.ok) add(binDir.relDir, name);
        else add('', name, binDir.raw);
      }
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

export function detectLinuxRoot(root: string, lexicalStart?: string): 'explicit' | 'candidate' | false {
  if (lexicalStart !== undefined && crossesGitBoundary(root, lexicalStart)) return false;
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

function mesonTargetRef(target: { name: string; relDir: string }): string {
  const dir = target.relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return dir ? `${dir}/${target.name}` : target.name;
}

function assertInsideBuildDir(
  canonicalRoot: string,
  buildDir: string,
  executable: string,
  toolName: 'Cargo' | 'Meson' | 'CMake',
  configuration: LinuxBuildConfiguration,
): string {
  const expectedBuildDir = resolve(buildDir);
  const canonicalBuildDir = canonicalizeExistingPrefix(expectedBuildDir);
  const canonicalExe = canonicalizeExistingPrefix(executable);
  if (
    canonicalBuildDir !== expectedBuildDir ||
    !isInsideDirectory(canonicalRoot, canonicalBuildDir) ||
    !isInsideDirectory(canonicalBuildDir, canonicalExe)
  ) {
    const label = linuxConfigurationLabel(configuration);
    const relBuildDir = relative(canonicalRoot, expectedBuildDir);
    throw Object.assign(
      new Error(`${toolName} ${label} executable resolves outside its configuration build directory (${relBuildDir}).`),
      {
        code: 'STIM_BAD_ARG',
        remedy: `Remove symlinks redirecting ${relBuildDir}, or set explicit linux.buildCommand and linux.executable in .stim.json.`,
      },
    );
  }
  return executable;
}

function mesonConfigureCommand(buildDir: string, configuration: LinuxBuildConfiguration): string[] {
  const initialized =
    existsSync(join(buildDir, 'meson-private', 'coredata.dat')) || existsSync(join(buildDir, 'build.ninja'));
  return initialized
    ? ['meson', 'setup', '--reconfigure', buildDir, `--buildtype=${configuration}`]
    : ['meson', 'setup', buildDir, `--buildtype=${configuration}`];
}

export function resolveLinuxAppPlan(
  root: string,
  settings: SettingsObject,
  configuration: LinuxBuildConfiguration,
  env: NodeJS.ProcessEnv = {},
): LinuxAppPlan {
  const linux = linuxSettings(settings);
  const rawArgs = linux.arguments;
  const args = Array.isArray(rawArgs) ? rawArgs.filter((each): each is string => typeof each === 'string') : [];
  const label = linuxConfigurationLabel(configuration);
  const productSetting = typeof linux.product === 'string' ? linux.product.trim() : '';
  const canonicalRoot = realpathSync(root);

  if (typeof linux.buildCommand === 'string' || typeof linux.executable === 'string') {
    if (typeof linux.buildCommand !== 'string') {
      throw Object.assign(
        new Error(
          'linux.executable requires linux.buildCommand in .stim.json. Set both linux.buildCommand and linux.executable for custom layouts, or omit linux.executable to use automatic discovery (optionally with linux.product).',
        ),
        {
          code: 'STIM_BAD_ARG',
          remedy:
            'Set both linux.buildCommand and linux.executable in .stim.json, or omit linux.executable to use automatic discovery.',
        },
      );
    }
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
    return {
      product,
      configuration,
      customCommand: linux.buildCommand,
      buildCommand: splitCommandLine(linux.buildCommand),
      executable,
      arguments: args,
      kind: 'custom',
    };
  }

  const cargo = findCargoBinary(root);
  if (cargo) {
    const cargoConfig = readCargoBuildConfig(canonicalRoot, env);
    assertSupportedCargoTarget(cargoConfig);
    const binaryName = selectCargoBinary(cargo, productSetting);
    const product = productSetting || binaryName;
    const targetDir = join(canonicalRoot, 'target');
    const profileParts = cargoConfig.target ? [cargoConfig.target, configuration] : [configuration];
    const outDir = join(targetDir, ...profileParts);
    const executable = assertInsideBuildDir(
      canonicalRoot,
      outDir,
      assertInsideRoot(root, join(outDir, binaryName), 'Linux executable'),
      'Cargo',
      configuration,
    );
    return {
      product,
      configuration,
      buildCommand: [
        'cargo',
        'build',
        '--target-dir',
        targetDir,
        ...(configuration === 'release' ? ['--release'] : []),
        '-p',
        cargo.packageName,
        '--bin',
        binaryName,
      ],
      executable,
      arguments: args,
      kind: 'cargo',
      cargoTarget: { packageName: cargo.packageName, binaryName },
      containmentDir: outDir,
    };
  }

  const mesonTargets = findMesonBinaries(root);
  if (mesonTargets.length > 0) {
    const target = selectBuildTarget(mesonTargets, 'Meson', productSetting);
    const buildDir = join(canonicalRoot, 'build', configuration);
    const executable = assertInsideBuildDir(
      canonicalRoot,
      buildDir,
      assertInsideRoot(root, join(buildDir, target.relDir, target.name), 'Linux executable'),
      'Meson',
      configuration,
    );
    return {
      product: productSetting || target.name,
      configuration,
      configureCommand: mesonConfigureCommand(buildDir, configuration),
      buildCommand: ['meson', 'compile', '-C', buildDir, mesonTargetRef(target)],
      executable,
      arguments: args,
      kind: 'meson',
      buildTarget: target.name,
      containmentDir: buildDir,
    };
  }

  const cmakeTargets = findCmakeBinaries(root);
  if (cmakeTargets.length > 0) {
    const target = selectBuildTarget(cmakeTargets, 'CMake', productSetting);
    if (target.unsupportedBinaryDir !== undefined) {
      throw Object.assign(
        new Error(
          `CMake target "${target.name}" uses an unsupported add_subdirectory binary directory ("${target.unsupportedBinaryDir}"). Set linux.buildCommand and linux.executable in .stim.json.`,
        ),
        {
          code: 'STIM_BAD_ARG',
          remedy: 'Set linux.buildCommand and linux.executable in .stim.json.',
        },
      );
    }
    const buildDir = join(canonicalRoot, 'build', configuration);
    const executable = assertInsideBuildDir(
      canonicalRoot,
      buildDir,
      assertInsideRoot(root, join(buildDir, target.relDir, target.name), 'Linux executable'),
      'CMake',
      configuration,
    );
    return {
      product: productSetting || target.name,
      configuration,
      configureCommand: ['cmake', '-S', canonicalRoot, '-B', buildDir, `-DCMAKE_BUILD_TYPE=${label}`],
      buildCommand: ['cmake', '--build', buildDir, '--target', target.name],
      executable,
      arguments: args,
      kind: 'cmake',
      buildTarget: target.name,
      containmentDir: buildDir,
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

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonArray(filePath: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function canonicalArtifactPath(filePath: string): string {
  const resolved = resolve(filePath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  return canonicalizeExistingPrefix(resolved);
}

function artifactMismatchError(kind: 'CMake' | 'Meson', targetName: string, detail: string): Error {
  return Object.assign(
    new Error(
      `${kind} target "${targetName}" ${detail}. Set explicit linux.buildCommand and linux.executable in .stim.json.`,
    ),
    {
      code: 'STIM_BAD_ARG',
      remedy: 'Set explicit linux.buildCommand and linux.executable in .stim.json.',
    },
  );
}

/** Writes the CMake File API codemodel-v2 query before running `cmake -S ... -B <buildDir>`. */
export function prepareCmakeFileApiQuery(buildDir: string): void {
  const queryDir = join(buildDir, '.cmake', 'api', 'v1', 'query');
  mkdirSync(queryDir, { recursive: true });
  writeFileSync(join(queryDir, 'codemodel-v2'), '', 'utf8');
}

function readCmakeTargetArtifactPaths(replyDir: string, buildDir: string, targetName: string): string[] | null {
  if (!existsSync(replyDir)) return null;
  const indexFiles = readdirSync(replyDir)
    .filter((name) => name.startsWith('index-') && name.endsWith('.json'))
    .toSorted()
    .toReversed();
  const latestIndex = indexFiles[0];
  if (!latestIndex) return null;
  const indexObj = readJsonObject(join(replyDir, latestIndex));
  const objects = Array.isArray(indexObj?.objects) ? indexObj.objects : [];
  const codemodelEntry = objects.find((entry) => isJsonObject(entry) && entry.kind === 'codemodel');
  if (!isJsonObject(codemodelEntry) || typeof codemodelEntry.jsonFile !== 'string') return null;
  const codemodel = readJsonObject(join(replyDir, codemodelEntry.jsonFile));
  const configs = Array.isArray(codemodel?.configurations) ? codemodel.configurations : [];
  const artifacts: string[] = [];
  for (const cfg of configs) {
    if (!isJsonObject(cfg) || !Array.isArray(cfg.targets)) continue;
    for (const targetRef of cfg.targets) {
      if (!isJsonObject(targetRef) || targetRef.name !== targetName || typeof targetRef.jsonFile !== 'string') continue;
      const targetJson = readJsonObject(join(replyDir, targetRef.jsonFile));
      if (!targetJson || targetJson.type !== 'EXECUTABLE' || !Array.isArray(targetJson.artifacts)) continue;
      for (const artifact of targetJson.artifacts) {
        if (isJsonObject(artifact) && typeof artifact.path === 'string') {
          artifacts.push(resolve(buildDir, artifact.path));
        }
      }
    }
  }
  return artifacts;
}

/**
 * Verifies via the CMake File API (`codemodel-v2`) that the configured executable artifact for
 * `targetName` matches the planned executable path, failing closed on `OUTPUT_NAME` or custom
 * `RUNTIME_OUTPUT_DIRECTORY` overrides.
 */
export function verifyCmakeBuiltExecutable(buildDir: string, targetName: string, expectedExecutable: string): void {
  const replyDir = join(buildDir, '.cmake', 'api', 'v1', 'reply');
  const artifacts = readCmakeTargetArtifactPaths(replyDir, buildDir, targetName);
  if (!artifacts || artifacts.length === 0) {
    throw artifactMismatchError('CMake', targetName, 'did not report an executable artifact in CMake File API reply');
  }
  const expectedCanonical = canonicalArtifactPath(expectedExecutable);
  const canonicalArtifacts = [...new Set(artifacts.map(canonicalArtifactPath))];
  if (canonicalArtifacts.length !== 1 || canonicalArtifacts[0] !== expectedCanonical) {
    const reported = artifacts.map((p) => relative(buildDir, p) || p).join(', ');
    throw artifactMismatchError(
      'CMake',
      targetName,
      `outputs "${reported}" instead of planned "${relative(buildDir, expectedExecutable) || expectedExecutable}"`,
    );
  }
}

/**
 * Verifies via Meson's `meson-info/intro-targets.json` that the configured executable artifact for
 * `targetName` matches the planned executable path, failing closed on custom output filenames.
 */
export function verifyMesonBuiltExecutable(buildDir: string, targetName: string, expectedExecutable: string): void {
  const introPath = join(buildDir, 'meson-info', 'intro-targets.json');
  const targets = readJsonArray(introPath);
  if (!targets) {
    throw artifactMismatchError('Meson', targetName, 'did not produce meson-info/intro-targets.json');
  }
  const matching = targets.filter(
    (entry): entry is Record<string, unknown> =>
      isJsonObject(entry) && entry.type === 'executable' && entry.name === targetName && Array.isArray(entry.filename),
  );
  const expectedCanonical = canonicalArtifactPath(expectedExecutable);
  const files: string[] = [];
  for (const target of matching) {
    if (!Array.isArray(target.filename)) continue;
    for (const file of target.filename) {
      if (typeof file === 'string') files.push(resolve(buildDir, file));
    }
  }
  if (files.length === 0) {
    throw artifactMismatchError('Meson', targetName, 'was not found as an executable target in intro-targets.json');
  }
  const canonicalFiles = [...new Set(files.map(canonicalArtifactPath))];
  if (!canonicalFiles.includes(expectedCanonical)) {
    const reported = files.map((p) => relative(buildDir, p) || p).join(', ');
    throw artifactMismatchError(
      'Meson',
      targetName,
      `outputs "${reported}" instead of planned "${relative(buildDir, expectedExecutable) || expectedExecutable}"`,
    );
  }
}

function resolveCanonicalContainmentDir(canonicalRoot: string, root: string, containmentDir: string): string {
  const resolvedContainment = resolve(containmentDir);
  const expectedContainment = isInsideDirectory(canonicalRoot, resolvedContainment)
    ? resolvedContainment
    : isInsideDirectory(resolve(root), resolvedContainment)
      ? join(canonicalRoot, relative(resolve(root), resolvedContainment))
      : resolvedContainment;
  const canonicalContainment = existsSync(expectedContainment)
    ? realpathSync(expectedContainment)
    : canonicalizeExistingPrefix(expectedContainment);
  if (canonicalContainment !== expectedContainment || !isInsideDirectory(canonicalRoot, canonicalContainment)) {
    const relContainment = relative(canonicalRoot, expectedContainment);
    throw Object.assign(
      new Error(`Linux build directory (${relContainment}) resolves outside its configuration boundary.`),
      {
        code: 'STIM_BAD_ARG',
        remedy:
          'Remove symlinks redirecting the configuration build directory, or set explicit linux.buildCommand and linux.executable in .stim.json.',
      },
    );
  }
  return canonicalContainment;
}

function assertCanonicalInsideContainmentDir(
  canonicalRoot: string,
  canonicalContainment: string,
  canonicalPath: string,
  label: string,
): void {
  if (!isInsideDirectory(canonicalContainment, canonicalPath)) {
    const relContainment = relative(canonicalRoot, canonicalContainment);
    throw Object.assign(new Error(`${label} resolves outside its configuration build directory (${relContainment}).`), {
      code: 'STIM_BAD_ARG',
      remedy:
        'Remove symlinks redirecting files outside the configuration build directory, or set explicit linux.buildCommand and linux.executable in .stim.json.',
    });
  }
}

/**
 * Copies the built Linux executable and sibling shared libraries / runtime resources into `destDir`
 * so the running app stays isolated from subsequent rebuilds in the project's build output directory.
 */
export function stageLinuxApp(root: string, builtExecutable: string, destDir: string, containmentDir?: string): string {
  if (!existsSync(builtExecutable) || !statSync(builtExecutable).isFile()) {
    throw new Error(`Expected built Linux executable at ${builtExecutable}, but it does not exist.`);
  }
  const canonicalRoot = realpathSync(root);
  const canonicalExe = assertCanonicalInsideRoot(canonicalRoot, builtExecutable, 'Linux executable');
  const stageBoundary =
    containmentDir !== undefined ? resolveCanonicalContainmentDir(canonicalRoot, root, containmentDir) : canonicalRoot;
  if (containmentDir !== undefined) {
    assertCanonicalInsideContainmentDir(canonicalRoot, stageBoundary, canonicalExe, 'Linux executable');
  }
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
      const canonicalFile = assertCanonicalInsideRoot(stageBoundary, src, 'Linux runtime file');
      if (statSync(canonicalFile).isFile()) cpSync(canonicalFile, dst, { force: true });
    } else if (inSubdir && runtimeDirs.has(entry.name)) {
      const canonicalSubdir = assertCanonicalInsideRoot(stageBoundary, src, 'Linux runtime directory');
      if (statSync(canonicalSubdir).isDirectory()) copyContainedTree(stageBoundary, canonicalSubdir, dst);
    }
  }
  const staged = join(destDir, exeName);
  if (!existsSync(staged)) {
    throw new Error(`Staging failed to produce ${staged}.`);
  }
  return staged;
}
