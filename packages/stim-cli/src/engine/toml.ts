export type TomlValue = string | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

export function isTomlTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeTomlTable(): TomlTable {
  const table: TomlTable = {};
  Object.setPrototypeOf(table, null);
  return table;
}

export function parseToml(text: string): TomlTable {
  const root = makeTomlTable();
  let current = root;
  let i = 0;
  const len = text.length;

  const skipSpaces = () => {
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1;
  };
  const skipWsAndComments = () => {
    while (i < len) {
      const ch = text[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i += 1;
      } else if (ch === '#') {
        while (i < len && text[i] !== '\n') i += 1;
      } else {
        break;
      }
    }
  };
  const readBasicString = (multiline: boolean): string => {
    i += multiline ? 3 : 1;
    if (multiline) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
    }
    let out = '';
    while (i < len) {
      if (multiline && text.startsWith('"""', i)) {
        i += 3;
        while (text[i] === '"' && text[i + 1] !== '"') {
          out += '"';
          i += 1;
        }
        return out;
      }
      const ch = text[i];
      if (!multiline && (ch === '"' || ch === '\n' || ch === '\r')) {
        if (ch === '"') i += 1;
        return out;
      }
      if (ch === '\\') {
        i += 1;
        const esc = text[i];
        if (multiline && (esc === ' ' || esc === '\t' || esc === '\r' || esc === '\n')) {
          while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i += 1;
          continue;
        }
        i += 1;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === '"' || esc === '\\') out += esc;
        else if (esc === 'u' && i + 4 <= len) {
          out += String.fromCodePoint(Number.parseInt(text.slice(i, i + 4), 16) || 0);
          i += 4;
        } else if (esc === 'U' && i + 8 <= len) {
          out += String.fromCodePoint(Number.parseInt(text.slice(i, i + 8), 16) || 0);
          i += 8;
        } else if (esc !== undefined) {
          out += esc;
        }
      } else {
        out += ch ?? '';
        i += 1;
      }
    }
    return out;
  };
  const readLiteralString = (multiline: boolean): string => {
    i += multiline ? 3 : 1;
    if (multiline) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
    }
    const start = i;
    if (multiline) {
      const end = text.indexOf("'''", i);
      if (end === -1) {
        i = len;
        return text.slice(start);
      }
      i = end + 3;
      let extra = '';
      while (text[i] === "'" && extra.length < 2) {
        extra += "'";
        i += 1;
      }
      return text.slice(start, end) + extra;
    }
    while (i < len && text[i] !== "'" && text[i] !== '\n' && text[i] !== '\r') i += 1;
    const out = text.slice(start, i);
    if (text[i] === "'") i += 1;
    return out;
  };
  const readKeySegment = (): string | null => {
    skipSpaces();
    const ch = text[i];
    if (ch === '"') return readBasicString(false);
    if (ch === "'") return readLiteralString(false);
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/.test(text[i] ?? '')) i += 1;
    return i > start ? text.slice(start, i) : null;
  };
  const readDottedKey = (): string[] | null => {
    const first = readKeySegment();
    if (first === null) return null;
    const parts = [first];
    while (i < len) {
      skipSpaces();
      if (text[i] !== '.') break;
      i += 1;
      const next = readKeySegment();
      if (next === null) break;
      parts.push(next);
    }
    return parts;
  };
  const descend = (base: TomlTable, path: readonly string[]): TomlTable => {
    let target = base;
    for (const part of path) {
      const existing = target[part];
      if (isTomlTable(existing)) {
        target = existing;
      } else if (Array.isArray(existing)) {
        const last = existing.at(-1);
        if (isTomlTable(last)) {
          target = last;
        } else {
          const fresh = makeTomlTable();
          existing.push(fresh);
          target = fresh;
        }
      } else {
        const fresh = makeTomlTable();
        target[part] = fresh;
        target = fresh;
      }
    }
    return target;
  };
  const setPath = (base: TomlTable, path: readonly string[], value: TomlValue) => {
    const parent = descend(base, path.slice(0, -1));
    const leaf = path.at(-1);
    if (leaf !== undefined) parent[leaf] = value;
  };
  const readValue = (): TomlValue => {
    skipSpaces();
    if (text.startsWith('"""', i)) return readBasicString(true);
    if (text.startsWith("'''", i)) return readLiteralString(true);
    const ch = text[i];
    if (ch === '"') return readBasicString(false);
    if (ch === "'") return readLiteralString(false);
    if (ch === '[') {
      i += 1;
      const items: TomlValue[] = [];
      while (i < len) {
        skipWsAndComments();
        if (text[i] === ']') {
          i += 1;
          break;
        }
        const before = i;
        items.push(readValue());
        skipWsAndComments();
        if (text[i] === ',') i += 1;
        else if (text[i] === ']') {
          i += 1;
          break;
        } else if (i === before) {
          i += 1;
        }
      }
      return items;
    }
    if (ch === '{') {
      i += 1;
      const table = makeTomlTable();
      while (i < len) {
        skipWsAndComments();
        if (text[i] === '}') {
          i += 1;
          break;
        }
        const before = i;
        const key = readDottedKey();
        skipSpaces();
        if (key && text[i] === '=') {
          i += 1;
          setPath(table, key, readValue());
        }
        skipWsAndComments();
        if (text[i] === ',') i += 1;
        else if (text[i] === '}') {
          i += 1;
          break;
        } else if (i === before) {
          i += 1;
        }
      }
      return table;
    }
    const start = i;
    while (i < len && !',]}#\r\n'.includes(text[i] ?? '')) i += 1;
    const raw = text.slice(start, i).trim();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
  };

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (text[i] === '[') {
      const arrayTable = text[i + 1] === '[';
      i += arrayTable ? 2 : 1;
      const path = readDottedKey();
      skipSpaces();
      if (arrayTable && text.startsWith(']]', i)) i += 2;
      else if (!arrayTable && text[i] === ']') i += 1;
      if (path && path.length > 0) {
        if (arrayTable) {
          const parent = descend(root, path.slice(0, -1));
          const leaf = path.at(-1);
          if (leaf !== undefined) {
            const existing = parent[leaf];
            const list = Array.isArray(existing) ? existing : [];
            parent[leaf] = list;
            const entry = makeTomlTable();
            list.push(entry);
            current = entry;
          }
        } else {
          current = descend(root, path);
        }
      }
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }
    const before = i;
    const key = readDottedKey();
    skipSpaces();
    if (key && text[i] === '=') {
      i += 1;
      setPath(current, key, readValue());
    }
    while (i < len && text[i] !== '\n') i += 1;
    if (i === before) i += 1;
  }
  return root;
}
