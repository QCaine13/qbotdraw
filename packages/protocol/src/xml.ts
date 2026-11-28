/**
 * Pure-TypeScript, zero-dependency XML AST parser & serializer tailored for
 * non-destructive Draw.io (<mxfile> / <mxGraphModel>) round-tripping.
 *
 * Isomorphic: safe in both Node.js and browser environments.
 */

export interface XmlElementNode {
  type: 'element';
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

export interface XmlTextNode {
  type: 'text';
  value: string;
}

export interface XmlCdataNode {
  type: 'cdata';
  value: string;
}

export interface XmlCommentNode {
  type: 'comment';
  value: string;
}

export interface XmlProcessingInstructionNode {
  type: 'pi';
  target: string;
  data: string;
}

export type XmlNode =
  | XmlElementNode
  | XmlTextNode
  | XmlCdataNode
  | XmlCommentNode
  | XmlProcessingInstructionNode;

export interface XmlDocument {
  prolog: XmlNode[];
  root: XmlElementNode;
  epilog: XmlNode[];
}

export class XmlParseError extends Error {
  readonly offset: number;
  constructor(message: string, offset: number) {
    super(`${message} (at offset ${offset})`);
    this.name = 'XmlParseError';
    this.offset = offset;
  }
}

const ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;

export function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(ENTITY_RE, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return match;
      }
    }
  });
}

export function encodeXmlAttr(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r\n/g, '&#xa;')
    .replace(/\n/g, '&#xa;')
    .replace(/\r/g, '&#xd;');
}

export function encodeXmlText(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isNameChar(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    ch === '_' ||
    ch === '-' ||
    ch === ':' ||
    ch === '.'
  );
}

export function parseXml(source: string): XmlDocument {
  let pos = 0;
  const len = source.length;

  // Strip UTF-8 BOM if present
  if (len > 0 && source.charCodeAt(0) === 0xfeff) {
    pos = 1;
  }

  function skipWs(): void {
    while (pos < len && isWhitespace(source[pos]!)) {
      pos++;
    }
  }

  function readName(): string {
    const start = pos;
    while (pos < len && isNameChar(source[pos]!)) {
      pos++;
    }
    if (pos === start) {
      throw new XmlParseError('Expected XML name', pos);
    }
    return source.slice(start, pos);
  }

  function readComment(): XmlCommentNode {
    pos += 4; // <!--
    const end = source.indexOf('-->', pos);
    if (end === -1) {
      throw new XmlParseError('Unterminated XML comment', pos);
    }
    const value = source.slice(pos, end);
    pos = end + 3;
    return { type: 'comment', value };
  }

  function readCdata(): XmlCdataNode {
    pos += 9; // <![CDATA[
    const end = source.indexOf(']]>', pos);
    if (end === -1) {
      throw new XmlParseError('Unterminated CDATA section', pos);
    }
    const value = source.slice(pos, end);
    pos = end + 3;
    return { type: 'cdata', value };
  }

  function readPI(): XmlProcessingInstructionNode {
    pos += 2; // <?
    const target = readName();
    skipWs();
    const end = source.indexOf('?>', pos);
    if (end === -1) {
      throw new XmlParseError('Unterminated processing instruction', pos);
    }
    const data = source.slice(pos, end).trim();
    pos = end + 2;
    return { type: 'pi', target, data };
  }

  function skipDoctype(): void {
    pos += 9; // <!DOCTYPE
    let depth = 1;
    while (pos < len && depth > 0) {
      const ch = source[pos]!;
      if (ch === '<') depth++;
      else if (ch === '>') depth--;
      pos++;
    }
  }

  function readElement(): XmlElementNode {
    pos++; // '<'
    const name = readName();
    const attrs: Record<string, string> = {};

    while (pos < len) {
      skipWs();
      if (pos >= len) {
        throw new XmlParseError(`Unexpected EOF in start tag <${name}>`, pos);
      }
      if (source[pos] === '/' && source[pos + 1] === '>') {
        pos += 2;
        return { type: 'element', name, attrs, children: [] };
      }
      if (source[pos] === '>') {
        pos++;
        break;
      }

      const attrName = readName();
      skipWs();
      if (source[pos] !== '=') {
        throw new XmlParseError(`Expected '=' after attribute ${attrName}`, pos);
      }
      pos++;
      skipWs();
      const quote = source[pos];
      if (quote !== '"' && quote !== "'") {
        throw new XmlParseError(`Expected quote for attribute ${attrName}`, pos);
      }
      pos++;
      const valStart = pos;
      const valEnd = source.indexOf(quote, pos);
      if (valEnd === -1) {
        throw new XmlParseError(`Unterminated attribute value for ${attrName}`, pos);
      }
      attrs[attrName] = decodeXmlEntities(source.slice(valStart, valEnd));
      pos = valEnd + 1;
    }

    const children: XmlNode[] = [];
    while (pos < len) {
      if (source[pos] === '<') {
        if (source.startsWith('</', pos)) {
          pos += 2;
          const closeName = readName();
          skipWs();
          if (source[pos] !== '>') {
            throw new XmlParseError(`Expected '>' in closing tag </${closeName}>`, pos);
          }
          pos++;
          if (closeName !== name) {
            throw new XmlParseError(
              `Mismatched closing tag </${closeName}>, expected </${name}>`,
              pos,
            );
          }
          return { type: 'element', name, attrs, children };
        }
        if (source.startsWith('<!--', pos)) {
          children.push(readComment());
          continue;
        }
        if (source.startsWith('<![CDATA[', pos)) {
          children.push(readCdata());
          continue;
        }
        if (source.startsWith('<?', pos)) {
          children.push(readPI());
          continue;
        }
        children.push(readElement());
      } else {
        const textStart = pos;
        const nextLt = source.indexOf('<', pos);
        pos = nextLt === -1 ? len : nextLt;
        const raw = source.slice(textStart, pos);
        if (raw.trim().length > 0) {
          children.push({ type: 'text', value: decodeXmlEntities(raw) });
        }
      }
    }

    throw new XmlParseError(`Unclosed element <${name}>`, pos);
  }

  const prolog: XmlNode[] = [];
  let root: XmlElementNode | undefined;
  const epilog: XmlNode[] = [];

  while (pos < len) {
    skipWs();
    if (pos >= len) break;
    if (source.startsWith('<?', pos)) {
      const pi = readPI();
      (root ? epilog : prolog).push(pi);
    } else if (source.startsWith('<!--', pos)) {
      const comment = readComment();
      (root ? epilog : prolog).push(comment);
    } else if (source.startsWith('<!DOCTYPE', pos)) {
      skipDoctype();
    } else if (source[pos] === '<') {
      if (root) {
        throw new XmlParseError('Multiple root elements found', pos);
      }
      root = readElement();
    } else {
      throw new XmlParseError(`Unexpected character '${source[pos]}' outside root element`, pos);
    }
  }

  if (!root) {
    throw new XmlParseError('Empty XML document (no root element)', pos);
  }

  return { prolog, root, epilog };
}

