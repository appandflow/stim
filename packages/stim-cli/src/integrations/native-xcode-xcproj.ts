type PbxObject = Record<string, unknown>;
type Node = Record<string, unknown>;

export class XcprojError extends Error {
  readonly remedy: string;
  readonly unsupported: boolean;
  constructor(message: string, remedy: string, unsupported = false) {
    super(message);
    this.remedy = remedy;
    this.unsupported = unsupported;
  }
}

const RESAVE =
  'Open the project in Xcode and save it, which rewrites project.xcproj in its canonical form, then retry.';

// apple/xcode-project-format reads project.xcproj as JSON5; Xcode writes JSON strings, trailing commas and comments.
function parse(source: string): unknown {
  const pieces: string[] = [];
  let comma = -1;
  const special = /["/,\]}]/g;
  let at = 0;
  while (at < source.length) {
    special.lastIndex = at;
    const match = special.exec(source);
    const end = match ? match.index : source.length;
    if (end > at) {
      const plain = source.slice(at, end);
      pieces.push(plain);
      if (plain.trim()) comma = -1;
    }
    if (!match) break;
    const char = match[0];
    if (char === '"') {
      let close = end + 1;
      while (close < source.length && source[close] !== '"') close += source[close] === '\\' ? 2 : 1;
      pieces.push(source.slice(end, close + 1));
      comma = -1;
      at = close + 1;
    } else if (source.startsWith('//', end)) {
      const newline = source.indexOf('\n', end);
      at = newline < 0 ? source.length : newline;
    } else if (source.startsWith('/*', end)) {
      const close = source.indexOf('*/', end + 2);
      if (close < 0) throw new SyntaxError('Unterminated comment');
      at = close + 2;
    } else {
      if ((char === ']' || char === '}') && comma >= 0) pieces[comma] = '';
      pieces.push(char);
      comma = char === ',' ? pieces.length - 1 : -1;
      at = end + 1;
    }
  }
  return JSON.parse(pieces.join(''));
}

function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Node {
  return isNode(value) ? value : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function raw(value: string): string {
  return value === '' || /^\s|\s$|^"/.test(value) ? JSON.stringify(value) : value;
}

function setting(value: unknown): unknown {
  if (typeof value === 'string') return raw(value);
  return Array.isArray(value) ? value.map((entry) => (typeof entry === 'string' ? raw(entry) : entry)) : value;
}

const PATH_BASES: Record<string, string> = {
  PROJECT: 'SOURCE_ROOT',
  PRODUCTS: 'BUILT_PRODUCTS_DIR',
  SDK: 'SDKROOT',
  DEVELOPER: 'DEVELOPER_DIR',
};

function filePath(value: string): { sourceTree: string; path: string } {
  const [user, variable = '', userPath = ''] = /^<USER:((?:\\.|[^>\\])*)>(?:\/(.*))?$/s.exec(value) ?? [];
  if (user) return { sourceTree: variable.replace(/\\(.)/g, '$1'), path: userPath };
  const [base, name = '', basePath = ''] = /^<([A-Z]+)>(?:\/(.*))?$/s.exec(value) ?? [];
  if (base) return { sourceTree: PATH_BASES[name] ?? `<${name}>`, path: basePath };
  const path = value.replace(/\\([<\\])/g, '$1');
  return { sourceTree: path.startsWith('/') || path.startsWith('~') ? '<absolute>' : '<group>', path };
}

const REFERENCE_KINDS: Record<string, string> = {
  'file-reference': 'PBXFileReference',
  group: 'PBXGroup',
  folder: 'PBXFileSystemSynchronizedRootGroup',
  'variant-group': 'PBXVariantGroup',
  'version-group': 'XCVersionGroup',
};

function wildcard(char: string): string {
  if (char === '*') return '.*';
  return char === '?' ? '.' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function specific(key: string): string | undefined {
  return /\[config=([^\]]*)\]/.exec(key)?.[1];
}

const TARGET_KINDS: Record<string, string> = {
  native: 'PBXNativeTarget',
  aggregate: 'PBXAggregateTarget',
  'external-build-system': 'PBXLegacyTarget',
};

/**
 * Translates a `project.xcproj` document into the object graph of a `project.pbxproj`: the project, its configuration
 * lists with per-configuration build settings, its targets, its groups and files tree and its Swift package
 * references. Build phases and build rules are not translated.
 */
export function readXcproj(source: string, bundle: string): { root: PbxObject; objects: Map<string, PbxObject> } {
  let document: Node;
  try {
    const parsed = parse(source);
    if (!isNode(parsed)) throw new SyntaxError('The document is not an object');
    document = parsed;
  } catch (error) {
    throw new XcprojError(
      `Cannot parse ${bundle}/project.xcproj: ${error instanceof Error ? error.message : String(error)}`,
      RESAVE,
    );
  }
  const capabilities = list(document['required-capabilities']).map(String);
  if (capabilities.length)
    throw new XcprojError(
      `${bundle}/project.xcproj requires ${capabilities.join(', ')}, which this Stim version does not read.`,
      'Tell the user that this Stim version cannot read this project format; a newer Stim version may.',
      true,
    );
  const objects = new Map<string, PbxObject>();
  let next = 0;
  const add = (entry: PbxObject, id?: unknown): string => {
    const key = typeof id === 'string' && id && !objects.has(id) ? id : `xcproj:${next++}`;
    objects.set(key, entry);
    return key;
  };

  const tree = new Map<string, { name: string; children: string[]; parent: string | null }>();
  const reference = (node: Node, parent: string): string => {
    const kind = text(node.kind) ?? 'file-reference';
    const location = filePath(text(node.path) ?? '');
    const type = text(node.type);
    const entry: PbxObject = {
      isa: REFERENCE_KINDS[kind] ?? kind,
      sourceTree: raw(location.sourceTree),
      ...(location.path ? { path: raw(location.path) } : {}),
      ...(type ? { explicitFileType: raw(type) } : {}),
    };
    const id = add(entry, node.id);
    const children = list(node.children).map((child) => reference(record(child), id));
    if (children.length) entry.children = children;
    tree.set(id, {
      name: text(node.name) ?? location.path.split('/').findLast(Boolean) ?? '',
      children,
      parent,
    });
    return id;
  };
  const mainGroup: PbxObject = { isa: 'PBXGroup', sourceTree: '<group>' };
  const mainGroupId = add(mainGroup);
  const topLevel = list(document.files).map((node) => reference(record(node), mainGroupId));
  mainGroup.children = topLevel;
  tree.set(mainGroupId, { name: '', children: topLevel, parent: null });

  const namePath = (value: unknown): string | null => {
    const path = typeof value === 'string' ? value : null;
    if (path?.startsWith('id:')) return tree.has(path.slice(3)) ? path.slice(3) : null;
    const components = (path === null ? list(value) : path.split('/')).map((component) =>
      typeof component === 'string' ? component : text(record(component).name),
    );
    let at = mainGroupId;
    for (const component of components) {
      if (component === null) return null;
      if (component === '.') continue;
      if (component === '..') {
        const parent = tree.get(at)?.parent;
        if (!parent) return null;
        at = parent;
        continue;
      }
      const [match, ...others] = (tree.get(at)?.children ?? []).filter((child) => tree.get(child)?.name === component);
      if (!match || others.length) return null;
      at = match;
    }
    return at === mainGroupId ? null : at;
  };
  const configurationFile = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined;
    const anchored = record(value);
    if (!('anchor' in anchored)) return namePath(value) ?? 'xcproj:unresolved';
    const anchor = namePath(anchored.anchor);
    const relative = anchored['relative-path'];
    const path = (typeof relative === 'string' ? relative.split('/') : list(relative)).map((component) =>
      typeof component === 'string' ? component : text(record(component).name),
    );
    const folder = anchor === null ? undefined : objects.get(anchor);
    if (!folder || path.some((component) => component === null)) return 'xcproj:unresolved';
    const id = add({ isa: 'PBXFileReference', sourceTree: '<group>', path: raw(path.join('/')) });
    folder.children = [...list(folder.children), id];
    return id;
  };

  const configurations = list(document.configurations).flatMap((entry) => {
    const name = typeof entry === 'string' ? entry : text(record(entry).name);
    return name === null ? [] : [{ name, file: typeof entry === 'string' ? undefined : record(entry).file }];
  });
  const names = new Set(configurations.map(({ name }) => name));
  const configurationList = (settings: unknown, files: Map<string, unknown>): string => {
    const byName = new Map([...names].map((name): [string, PbxObject] => [name, {}]));
    const assignments = Object.entries(record(settings)).map(([key, value]) => {
      const pattern = specific(key);
      const matches = pattern === undefined ? null : new RegExp(`^${[...pattern].map(wildcard).join('')}$`);
      const scope = [...byName].filter(([name]) => !matches || matches.test(name)).map(([, resolved]) => resolved);
      return {
        name: pattern === undefined ? key : key.replace(`[config=${pattern}]`, ''),
        value: setting(value),
        scope,
        rank: pattern === undefined ? 2 : Number(/[*?]/.test(pattern)),
      };
    });
    // xcodebuild 27.1 resolves a setting to a key without a [config=...] condition first, then to a wildcard
    // condition, then to a configuration's name.
    for (const { name, value, scope } of assignments.toSorted((a, b) => a.rank - b.rank))
      for (const resolved of scope) resolved[name] = value;
    return add({
      isa: 'XCConfigurationList',
      buildConfigurations: [...byName].map(([name, buildSettings]) => {
        const base = configurationFile(files.get(name));
        return add({
          isa: 'XCBuildConfiguration',
          name: raw(name),
          buildSettings,
          ...(base ? { baseConfigurationReference: base } : {}),
        });
      }),
    });
  };

  const targets = list(document.targets).map((value) => {
    const target = record(value);
    const specialized = new Map(
      list(target['specialized-configurations']).flatMap((entry) => {
        const name = typeof entry === 'string' ? entry : text(record(entry).name);
        return name === null ? [] : [[name, record(entry).file] as const];
      }),
    );
    const productType = text(target['product-type'])
      ? `com.apple.product-type.${text(target['product-type'])}`
      : text(target['full-product-type']);
    return add(
      {
        isa: TARGET_KINDS[text(target.kind) ?? 'native'] ?? text(target.kind),
        name: raw(text(target.name) ?? ''),
        ...(productType ? { productType: raw(productType) } : {}),
        buildConfigurationList: configurationList(target['build-settings'], specialized),
      },
      target.id,
    );
  });

  const packageReferences = list(document.packages).map((value) => {
    const entry = record(value);
    return add(
      text(entry.kind) === 'local'
        ? { isa: 'XCLocalSwiftPackageReference', relativePath: raw(text(entry.path) ?? '') }
        : { isa: 'XCRemoteSwiftPackageReference', repositoryURL: raw(text(entry.repository) ?? '') },
    );
  });

  const root: PbxObject = {
    isa: 'PBXProject',
    mainGroup: mainGroupId,
    buildConfigurationList: configurationList(
      document['build-settings'],
      new Map(configurations.map(({ name, file }) => [name, file])),
    ),
    targets,
    ...(packageReferences.length ? { packageReferences } : {}),
  };
  add(root, document.id);
  return { root, objects };
}
