export function parseToml(text: string): Record<string, unknown> {
  const fail = (at: number, message: string): never => {
    const before = text.slice(0, at);
    const line = before.split('\n').length;
    const column = at - before.lastIndexOf('\n');
    throw Object.assign(new Error(message), { line, column });
  };
  const root: Record<string, unknown> = {};
  const inline = new WeakSet<object>();
  const header = new WeakSet<object>();
  const dotted = new WeakSet<object>();
  const arrayTables = new WeakSet<object>();
  let i = 0;

  const isTable = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
  const spaces = () => { while (text[i] === ' ' || text[i] === '\t') i += 1; };
  const comment = () => { if (text[i] === '#') while (i < text.length && text[i] !== '\n') i += 1; };
  const endOfLine = () => {
    spaces();
    comment();
    if (text[i] === '\r') i += 1;
    if (i < text.length && text[i] !== '\n') fail(i, 'expected newline');
  };
  const escapes: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  const basicEscape = (): string => {
    const code = text[i + 1]!;
    if (code in escapes) { i += 2; return escapes[code]!; }
    if (code === 'u' || code === 'U') {
      const width = code === 'u' ? 4 : 8;
      const digits = text.slice(i + 2, i + 2 + width);
      if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(digits)) fail(i, 'invalid unicode escape');
      i += 2 + width;
      return String.fromCodePoint(parseInt(digits, 16));
    }
    return fail(i, 'invalid escape sequence');
  };
  const basicString = (): string => {
    i += 1;
    let out = '';
    for (;;) {
      const c = text[i];
      if (c === undefined || c === '\n') return fail(i, 'unclosed string');
      if (c === '"') { i += 1; return out; }
      if (c === '\\') out += basicEscape(); else { out += c; i += 1; }
    }
  };
  const literalString = (): string => {
    const end = text.indexOf("'", i + 1);
    const line = text.indexOf('\n', i + 1);
    if (end === -1 || (line !== -1 && line < end)) return fail(i, 'unclosed string');
    const out = text.slice(i + 1, end);
    i = end + 1;
    return out;
  };
  const multiBasic = (): string => {
    i += 3;
    if (text[i] === '\r') i += 1;
    if (text[i] === '\n') i += 1;
    let out = '';
    for (;;) {
      if (i >= text.length) return fail(i, 'unclosed string');
      if (text.startsWith('"""', i)) { i += 3; return out; }
      if (text[i] === '\\') {
        if (/^\\[ \t]*\r?\n/.test(text.slice(i))) { i += 1; while (/\s/.test(text[i] ?? '')) i += 1; continue; }
        out += basicEscape();
      } else { out += text[i]; i += 1; }
    }
  };
  const multiLiteral = (): string => {
    i += 3;
    if (text[i] === '\r') i += 1;
    if (text[i] === '\n') i += 1;
    const end = text.indexOf("'''", i);
    if (end === -1) return fail(i, 'unclosed string');
    const out = text.slice(i, end);
    i = end + 3;
    return out;
  };
  const keyPart = (): string => {
    spaces();
    const c = text[i];
    if (c === '"') return basicString();
    if (c === "'") return literalString();
    const start = i;
    while (i < text.length && /[A-Za-z0-9_-]/.test(text[i]!)) i += 1;
    if (i === start) return fail(i, 'invalid key');
    return text.slice(start, i);
  };
  const keyPath = (): string[] => {
    const parts = [keyPart()];
    for (;;) {
      spaces();
      if (text[i] !== '.') return parts;
      i += 1;
      parts.push(keyPart());
    }
  };
  const gap = () => { for (;;) { spaces(); if (text[i] === '#') comment(); if (text[i] === '\r' || text[i] === '\n') { i += 1; continue; } return; } };
  const value = (): unknown => {
    spaces();
    const c = text[i];
    if (c === '"') return text.startsWith('"""', i) ? multiBasic() : basicString();
    if (c === "'") return text.startsWith("'''", i) ? multiLiteral() : literalString();
    if (c === '[') {
      i += 1;
      const out: unknown[] = [];
      for (;;) {
        gap();
        if (text[i] === ']') { i += 1; return out; }
        out.push(value());
        gap();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] !== ']') return fail(i, 'expected `,` or `]`');
      }
    }
    if (c === '{') {
      i += 1;
      const table: Record<string, unknown> = {};
      inline.add(table);
      spaces();
      if (text[i] === '}') { i += 1; return table; }
      for (;;) {
        spaces();
        const path = keyPath();
        spaces();
        if (text[i] !== '=') return fail(i, 'expected `=`');
        i += 1;
        assign(table, path, value());
        spaces();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === '}') { i += 1; return table; }
        return fail(i, 'expected `,` or `}`');
      }
    }
    const word = /^[^\s,\]}#]+/.exec(text.slice(i))?.[0] ?? '';
    if (word === 'true' || word === 'false') { i += word.length; return word === 'true'; }
    if (/^[+-]?(0|[1-9](_?\d)*)$/.test(word)) { i += word.length; return BigInt(word.replace(/_/g, '')); }
    if (/^[+-]?0x[0-9a-fA-F_]+$/.test(word)) { i += word.length; return BigInt(word.replace(/_/g, '')); }
    if (/^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/.test(word) || /^[+-]?(inf|nan)$/.test(word)) { i += word.length; return Number(word.replace(/_/g, '').replace('inf', 'Infinity')); }
    if (/^\d{4}-\d\d-\d\d/.test(word)) { i += word.length; return word; }
    return fail(i, 'invalid value');
  };
  const assign = (table: Record<string, unknown>, path: string[], leaf: unknown) => {
    let node = table;
    for (const part of path.slice(0, -1)) {
      const next = node[part];
      if (next === undefined) { const made: Record<string, unknown> = {}; dotted.add(made); node[part] = made; node = made; continue; }
      if (!isTable(next)) return fail(i, 'duplicate key');
      if (inline.has(next) || (header.has(next) && !dotted.has(next))) return fail(i, 'cannot extend value of type inline table with a dotted key');
      node = next;
    }
    const last = path[path.length - 1]!;
    if (last in node) return fail(i, 'duplicate key');
    node[last] = leaf;
  };
  const descend = (path: string[], array: boolean): Record<string, unknown> => {
    let node = root;
    path.forEach((part, index) => {
      const lastPart = index === path.length - 1;
      let next = node[part];
      if (Array.isArray(next) && arrayTables.has(next)) next = next[next.length - 1];
      if (lastPart) {
        if (array) {
          if (next === undefined) { const list: unknown[] = []; arrayTables.add(list); node[part] = list; next = list; }
          if (!Array.isArray(next) || !arrayTables.has(next)) return fail(i, 'duplicate key');
          const entry: Record<string, unknown> = {};
          header.add(entry);
          next.push(entry);
          node = entry;
          return undefined;
        }
        if (next === undefined) { const made: Record<string, unknown> = {}; header.add(made); node[part] = made; node = made; return undefined; }
        if (!isTable(next) || inline.has(next) || header.has(next) || dotted.has(next)) return fail(i, 'duplicate key');
        header.add(next);
        node = next;
        return undefined;
      }
      if (next === undefined) { const made: Record<string, unknown> = {}; node[part] = made; node = made; return undefined; }
      if (!isTable(next)) return fail(i, 'duplicate key');
      if (inline.has(next)) return fail(i, 'cannot extend value of type inline table with a dotted key');
      node = next;
      return undefined;
    });
    return node;
  };

  let current = root;
  for (;;) {
    gap();
    if (i >= text.length) return root;
    if (text[i] === '[') {
      const array = text[i + 1] === '[';
      i += array ? 2 : 1;
      const path = keyPath();
      spaces();
      if (!text.startsWith(array ? ']]' : ']', i)) return fail(i, 'unclosed table, expected `]`');
      i += array ? 2 : 1;
      current = descend(path, array);
      endOfLine();
      continue;
    }
    const path = keyPath();
    spaces();
    if (text[i] !== '=') return fail(i, 'expected `=`');
    i += 1;
    const leaf = value();
    assign(current, path, leaf);
    endOfLine();
  }
}
