// A small, fail-closed reader for the block-style YAML of an expanded pipeline (ALRAA-3117 round 4). The plugin declares no YAML library, so this reads only the shapes
// the deploy target check needs: block mappings and sequences, plain and quoted scalars (keys too), block scalars (their content is skipped and never read as
// keys), and one-line flow mappings and flow sequences (flow sequences stay opaque text). Anything else is refused with a code: anchors, aliases, tags,
// multi-line plain or quoted scalars, complex keys, several documents, tab indentation and nested flow collections. A refusal means the target is unknown.

export type YNode =
  | { kind: 'null' }
  | { kind: 'scalar'; text: string; quoted: boolean }
  | { kind: 'block' }
  | { kind: 'flow'; text: string }
  | { kind: 'flowmap'; entries: Array<[string, YNode]> }
  | { kind: 'map'; entries: Array<[string, YNode]> }
  | { kind: 'seq'; items: YNode[] };

export class YamlRefused extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}

interface Line { indent: number; text: string; blank: boolean; skip: boolean }
function refuse(code: string): never { throw new YamlRefused(code); }
const isSeqLine = (t: string): boolean => t === '-' || t.startsWith('- ');

/** The quoted scalar that starts at `start`. Single quotes double to a quote; a double-quoted escape is refused. Both must close on the same line. */
function quoted(s: string, start: number): { text: string; end: number } {
  const q = s[start];
  let out = '';
  for (let j = start + 1; j < s.length; j++) {
    const c = s[j]!;
    if (q === '"' && c === '\\') refuse('escape');
    if (c === q) {
      if (q === "'" && s[j + 1] === "'") { out += "'"; j++; continue; }
      return { text: out, end: j + 1 };
    }
    out += c;
  }
  return refuse('multiline_scalar');
}

/** The text of a value with its comment removed. */
function stripComment(s: string): string {
  const t = s.trim();
  if (t.startsWith('#')) return '';
  const m = /\s#/.exec(t);
  return (m ? t.slice(0, m.index) : t).trimEnd();
}

