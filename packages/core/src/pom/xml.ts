/** Small offset-preserving XML parser used for safe, format-preserving POM edits. */
export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Concatenated direct text content (entities decoded, trimmed). */
  text: string;
  /** Offset of '<' of the start tag. */
  start: number;
  /** Offset just after the end tag (or the self-closing tag). */
  end: number;
  /** Offsets of the content between start and end tags (equal when self-closing). */
  innerStart: number;
  innerEnd: number;
  selfClosing: boolean;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

export function encodeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function parseXml(xml: string): XmlElement {
  let i = 0;
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  const textParts = new Map<XmlElement, string[]>();
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (stack.length && lt > i) textParts.get(stack[stack.length - 1]!)!.push(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) { const e = xml.indexOf('-->', lt); if (e < 0) throw new Error('unterminated comment'); i = e + 3; continue; }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt);
      if (e < 0) throw new Error('unterminated CDATA');
      if (stack.length) textParts.get(stack[stack.length - 1]!)!.push(xml.slice(lt + 9, e).replace(/&/g, '&amp;').replace(/</g, '&lt;'));
      i = e + 3; continue;
    }
    if (xml.startsWith('<?', lt)) { const e = xml.indexOf('?>', lt); i = e < 0 ? xml.length : e + 2; continue; }
    if (xml.startsWith('<!', lt)) { const e = xml.indexOf('>', lt); i = e < 0 ? xml.length : e + 1; continue; }
    const gt = findTagEnd(xml, lt);
    const raw = xml.slice(lt + 1, gt);
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim();
      const el = stack.pop();
      if (!el || el.name !== name) throw new Error(`mismatched closing tag </${name}> at offset ${lt}`);
      el.innerEnd = lt;
      el.end = gt + 1;
      el.text = decodeEntities(textParts.get(el)!.join('')).trim();
      i = gt + 1;
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const nameMatch = /^([^\s/>]+)/.exec(body);
    if (!nameMatch) throw new Error(`invalid tag at offset ${lt}`);
    const attrs: Record<string, string> = {};
    const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(body.slice(nameMatch[1]!.length)))) attrs[m[1]!] = decodeEntities(m[3] ?? m[4] ?? '');
    const el: XmlElement = { name: nameMatch[1]!, attrs, children: [], text: '', start: lt, end: gt + 1, innerStart: gt + 1, innerEnd: gt + 1, selfClosing };
    if (stack.length) stack[stack.length - 1]!.children.push(el);
    else if (!root) root = el;
    if (!selfClosing) { stack.push(el); textParts.set(el, []); }
    i = gt + 1;
  }
  if (stack.length) throw new Error(`unclosed element <${stack[stack.length - 1]!.name}>`);
  if (!root) throw new Error('no root element');
  return root;
}

function findTagEnd(xml: string, from: number): number {
  let quote: string | null = null;
  for (let j = from + 1; j < xml.length; j++) {
    const c = xml[j];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '>') return j;
  }
  throw new Error(`unterminated tag at offset ${from}`);
}

export function child(el: XmlElement | undefined, name: string): XmlElement | undefined {
  return el?.children.find((c) => c.name === name);
}

export function childrenNamed(el: XmlElement | undefined, name: string): XmlElement[] {
  return el ? el.children.filter((c) => c.name === name) : [];
}

export function path(el: XmlElement | undefined, ...names: string[]): XmlElement | undefined {
  let cur = el;
  for (const n of names) cur = child(cur, n);
  return cur;
}

export function textOf(el: XmlElement | undefined, name: string): string | undefined {
  const c = child(el, name);
  return c ? c.text : undefined;
}
