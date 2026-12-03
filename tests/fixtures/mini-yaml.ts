/**
 * The subset of YAML Hermes's config.yaml needs here, written the way Hermes writes it (PyYAML block style, two-space indent,
 * plain scalars, `{}` for an empty map): nested maps with scalar leaves. Both functions are self-contained so the fake `hermes`
 * script can embed their source.
 */
export function dumpYaml(node: Record<string, unknown>, indent = ''): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (value !== null && typeof value === 'object') {
      if (Object.keys(value).length === 0) lines.push(indent + key + ': {}');
      else { lines.push(indent + key + ':'); lines.push(dumpYaml(value as Record<string, unknown>, indent + '  ')); }
    } else lines.push(indent + key + ': ' + String(value));
  }
  return lines.join('\n');
}

export function parseYaml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: Array<{ indent: number; node: Record<string, unknown> }> = [{ indent: -1, node: root }];
  let inQuote = false;
  for (const raw of text.split('\n')) {
    if (inQuote) { if (/(^|[^\\])"\s*$/.test(raw)) inQuote = false; continue; }
    const body = raw.trim();
    if (!body || body.startsWith('#') || body === '---') continue;
    const indent = raw.length - raw.trimStart().length;
    const colon = body.indexOf(':');
    const key = body.slice(0, colon);
    const rest = body.slice(colon + 1).trim();
    while (stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack[stack.length - 1]!.node;
    if (rest === '') { const child: Record<string, unknown> = {}; parent[key] = child; stack.push({ indent, node: child }); }
    else if (rest === '{}') parent[key] = {};
    else { parent[key] = rest; if (/^"/.test(rest) && !/^"(?:[^"\\]|\\.)*"\s*$/.test(rest)) inQuote = true; }
  }
  return root;
}