/** A mapping key and the rest of its line, or null when the text is not a key. */
function splitKey(text: string): { key: string; rest: string } | null {
  const c = text[0];
  if (c === undefined) return null;
  if (c === '"' || c === "'") {
    const q = quoted(text, 0);
    const after = text.slice(q.end);
    const m = /^\s*:(\s|$)/.exec(after);
    if (!m) return null;
    return { key: q.text, rest: after.slice(m[0].length).trim() };
  }
  if ('?[]{}&*!|>%@`#,'.includes(c)) return null;
  const m = /:(\s|$)/.exec(text);
  if (!m || m.index === 0) return null;
  const key = text.slice(0, m.index).trimEnd();
  if (/\s#/.test(key)) return null;
  return { key, rest: text.slice(m.index + 1).trim() };
}

/** A one-line flow mapping of plain scalars: `{ name: x, resourceType: y }`. Nested collections, quotes and escapes are refused. */
function flowMap(r: string): YNode {
  const t = stripComment(r);
  if (!t.endsWith('}')) refuse('flow_map');
  const inner = t.slice(1, -1);
  if (/[{}[\]"'&*!|>\\]/.test(inner)) refuse('flow_map');
  const entries: Array<[string, YNode]> = [];
  if (inner.trim() === '') return { kind: 'flowmap', entries };
  for (const part of inner.split(',')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*:\s*([^\s:]+(?:\s+[^\s:]+)*)\s*$/.exec(part);
    if (!m) refuse('flow_map');
    const key = m![1]!;
    if (entries.some(([k]) => k === key)) refuse('duplicate_key');
    entries.push([key, { kind: 'scalar', text: m![2]!, quoted: false }]);
  }
  return { kind: 'flowmap', entries };
}

/** Read one YAML document. Throws YamlRefused with a code for anything outside the supported shapes. */
export function readYaml(src: string): YNode {
  // The only line breaks read here are LF and CRLF. A bare CR is a line break to a YAML parser, so splitting on LF alone would hide the lines after it (a
  // deployment job after a bare CR could be skipped with a comment). The Unicode separators are refused for the same reason: some parsers treat them as breaks.
  // Refusing is fail-closed: the target is unknown, so the run is refused.
  if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(src)) refuse('line_break');
  const lines: Line[] = [];
  let seenContent = false;
  for (const raw of src.split(/\r?\n/)) {
    const lead = /^[ \t]*/.exec(raw)![0];
    const text = raw.slice(lead.length).replace(/\s+$/, '');
    if (text === '') { lines.push({ indent: 0, text: '', blank: true, skip: true }); continue; }
    if (lead.includes('\t')) refuse('tab_indent');
    const indent = lead.length;
    if (indent === 0 && (text === '---' || text === '...' || text.startsWith('--- ') || text.startsWith('... '))) {
      if (text === '---' && !seenContent) { lines.push({ indent, text, blank: false, skip: true }); continue; }
      refuse('multi_document');
    }
    seenContent = true;
    lines.push({ indent, text, blank: false, skip: text.startsWith('#') });
  }

  let pos = 0;
  /** Index of the next significant line (not blank, not a comment), or -1. */
  const next = (): number => {
    let k = pos;
    while (k < lines.length && lines[k]!.skip) k++;
    return k < lines.length ? k : -1;
  };

  function value(rest: string, parent: number): YNode {
    const r = rest.trim();
    if (r === '' || r.startsWith('#')) {
      const k = next();
      if (k >= 0) {
        const L = lines[k]!;
        if (L.indent > parent) return block(L.indent);
        if (L.indent === parent && isSeqLine(L.text)) return seq(parent);
      }
      return { kind: 'null' };
    }
    if (/^[&*!]/.test(r)) refuse('anchor_or_tag');
    if (/^[|>]/.test(r)) {
      if (!/^[|>][0-9+-]*\s*(#.*)?$/.test(r)) refuse('block_scalar');
      // The content is every later line that is blank or indented deeper than the parent. It is skipped, never read.
      let j = pos;
      while (j < lines.length && (lines[j]!.blank || lines[j]!.indent > parent)) j++;
      pos = j;
      return { kind: 'block' };
    }
    if (r.startsWith('{')) return flowMap(r);
    if (r.startsWith('[')) {
      const t = stripComment(r);
      if (!t.endsWith(']')) refuse('flow');
      return { kind: 'flow', text: t };
    }
    if (r[0] === '"' || r[0] === "'") {
      const q = quoted(r, 0);
      const after = r.slice(q.end).trim();
      if (after !== '' && !after.startsWith('#')) refuse('quoted_scalar');
      return { kind: 'scalar', text: q.text, quoted: true };
    }
    const k = next();
    if (k >= 0 && lines[k]!.indent > parent) refuse('multiline_scalar');
    return { kind: 'scalar', text: stripComment(r), quoted: false };
  }

  function map(indent: number): YNode {
    const entries: Array<[string, YNode]> = [];
    const seen = new Set<string>();
    for (;;) {
      const k = next();
      if (k < 0) break;
      const L = lines[k]!;
      if (L.indent < indent) break;
      if (L.indent > indent) refuse('malformed');
      if (isSeqLine(L.text)) break;
      const kv = splitKey(L.text);
      if (!kv) refuse('not_a_key');
      if (seen.has(kv.key)) refuse('duplicate_key');
      seen.add(kv.key);
      pos = k + 1;
      entries.push([kv.key, value(kv.rest, indent)]);
    }
    return { kind: 'map', entries };
  }

  function seq(indent: number): YNode {
    const items: YNode[] = [];
    for (;;) {
      const k = next();
      if (k < 0) break;
      const L = lines[k]!;
      if (L.indent < indent) break;
      if (L.indent > indent) refuse('malformed');
      if (!isSeqLine(L.text)) break;
      const inner = L.text.slice(1).trimStart();
      if (inner === '' || inner.startsWith('#')) {
        pos = k + 1;
        const n = next();
        items.push(n >= 0 && lines[n]!.indent > indent ? block(lines[n]!.indent) : { kind: 'null' });
        continue;
      }
      if (isSeqLine(inner)) refuse('nested_sequence');
      const col = indent + (L.text.length - inner.length);
      if (splitKey(inner)) {
        // The first key of an inline mapping sits at the column after "- ": read that line as the start of a mapping there.
        lines[k] = { indent: col, text: inner, blank: false, skip: false };
        items.push(block(col));
        continue;
      }
      pos = k + 1;
      items.push(value(inner, indent));
    }
    return { kind: 'seq', items };
  }

  function block(indent: number): YNode {
    const k = next();
    return isSeqLine(lines[k]!.text) ? seq(indent) : map(indent);
  }

  const first = next();
  if (first < 0) return { kind: 'null' };
  const root = block(lines[first]!.indent);
  if (next() >= 0) refuse('malformed');
  return root;
}