function serializeNode(node: XmlNode): string {
  switch (node.type) {
    case 'pi':
      return node.data ? `<?${node.target} ${node.data}?>` : `<?${node.target}?>`;
    case 'comment':
      return `<!--${node.value}-->`;
    case 'cdata':
      return `<![CDATA[${node.value}]]>`;
    case 'text':
      return encodeXmlText(node.value);
    case 'element': {
      const attrParts: string[] = [];
      for (const [k, v] of Object.entries(node.attrs)) {
        attrParts.push(`${k}="${encodeXmlAttr(v)}"`);
      }
      const open = attrParts.length > 0 ? `<${node.name} ${attrParts.join(' ')}` : `<${node.name}`;
      if (node.children.length === 0) {
        return `${open}/>`;
      }
      const inner = node.children.map(serializeNode).join('');
      return `${open}>${inner}</${node.name}>`;
    }
  }
}

export function serializeXml(doc: XmlDocument): string {
  const parts: string[] = [];
  for (const node of doc.prolog) parts.push(serializeNode(node));
  parts.push(serializeNode(doc.root));
  for (const node of doc.epilog) parts.push(serializeNode(node));
  return parts.join('');
}

export function serializeXmlElement(el: XmlElementNode): string {
  return serializeNode(el);
}

export function cloneXmlElement(el: XmlElementNode): XmlElementNode {
  return {
    type: 'element',
    name: el.name,
    attrs: { ...el.attrs },
    children: el.children.map((child) =>
      child.type === 'element' ? cloneXmlElement(child) : { ...child },
    ),
  };
}

export function findChildElement(
  parent: XmlElementNode,
  name: string,
): XmlElementNode | undefined {
  for (const child of parent.children) {
    if (child.type === 'element' && child.name === name) {
      return child;
    }
  }
  return undefined;
}

export function findChildElements(parent: XmlElementNode, name?: string): XmlElementNode[] {
  const result: XmlElementNode[] = [];
  for (const child of parent.children) {
    if (child.type === 'element' && (!name || child.name === name)) {
      result.push(child);
    }
  }
  return result;
}

export function getElementText(el: XmlElementNode): string {
  let out = '';
  for (const child of el.children) {
    if (child.type === 'text' || child.type === 'cdata') {
      out += child.value;
    }
  }
  return out;
}
