import {
  CanvasSnapshot,
  GraphEdge,
  GraphNode,
  GraphPage,
  HITL_ICON_SVGS,
  inferNodeKindFromStyle,
  isHitlNodeKind,
  isHitlZoneKind,
  parseStyle,
} from '@qbotdraw/protocol';

/**
 * Headless, dependency-free SVG preview of one CanvasSnapshot page.
 *
 * Used by `export_canvas_image` when no live Draw.io export is available. It is
 * not a Draw.io renderer; it aims to be faithful enough for visual review:
 * style colours / dashes / basic shapes, HTML labels as wrapped plain text,
 * orthogonal edges honouring connection points, arrowheads, and a z-order that
 * keeps large container zones from hiding edges. Output is deterministic for
 * the same snapshot.
 */

type Style = Record<string, string>;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Point {
  x: number;
  y: number;
}

interface LabelLine {
  text: string;
  bold: boolean;
  italic: boolean;
  size: number;
  color: string;
}

interface PreparedNode {
  node: GraphNode;
  box: Box;
  style: Style;
  shape: string;
  isContainer: boolean;
}

interface PreparedEdge {
  edge: GraphEdge;
  style: Style;
  points: Point[];
}

const MARGIN = 20;
const JETTY = 20;
const FONT_FAMILY = "Helvetica, Arial, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif";
const EMPTY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200"><rect width="400" height="200" fill="#ffffff"/></svg>';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Rounds to 2 decimals and prints without trailing zeros (never "-0"). */
function n(v: number): string {
  const r = Math.round(v * 100) / 100;
  return String(r === 0 ? 0 : r);
}

function escapeXml(s: string): string {
  return s
    // Strip characters that are not allowed in XML 1.0 documents.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Returns a safe SVG colour, `'none'`, or undefined when the style gives none. */
function color(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (!v || v === 'default' || v === 'inherit') return undefined;
  if (v === 'none') return 'none';
  if (/^#[0-9a-fA-F]{3,8}$/.test(v) || /^[a-zA-Z]+$/.test(v)) return v;
  const rgb = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*[\d.]+\s*)?\)$/.exec(v);
  return rgb ? v.replace(/\s+/g, '') : undefined;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const v = Number(value);
  return Number.isFinite(v) ? v : fallback;
}

function isWide(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    c >= 0x1f300
  );
}

/** Width estimate: CJK / full-width ~1em, everything else ~0.55em. */
function textWidth(text: string, size: number, bold: boolean): number {
  let em = 0;
  for (const ch of text) em += isWide(ch) ? 1 : ch === ' ' ? 0.3 : 0.55;
  return em * size * (bold ? 1.06 : 1);
}

function dashArray(style: Style, strokeWidth: number): string | undefined {
  if (style.dashed !== '1') return undefined;
  const pattern = (style.dashPattern ?? '3 3')
    .split(/[\s,]+/)
    .map(Number)
    .filter((v) => Number.isFinite(v) && v >= 0);
  if (pattern.length === 0 || pattern.every((v) => v === 0)) return undefined;
  const scale = style.fixDash === '1' ? 1 : Math.max(1, strokeWidth);
  return pattern.map((v) => n(v * scale)).join(' ');
}

// ---------------------------------------------------------------------------
// HTML label -> plain text lines
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  rarr: '→',
  larr: '←',
  harr: '↔',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  copy: '©',
  reg: '®',
  times: '×',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      return code === 0xa0 ? ' ' : String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const HTML_FONT_SIZES: Record<string, number> = { '1': 10, '2': 13, '3': 16, '4': 18, '5': 24, '6': 32, '7': 48 };
const BLOCK_TAGS = new Set(['div', 'p', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'table', 'blockquote', 'pre', 'hr']);

interface RunState {
  name: string;
  bold?: boolean;
  italic?: boolean;
  size?: number;
  color?: string;
}

function parseInlineCss(css: string, into: RunState): void {
  for (const decl of css.split(';')) {
    const idx = decl.indexOf(':');
    if (idx === -1) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (prop === 'font-size') {
      const px = /^([\d.]+)\s*(px|pt)?$/i.exec(val);
      if (px) into.size = Number(px[1]) * (px[2]?.toLowerCase() === 'pt' ? 4 / 3 : 1);
    } else if (prop === 'color') {
      const c = color(val);
      if (c && c !== 'none') into.color = c;
    } else if (prop === 'font-weight') {
      into.bold = val === 'bold' || val === 'bolder' || Number(val) >= 600;
    } else if (prop === 'font-style') {
      into.italic = val === 'italic' || val === 'oblique';
    }
  }
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  if (!m) return undefined;
  return decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
}

/**
 * Converts a Draw.io label (HTML when `html=1` or when it visibly contains tags)
 * into plain-text lines carrying the formatting active at the start of each line.
 */
export function labelToLines(
  raw: string,
  isHtml: boolean,
  base: { size: number; color: string; bold: boolean; italic: boolean },
): LabelLine[] {
  const lines: LabelLine[] = [];
  if (!raw) return lines;

  if (!isHtml) {
    for (const text of raw.split(/\r?\n/)) {
      lines.push({ text, bold: base.bold, italic: base.italic, size: base.size, color: base.color });
    }
    return trimEmptyEdges(lines);
  }

  const stack: RunState[] = [];
  const current = () => {
    const s = { size: base.size, color: base.color, bold: base.bold, italic: base.italic };
    for (const st of stack) {
      if (st.size !== undefined) s.size = st.size;
      if (st.color !== undefined) s.color = st.color;
      if (st.bold !== undefined) s.bold = st.bold;
      if (st.italic !== undefined) s.italic = st.italic;
    }
    return s;
  };

  let line: LabelLine | undefined;
  const breakLine = (force: boolean) => {
    if (line) {
      line.text = line.text.replace(/\s+$/, '');
      lines.push(line);
      line = undefined;
    } else if (force) {
      const s = current();
      lines.push({ text: '', ...s });
    }
  };

  const tokens = raw.match(/<!--[\s\S]*?-->|<[^>]*>|[^<]+/g) ?? [];
  for (const tok of tokens) {
    if (tok.startsWith('<!--')) continue;
    if (tok.startsWith('<')) {
      const m = /^<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tok);
      if (!m) continue;
      const closing = Boolean(m[1]);
      const name = m[2]!.toLowerCase();
      if (name === 'br') {
        breakLine(true);
        continue;
      }
      if (BLOCK_TAGS.has(name)) breakLine(false);
      if (closing) {
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i]!.name === name) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      if (/\/\s*>$/.test(tok)) continue;
      const st: RunState = { name };
      if (name === 'b' || name === 'strong' || /^h[1-6]$/.test(name)) st.bold = true;
      if (name === 'i' || name === 'em') st.italic = true;
      if (name === 'font') {
        const c = color(attr(tok, 'color'));
        if (c && c !== 'none') st.color = c;
        const sz = attr(tok, 'size');
        if (sz && HTML_FONT_SIZES[sz]) st.size = HTML_FONT_SIZES[sz];
      }
      const css = attr(tok, 'style');
      if (css) parseInlineCss(css, st);
      stack.push(st);
      continue;
    }

    // Text run: collapse HTML whitespace, then decode entities (so &nbsp; survives).
    const segments = tok.split(/\r?\n/);
    segments.forEach((seg, idx) => {
      if (idx > 0) breakLine(true);
      const text = decodeEntities(seg.replace(/[ \t\f\r]+/g, ' '));
      if (!text) return;
      if (!line) {
        const trimmed = text.replace(/^ +/, '');
        if (!trimmed) return;
        line = { text: trimmed, ...current() };
      } else {
        line.text += text;
      }
    });
  }
  breakLine(false);
  return trimEmptyEdges(lines);
}

function trimEmptyEdges(lines: LabelLine[]): LabelLine[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.text.trim()) start++;
  while (end > start && !lines[end - 1]!.text.trim()) end--;
  return lines.slice(start, end);
}

function looksLikeHtml(label: string): boolean {
  return /<\s*\/?\s*(br|b|i|u|font|div|span|p|strong|em|sub|sup|h[1-6])\b/i.test(label) || /&(nbsp|lt|gt|amp|#\d+);/.test(label);
}

/** Greedy word wrap; CJK characters may break anywhere, Latin words stay whole when possible. */
function wrapLine(line: LabelLine, maxWidth: number): LabelLine[] {
  if (!Number.isFinite(maxWidth) || textWidth(line.text, line.size, line.bold) <= maxWidth) return [line];
  const tokens = line.text.match(/\s+|[^\sᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠]+|./gu) ?? [];
  const out: LabelLine[] = [];
  let cur = '';
  const push = () => {
    const t = cur.replace(/\s+$/, '');
    if (t) out.push({ ...line, text: t });
    cur = '';
  };
  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) {
      if (cur) cur += ' ';
      continue;
    }
    if (textWidth(cur + tok, line.size, line.bold) <= maxWidth) {
      cur += tok;
      continue;
    }
    if (cur.trim()) push();
    if (textWidth(tok, line.size, line.bold) <= maxWidth) {
      cur = tok;
      continue;
    }
    // Hard-break an over-long token.
    for (const ch of tok) {
      if (cur && textWidth(cur + ch, line.size, line.bold) > maxWidth) push();
      cur += ch;
    }
  }
  push();
  return out.length > 0 ? out : [line];
}

function ellipsize(line: LabelLine, maxWidth: number): LabelLine {
  let chars = Array.from(line.text);
  while (chars.length > 0 && textWidth(chars.join('') + '…', line.size, line.bold) > maxWidth) {
    chars = chars.slice(0, -1);
  }
  return { ...line, text: chars.join('').replace(/\s+$/, '') + '…' };
}

const lineHeight = (l: LabelLine) => l.size * 1.2;

interface TextLayout {
  lines: LabelLine[];
  anchor: 'start' | 'middle' | 'end';
  x: number;
  top: number;
}

function layoutText(
  lines: LabelLine[],
  box: Box,
  align: string,
  vAlign: string,
  clip: boolean,
): TextLayout {
  const wrapped = lines.flatMap((l) => (l.text ? wrapLine(l, Math.max(box.w, 8)) : [l]));
  let kept = wrapped;
  if (clip) {
    let used = 0;
    let count = 0;
    for (const l of wrapped) {
      if (count > 0 && used + lineHeight(l) > box.h + 0.5) break;
      used += lineHeight(l);
      count++;
    }
    if (count < wrapped.length) {
      kept = wrapped.slice(0, count);
      kept[count - 1] = ellipsize(kept[count - 1]!, Math.max(box.w, 8));
    }
  }
  const total = kept.reduce((acc, l) => acc + lineHeight(l), 0);
  const top =
    vAlign === 'top' ? box.y : vAlign === 'bottom' ? box.y + box.h - total : box.y + (box.h - total) / 2;
  const anchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
  const x = anchor === 'start' ? box.x : anchor === 'end' ? box.x + box.w : box.x + box.w / 2;
  return { lines: kept, anchor, x, top };
}

function renderText(layout: TextLayout, defaults: { size: number; color: string }): string {
  if (layout.lines.length === 0) return '';
  const parts: string[] = [];
  parts.push(
    `<text x="${n(layout.x)}" text-anchor="${layout.anchor}" font-size="${n(defaults.size)}" fill="${escapeXml(defaults.color)}">`,
  );
  let y = layout.top;
  for (const l of layout.lines) {
    const baseline = y + l.size * 0.95;
    y += lineHeight(l);
    if (!l.text) continue;
    let attrs = `x="${n(layout.x)}" y="${n(baseline)}"`;
    if (l.size !== defaults.size) attrs += ` font-size="${n(l.size)}"`;
    if (l.color !== defaults.color) attrs += ` fill="${escapeXml(l.color)}"`;
    if (l.bold) attrs += ' font-weight="bold"';
    if (l.italic) attrs += ' font-style="italic"';
    parts.push(`<tspan ${attrs}>${escapeXml(l.text)}</tspan>`);
  }
  parts.push('</text>');
  return parts.join('');
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

const KNOWN_SHAPES = [
  'ellipse',
  'rhombus',
  'text',
  'swimlane',
  'cylinder3',
  'cylinder',
  'note',
  'group',
  'image',
  'triangle',
  'hexagon',
  'parallelogram',
  'step',
  'card',
  'process',
  'label',
];

function shapeOf(style: Style): string {
  if (style.shape) return style.shape;
  for (const s of KNOWN_SHAPES) if (style[s] === '') return s;
  return 'rect';
}

function absoluteBoxes(page: GraphPage): Map<string, Box> {
  const byId = new Map(page.nodes.map((nd) => [nd.id, nd]));
  const cache = new Map<string, Box>();
  const resolve = (node: GraphNode, depth: number): Box => {
    const cached = cache.get(node.id);
    if (cached) return cached;
    const g = node.geometry ?? { x: 0, y: 0, width: 120, height: 60 };
    let box: Box = { x: g.x, y: g.y, w: Math.max(0, g.width), h: Math.max(0, g.height) };
    // Children of a vertex (groups / containers) store geometry relative to the parent.
    const parent = node.parentId !== node.id ? byId.get(node.parentId) : undefined;
    if (parent && depth < 32) {
      const pb = resolve(parent, depth + 1);
      box = { ...box, x: box.x + pb.x, y: box.y + pb.y };
    }
    cache.set(node.id, box);
    return box;
  };
  for (const nd of page.nodes) resolve(nd, 0);
  return cache;
}

function contains(a: Box, b: Box): boolean {
  return (
    a.x <= b.x && a.y <= b.y && a.x + a.w >= b.x + b.w && a.y + a.h >= b.y + b.h && a.w * a.h > b.w * b.h
  );
}

function nodeColors(p: PreparedNode): { fill: string; stroke: string; font: string } {
  const { node, style, shape } = p;
  const transparent = shape === 'text' || shape === 'group' || style.text === '';
  const semanticFill = node.isProposal
    ? '#f5f3ff'
    : node.isHumanAnnotation
      ? '#fef3c7'
      : node.isReviewNote
        ? '#fff7ed'
        : undefined;
  const semanticStroke = node.isProposal
    ? '#7c3aed'
    : node.isHumanAnnotation
      ? '#d97706'
      : node.isReviewNote
        ? '#ea580c'
        : undefined;
  return {
    fill: color(style.fillColor) ?? semanticFill ?? (transparent ? 'none' : '#ffffff'),
    stroke: color(style.strokeColor) ?? semanticStroke ?? (transparent ? 'none' : '#000000'),
    font: color(style.fontColor) ?? '#000000',
  };
}

function renderNodeShape(p: PreparedNode): string {
  const { box, style, shape } = p;
  const { fill, stroke } = nodeColors(p);
  if (fill === 'none' && stroke === 'none') return '';
  const sw = Math.max(0, num(style.strokeWidth, 1));
  const dashed = dashArray(
    p.node.isProposal && style.dashed === undefined ? { ...style, dashed: '1', dashPattern: '6 4' } : style,
    sw,
  );
  let common = `fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}"`;
  if (stroke !== 'none') common += ` stroke-width="${n(sw)}"`;
  if (dashed && stroke !== 'none') common += ` stroke-dasharray="${dashed}"`;
  const opacity = num(style.opacity, 100);
  if (opacity < 100) common += ` opacity="${n(Math.max(0, opacity) / 100)}"`;
  const { x, y, w, h } = box;
  const id = ` data-id="${escapeXml(p.node.id)}"`;

  switch (shape) {
    case 'ellipse':
      return `<ellipse${id} cx="${n(x + w / 2)}" cy="${n(y + h / 2)}" rx="${n(w / 2)}" ry="${n(h / 2)}" ${common}/>`;
    case 'rhombus':
      return `<path${id} d="M${n(x + w / 2)} ${n(y)}L${n(x + w)} ${n(y + h / 2)}L${n(x + w / 2)} ${n(y + h)}L${n(x)} ${n(y + h / 2)}Z" ${common}/>`;
    case 'triangle':
      return `<path${id} d="M${n(x)} ${n(y)}L${n(x + w)} ${n(y + h / 2)}L${n(x)} ${n(y + h)}Z" ${common}/>`;
    case 'hexagon': {
      const s = Math.min(w / 4, num(style.size, w / 4));
      return `<path${id} d="M${n(x + s)} ${n(y)}H${n(x + w - s)}L${n(x + w)} ${n(y + h / 2)}L${n(x + w - s)} ${n(y + h)}H${n(x + s)}L${n(x)} ${n(y + h / 2)}Z" ${common}/>`;
    }
    case 'parallelogram': {
      const s = Math.max(0, Math.min(w / 3, num(style.size, 18)));
      return `<path${id} d="M${n(x + s)} ${n(y)}H${n(x + w)}L${n(x + w - s)} ${n(y + h)}H${n(x)}Z" ${common}/>`;
    }
    case 'step': {
      const s = Math.max(0, Math.min(w / 3, num(style.size, 16)));
      return `<path${id} d="M${n(x)} ${n(y)}H${n(x + w - s)}L${n(x + w)} ${n(y + h / 2)}L${n(x + w - s)} ${n(y + h)}H${n(x)}L${n(x + s)} ${n(y + h / 2)}Z" ${common}/>`;
    }
    case 'card': {
      const s = Math.max(0, Math.min(w / 2, h / 2, num(style.size, 16)));
      return `<path${id} d="M${n(x + s)} ${n(y)}H${n(x + w)}V${n(y + h)}H${n(x)}V${n(y + s)}Z" ${common}/>`;
    }
    case 'process': {
      const s = Math.max(4, Math.min(w / 4, num(style.size, 14)));
      let rx = 0;
      if (style.rounded === '1') {
        rx =
          style.absoluteArcSize === '1'
            ? num(style.arcSize, 12) / 2
            : (Math.min(w, h) * num(style.arcSize, 12)) / 100;
        rx = Math.min(rx, w / 2, h / 2);
      }
      const noFill = common.replace(/fill="[^"]*"/, 'fill="none"');
      return `<g${id}><rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"${rx > 0 ? ` rx="${n(rx)}"` : ''} ${common}/><path d="M${n(x + s)} ${n(y)}V${n(y + h)}M${n(x + w - s)} ${n(y)}V${n(y + h)}" ${noFill}/></g>`;
    }
    case 'cylinder':
    case 'cylinder3': {
      const dy = Math.min(h / 2, num(style.size, 15));
      const rx = w / 2;
      const body = `M${n(x)} ${n(y + dy)}A${n(rx)} ${n(dy)} 0 0 1 ${n(x + w)} ${n(y + dy)}V${n(y + h - dy)}A${n(rx)} ${n(dy)} 0 0 1 ${n(x)} ${n(y + h - dy)}Z`;
      const rim = `M${n(x)} ${n(y + dy)}A${n(rx)} ${n(dy)} 0 0 0 ${n(x + w)} ${n(y + dy)}`;
      return `<g${id}><path d="${body}" ${common}/><path d="${rim}" ${common.replace(/fill="[^"]*"/, 'fill="none"')}/></g>`;
    }
    case 'note': {
      const s = Math.min(w, h, num(style.size, 30));
      const outline = `M${n(x)} ${n(y)}H${n(x + w - s)}L${n(x + w)} ${n(y + s)}V${n(y + h)}H${n(x)}Z`;
      const fold = `M${n(x + w - s)} ${n(y)}V${n(y + s)}H${n(x + w)}`;
      return `<g${id}><path d="${outline}" ${common}/><path d="${fold}" ${common.replace(/fill="[^"]*"/, 'fill="none"')}/></g>`;
    }
    case 'swimlane': {
      const horizontal = style.horizontal === '0';
      if (horizontal) {
        const start = Math.min(w, num(style.startSize, 32));
        return `<g${id}><rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" ${common}/><path d="M${n(x + start)} ${n(y)}V${n(y + h)}" ${common.replace(/fill="[^"]*"/, 'fill="none"')}/></g>`;
      }
      const start = Math.min(h, num(style.startSize, 23));
      return `<g${id}><rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" ${common}/><path d="M${n(x)} ${n(y + start)}H${n(x + w)}" ${common.replace(/fill="[^"]*"/, 'fill="none"')}/></g>`;
    }
    default: {
      let rx = 0;
      if (style.rounded === '1') {
        rx =
          style.absoluteArcSize === '1'
            ? num(style.arcSize, 20) / 2
            : (Math.min(w, h) * num(style.arcSize, 15)) / 100;
        rx = Math.min(rx, w / 2, h / 2);
      }
      return `<rect${id} x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"${rx > 0 ? ` rx="${n(rx)}"` : ''} ${common}/>`;
    }
  }
}

interface HitlBadgeMetrics {
  framed: boolean;
  badgeX: number;
  badgeY: number;
  badgeWidth: number;
  badgeHeight: number;
  iconX: number;
  iconY: number;
  iconSize: number;
}

function hitlBadgeMetrics(p: PreparedNode): HitlBadgeMetrics {
  const { box, style, shape } = p;
  if (shape === 'label') {
    const iconSize = Math.max(1, num(style.imageWidth, 22));
    const badgeWidth = iconSize + 6;
    const badgeHeight = iconSize + 6;
    const badgeX = box.x + 7;
    const badgeY = box.y + (box.h - badgeHeight) / 2;
    return {
      framed: true,
      badgeX,
      badgeY,
      badgeWidth,
      badgeHeight,
      iconX: badgeX + 3,
      iconY: badgeY + 3,
      iconSize,
    };
  }

  const iconSize = 18;
  const leftOffset =
    shape === 'process' || shape === 'hexagon' || shape === 'parallelogram' || shape === 'step'
      ? 20
      : shape === 'ellipse' || shape === 'card'
        ? 16
        : 10;
  const iconX = box.x + leftOffset;
  let iconY = box.y + (box.h - iconSize) / 2;
  if (shape === 'cylinder' || shape === 'cylinder3') {
    const dy = Math.min(box.h / 2, num(style.size, 12));
    const bodyTop = box.y + dy * 1.8;
    const bodyH = box.h - dy * 2.2;
    iconY = bodyTop + Math.max(0, (bodyH - iconSize) / 2);
  }
  return {
    framed: false,
    badgeX: iconX,
    badgeY: iconY,
    badgeWidth: iconSize,
    badgeHeight: iconSize,
    iconX,
    iconY,
    iconSize,
  };
}

function renderNodeLabel(p: PreparedNode): string {
  const { node, style, shape } = p;
  if (!node.label) return '';
  const { font } = nodeColors(p);
  const size = Math.max(1, num(style.fontSize, 12));
  const fontStyle = num(style.fontStyle, 0);
  const isHtml = style.html === '1' || looksLikeHtml(node.label);
  const lines = labelToLines(node.label, isHtml, {
    size,
    color: font,
    bold: (fontStyle & 1) === 1,
    italic: (fontStyle & 2) === 2,
  });
  if (lines.length === 0) return '';

  const spacing = num(style.spacing, 2);
  let { x, y, w, h } = p.box;
  if ((shape === 'cylinder' || shape === 'cylinder3') && style.boundedLbl === '1') {
    const dy = Math.min(h / 2, num(style.size, 15));
    y += dy * 2;
    h -= dy * 3;
  }
  if (shape === 'swimlane') {
    if (style.horizontal === '0') {
      const stripW = Math.min(w, num(style.startSize, 32));
      const cx = x + stripW / 2;
      const cy = y + h / 2;
      const rotBox: Box = {
        x: cx - Math.max(12, h - 16) / 2,
        y: cy - Math.max(12, stripW - 4) / 2,
        w: Math.max(12, h - 16),
        h: Math.max(12, stripW - 4),
      };
      const rotLayout = layoutText(lines, rotBox, 'center', 'middle', true);
      const rendered = renderText(rotLayout, { size, color: font });
      return rendered ? `<g transform="rotate(-90 ${n(cx)} ${n(cy)})">${rendered}</g>` : '';
    }
    h = Math.min(h, num(style.startSize, 23));
  }
  const kind = inferNodeKindFromStyle(node.style);
  let iconClearance = 0;
  if (isHitlNodeKind(kind)) {
    const m = hitlBadgeMetrics(p);
    iconClearance = m.iconX + m.iconSize - p.box.x + 6;
  }
  const left = Math.max(spacing + num(style.spacingLeft, 0) + 2, iconClearance);
  const right = spacing + num(style.spacingRight, 0) + 2;
  const top = spacing + num(style.spacingTop, 0);
  const bottom = spacing + num(style.spacingBottom, 0);
  const inner: Box = { x: x + left, y: y + top, w: Math.max(12, w - left - right), h: Math.max(12, h - top - bottom) };
  const vAlign = shape === 'swimlane' ? 'middle' : style.verticalAlign ?? 'middle';
  const layout = layoutText(lines, inner, style.align ?? 'center', vAlign, true);
  return renderText(layout, { size, color: font });
}

function renderHitlBadge(p: PreparedNode, kind: keyof typeof HITL_ICON_SVGS): string {
  const { style } = p;
  const m = hitlBadgeMetrics(p);
  const stroke = color(style.strokeColor) ?? '#475569';
  const fill = color(style.fillColor) ?? '#ffffff';
  const icon = HITL_ICON_SVGS[kind]
    .replace(
      '<svg ',
      `<svg data-icon-kind="${kind}" x="${n(m.iconX)}" y="${n(m.iconY)}" width="${n(m.iconSize)}" height="${n(m.iconSize)}" `,
    )
    .replace(' width="24" height="24"', '');
  if (!m.framed) {
    return `<g class="hitl-badge">${icon}</g>`;
  }
  return (
    `<g class="hitl-badge">` +
    `<rect x="${n(m.badgeX)}" y="${n(m.badgeY)}" width="${n(m.badgeWidth)}" height="${n(m.badgeHeight)}" rx="7" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="1"/>` +
    `<path d="M${n(m.badgeX + 1.5)} ${n(m.badgeY + 7)}V${n(m.badgeY + m.badgeHeight - 7)}" stroke="${escapeXml(stroke)}" stroke-width="3" stroke-linecap="round"/>` +
    icon +
    '</g>'
  );
}

function renderNode(p: PreparedNode): string {
  const kind = inferNodeKindFromStyle(p.node.style);
  if (!isHitlNodeKind(kind)) return renderNodeShape(p) + renderNodeLabel(p);
  return (
    `<g data-kind="${kind}" data-id="${escapeXml(p.node.id)}" class="hitl-node">` +
    renderNodeShape(p) +
    renderHitlBadge(p, kind) +
    renderNodeLabel(p) +
    '</g>'
  );
}

// ---------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------

interface Endpoint {
  p: Point;
  /** Outward normal of the side the point sits on. */
  d: Point;
}

const center = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

function sideNormal(fx: number, fy: number, toward: Point, box: Box): Point {
  const dl = fx;
  const dr = 1 - fx;
  const dt = fy;
  const db = 1 - fy;
  const min = Math.min(dl, dr, dt, db);
  if (min > 0.05) {
    // Interior connection point: pick the side facing the other end.
    const c = center(box);
    const vx = toward.x - c.x;
    const vy = toward.y - c.y;
    return Math.abs(vx) * box.h >= Math.abs(vy) * box.w
      ? { x: Math.sign(vx) || 1, y: 0 }
      : { x: 0, y: Math.sign(vy) || 1 };
  }
  if (dl === min) return { x: -1, y: 0 };
  if (dr === min) return { x: 1, y: 0 };
  if (dt === min) return { x: 0, y: -1 };
  return { x: 0, y: 1 };
}

function constrained(box: Box, fx: string | undefined, fy: string | undefined, toward: Point): Endpoint | undefined {
  if (fx === undefined || fy === undefined) return undefined;
  const x = Number(fx);
  const y = Number(fy);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const p = { x: box.x + x * box.w, y: box.y + y * box.h };
  return { p, d: sideNormal(x, y, toward, box) };
}

/** Border point of `box` (rect / ellipse / rhombus perimeter) along the ray toward `toward`. */
function perimeterPoint(box: Box, shape: string, toward: Point): Endpoint {
  const c = center(box);
  let vx = toward.x - c.x;
  let vy = toward.y - c.y;
  if (vx === 0 && vy === 0) vx = 1;
  const hw = Math.max(box.w / 2, 0.01);
  const hh = Math.max(box.h / 2, 0.01);
  let t: number;
  if (shape === 'ellipse') {
    t = 1 / Math.sqrt((vx * vx) / (hw * hw) + (vy * vy) / (hh * hh));
  } else if (shape === 'rhombus') {
    t = 1 / (Math.abs(vx) / hw + Math.abs(vy) / hh);
  } else {
    t = Math.min(vx === 0 ? Infinity : hw / Math.abs(vx), vy === 0 ? Infinity : hh / Math.abs(vy));
  }
  const p = { x: c.x + vx * t, y: c.y + vy * t };
  const d =
    Math.abs(vx) * box.h >= Math.abs(vy) * box.w ? { x: Math.sign(vx) || 1, y: 0 } : { x: 0, y: Math.sign(vy) || 1 };
  return { p, d };
}

/** Side midpoint facing `toward`, sliding along the side to stay straight when aligned. */
function orthogonalSidePoint(box: Box, toward: Point): Endpoint {
  const c = center(box);
  const vx = toward.x - c.x;
  const vy = toward.y - c.y;
  const inset = Math.min(10, box.w / 4, box.h / 4);
  if (Math.abs(vx) * box.h >= Math.abs(vy) * box.w) {
    const sx = Math.sign(vx) || 1;
    const y = toward.y > box.y + inset && toward.y < box.y + box.h - inset ? toward.y : c.y;
    return { p: { x: sx > 0 ? box.x + box.w : box.x, y }, d: { x: sx, y: 0 } };
  }
  const sy = Math.sign(vy) || 1;
  const x = toward.x > box.x + inset && toward.x < box.x + box.w - inset ? toward.x : c.x;
  return { p: { x, y: sy > 0 ? box.y + box.h : box.y }, d: { x: 0, y: sy } };
}

function orthogonalRoute(a: Endpoint, b: Endpoint): Point[] {
  const p1 = a.p;
  const p2 = b.p;
  const d1 = a.d;
  const d2 = b.d;
  const h1 = d1.y === 0;
  const h2 = d2.y === 0;

  if (h1 && h2) {
    if (d1.x === -d2.x && (p2.x - p1.x) * d1.x > 0) {
      const mx = (p1.x + p2.x) / 2;
      return [p1, { x: mx, y: p1.y }, { x: mx, y: p2.y }, p2];
    }
    if (d1.x === d2.x) {
      const ex = d1.x > 0 ? Math.max(p1.x, p2.x) + JETTY : Math.min(p1.x, p2.x) - JETTY;
      return [p1, { x: ex, y: p1.y }, { x: ex, y: p2.y }, p2];
    }
    const my = (p1.y + p2.y) / 2;
    const ax = p1.x + d1.x * JETTY;
    const bx = p2.x + d2.x * JETTY;
    return [p1, { x: ax, y: p1.y }, { x: ax, y: my }, { x: bx, y: my }, { x: bx, y: p2.y }, p2];
  }
  if (!h1 && !h2) {
    if (d1.y === -d2.y && (p2.y - p1.y) * d1.y > 0) {
      const my = (p1.y + p2.y) / 2;
      return [p1, { x: p1.x, y: my }, { x: p2.x, y: my }, p2];
    }
    if (d1.y === d2.y) {
      const ey = d1.y > 0 ? Math.max(p1.y, p2.y) + JETTY : Math.min(p1.y, p2.y) - JETTY;
      return [p1, { x: p1.x, y: ey }, { x: p2.x, y: ey }, p2];
    }
    const mx = (p1.x + p2.x) / 2;
    const ay = p1.y + d1.y * JETTY;
    const by = p2.y + d2.y * JETTY;
    return [p1, { x: p1.x, y: ay }, { x: mx, y: ay }, { x: mx, y: by }, { x: p2.x, y: by }, p2];
  }
  if (h1) {
    const c = { x: p2.x, y: p1.y };
    if ((c.x - p1.x) * d1.x > 0 && (c.y - p2.y) * d2.y > 0) return [p1, c, p2];
    const ax = p1.x + d1.x * JETTY;
    const by = p2.y + d2.y * JETTY;
    return [p1, { x: ax, y: p1.y }, { x: ax, y: by }, { x: p2.x, y: by }, p2];
  }
  const c = { x: p1.x, y: p2.y };
  if ((c.y - p1.y) * d1.y > 0 && (c.x - p2.x) * d2.x > 0) return [p1, c, p2];
  const ay = p1.y + d1.y * JETTY;
  const bx = p2.x + d2.x * JETTY;
  return [p1, { x: p1.x, y: ay }, { x: bx, y: ay }, { x: bx, y: p2.y }, p2];
}

function simplify(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    out.push(p);
  }
  for (let i = out.length - 2; i >= 1; i--) {
    const a = out[i - 1]!;
    const b = out[i]!;
    const c = out[i + 1]!;
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
    if (Math.abs(cross) < 0.01 && dot >= 0) out.splice(i, 1);
  }
  return out;
}

function routeEdge(src: PreparedNode, tgt: PreparedNode, style: Style): Point[] {
  const sc = center(src.box);
  const tc = center(tgt.box);
  const orthogonal = /orthogonal|elbow/i.test(style.edgeStyle ?? '');

  if (src === tgt) {
    const b = src.box;
    const r = b.x + b.w;
    const y1 = b.y + b.h * 0.35;
    const y2 = b.y + b.h * 0.65;
    return [
      { x: r, y: y1 },
      { x: r + JETTY, y: y1 },
      { x: r + JETTY, y: y2 },
      { x: r, y: y2 },
    ];
  }

  let a = constrained(src.box, style.exitX, style.exitY, tc);
  let b = constrained(tgt.box, style.entryX, style.entryY, a?.p ?? sc);

  if (orthogonal) {
    if (!a && !b) {
      // Overlapping projections -> straight segment through the shared span.
      const ox1 = Math.max(src.box.x, tgt.box.x);
      const ox2 = Math.min(src.box.x + src.box.w, tgt.box.x + tgt.box.w);
      const oy1 = Math.max(src.box.y, tgt.box.y);
      const oy2 = Math.min(src.box.y + src.box.h, tgt.box.y + tgt.box.h);
      if (ox2 - ox1 > 1 && (tgt.box.y >= src.box.y + src.box.h || src.box.y >= tgt.box.y + tgt.box.h)) {
        const x = (ox1 + ox2) / 2;
        const down = tgt.box.y >= src.box.y + src.box.h;
        return [
          { x, y: down ? src.box.y + src.box.h : src.box.y },
          { x, y: down ? tgt.box.y : tgt.box.y + tgt.box.h },
        ];
      }
      if (oy2 - oy1 > 1 && (tgt.box.x >= src.box.x + src.box.w || src.box.x >= tgt.box.x + tgt.box.w)) {
        const y = (oy1 + oy2) / 2;
        const right = tgt.box.x >= src.box.x + src.box.w;
        return [
          { x: right ? src.box.x + src.box.w : src.box.x, y },
          { x: right ? tgt.box.x : tgt.box.x + tgt.box.w, y },
        ];
      }
    }
    a = a ?? orthogonalSidePoint(src.box, b?.p ?? tc);
    b = b ?? orthogonalSidePoint(tgt.box, a.p);
    return simplify(orthogonalRoute(a, b));
  }

  a = a ?? perimeterPoint(src.box, src.shape, b?.p ?? tc);
  b = b ?? perimeterPoint(tgt.box, tgt.shape, a.p);
  return simplify([a.p, b.p]);
}

function edgeColor(edge: GraphEdge, style: Style): string {
  const c = color(style.strokeColor);
  if (c) return c;
  if (edge.isProposal) return '#7c3aed';
  if (edge.isHumanConnector) return '#d97706';
  if (edge.isReviewConnector) return '#ea580c';
  return '#000000';
}

interface MarkerSpec {
  id: string;
  svg: string;
}

function markerFor(
  kind: string | undefined,
  filled: boolean,
  stroke: string,
  sw: number,
  atStart: boolean,
  registry: Map<string, MarkerSpec>,
): string | undefined {
  const type = (kind ?? '').trim();
  if (!type || type === 'none') return undefined;
  const base = /^oval/.test(type)
    ? 'oval'
    : /^diamond/.test(type)
      ? 'diamond'
      : /^open/.test(type)
        ? 'open'
        : /^block/.test(type)
          ? 'block'
          : 'classic';
  const size = base === 'oval' ? Math.round(6 + sw * 1.5) : Math.round(8 + sw * 2);
  const fill = base === 'open' ? 'none' : filled ? stroke : '#ffffff';
  const key = `${base}|${atStart ? 's' : 'e'}|${stroke}|${size}|${fill}`;
  const existing = registry.get(key);
  if (existing) return existing.id;
  const id = `m${registry.size}`;

  // Arrow points along +x in marker space with its tip at x=10 (end) or x=0 (start).
  const tipX = atStart ? 0 : 10;
  const backX = atStart ? 10 : 0;
  const notchX = atStart ? 7 : 3;
  let shape: string;
  let refX = tipX;
  switch (base) {
    case 'oval':
      shape = '<circle cx="5" cy="5" r="4"/>';
      refX = 5;
      break;
    case 'diamond':
      shape = '<path d="M0 5L5 1L10 5L5 9Z"/>';
      break;
    case 'open':
      shape = `<path d="M${backX} 1L${tipX} 5L${backX} 9"/>`;
      break;
    case 'block':
      shape = `<path d="M${backX} 1L${tipX} 5L${backX} 9Z"/>`;
      break;
    default:
      shape = `<path d="M${backX} 1L${tipX} 5L${backX} 9L${notchX} 5Z"/>`;
  }
  const svg =
    `<marker id="${id}" viewBox="0 0 10 10" refX="${refX}" refY="5" markerWidth="${size}" markerHeight="${size}" markerUnits="userSpaceOnUse" orient="auto">` +
    `<g fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="1" stroke-linejoin="round">${shape}</g></marker>`;
  registry.set(key, { id, svg });
  return id;
}

function renderEdgePath(p: PreparedEdge, markers: Map<string, MarkerSpec>): string {
  const { edge, style, points } = p;
  const stroke = edgeColor(edge, style);
  if (stroke === 'none' || points.length < 2) return '';
  const sw = Math.max(0.5, num(style.strokeWidth, 1));
  const dashStyle =
    (edge.isProposal || edge.isReviewConnector) && style.dashed === undefined
      ? { ...style, dashed: '1', dashPattern: '6 4', fixDash: '1' }
      : style;
  const dash = dashArray(dashStyle, sw);
  const end = markerFor(style.endArrow ?? 'classic', style.endFill !== '0', stroke, sw, false, markers);
  const start = markerFor(style.startArrow, style.startFill !== '0', stroke, sw, true, markers);
  const d = points.map((pt, i) => `${i === 0 ? 'M' : 'L'}${n(pt.x)} ${n(pt.y)}`).join('');
  let attrs = `d="${d}" stroke="${escapeXml(stroke)}" stroke-width="${n(sw)}"`;
  if (dash) attrs += ` stroke-dasharray="${dash}"`;
  if (start) attrs += ` marker-start="url(#${start})"`;
  if (end) attrs += ` marker-end="url(#${end})"`;
  return `<path data-id="${escapeXml(edge.id)}" ${attrs}/>`;
}

function polylineMidpoint(points: Point[]): Point {
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const l = Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
    lengths.push(l);
    total += l;
  }
  let remaining = total / 2;
  for (let i = 1; i < points.length; i++) {
    const l = lengths[i - 1]!;
    if (remaining <= l && l > 0) {
      const t = remaining / l;
      return {
        x: points[i - 1]!.x + (points[i]!.x - points[i - 1]!.x) * t,
        y: points[i - 1]!.y + (points[i]!.y - points[i - 1]!.y) * t,
      };
    }
    remaining -= l;
  }
  return points[0] ?? { x: 0, y: 0 };
}

interface EdgeLabel {
  svg: string;
  box: Box;
}

function layoutEdgeLabel(p: PreparedEdge): EdgeLabel | undefined {
  const { edge, style, points } = p;
  if (!edge.label || points.length < 2) return undefined;
  const size = Math.max(1, num(style.fontSize, 11));
  const font = color(style.fontColor) ?? '#334155';
  const isHtml = style.html === '1' || looksLikeHtml(edge.label);
  const fontStyle = num(style.fontStyle, 0);
  const lines = labelToLines(edge.label, isHtml, {
    size,
    color: font === 'none' ? '#334155' : font,
    bold: (fontStyle & 1) === 1,
    italic: (fontStyle & 2) === 2,
  }).flatMap((l) => (l.text ? wrapLine(l, 220) : [l]));
  if (lines.length === 0) return undefined;
  const width = Math.max(...lines.map((l) => textWidth(l.text, l.size, l.bold)));
  const height = lines.reduce((acc, l) => acc + lineHeight(l), 0);
  const mid = polylineMidpoint(points);
  const textBox: Box = { x: mid.x - width / 2, y: mid.y - height / 2, w: width, h: height };
  const pad = 3;
  const bg = color(style.labelBackgroundColor);
  const backing = bg && bg !== 'none' ? bg : '#ffffff';
  const box: Box = { x: textBox.x - pad, y: textBox.y - pad / 2, w: width + pad * 2, h: height + pad };
  const layout = layoutText(lines, textBox, 'center', 'middle', false);
  const svg =
    `<rect x="${n(box.x)}" y="${n(box.y)}" width="${n(box.w)}" height="${n(box.h)}" rx="2" fill="${escapeXml(backing)}" fill-opacity="0.92"/>` +
    renderText(layout, { size, color: lines[0]!.color });
  return { svg, box };
}

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Nudges edge labels downward so they do not sit on top of earlier ones. */
function placeEdgeLabels(labels: EdgeLabel[]): EdgeLabel[] {
  const placed: EdgeLabel[] = [];
  for (const label of labels) {
    let dy = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
      const box = { ...label.box, y: label.box.y + dy };
      const hit = placed.find((p) => overlaps(p.box, box));
      if (!hit) break;
      dy = hit.box.y + hit.box.h + 1 - label.box.y;
    }
    placed.push(
      dy === 0
        ? label
        : {
            svg: `<g transform="translate(0 ${n(dy)})">${label.svg}</g>`,
            box: { ...label.box, y: label.box.y + dy },
          },
    );
  }
  return placed;
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

/**
 * Renders the given page (default: the snapshot's active page) to a static SVG.
 * Hidden layers are excluded; edges with unknown endpoints are skipped.
 */
export function renderFallbackSvg(snapshot: CanvasSnapshot, pageId?: string): string {
  const targetPageId = pageId ?? snapshot.activePageId;
  const page = snapshot.pages.find((p) => p.id === targetPageId) ?? snapshot.pages[0];
  if (!page) return EMPTY_SVG;

  const visibleLayers = new Set(page.layers.filter((l) => l.visible).map((l) => l.id));
  const boxes = absoluteBoxes(page);
  const nodes: PreparedNode[] = page.nodes
    .filter((nd) => visibleLayers.has(nd.layerId))
    .map((node) => {
      const style = parseStyle(node.style);
      return { node, box: boxes.get(node.id)!, style, shape: shapeOf(style), isContainer: false };
    });
  if (nodes.length === 0) return EMPTY_SVG;

  for (const a of nodes) {
    const kind = inferNodeKindFromStyle(a.node.style);
    a.isContainer =
      isHitlZoneKind(kind) ||
      a.shape === 'swimlane' ||
      a.style.container === '1' ||
      (!isHitlNodeKind(kind) && nodes.some((b) => b !== a && contains(a.box, b.box)));
  }
  const byId = new Map(nodes.map((p) => [p.node.id, p]));

  const edges: PreparedEdge[] = [];
  for (const edge of page.edges) {
    if (!visibleLayers.has(edge.layerId)) continue;
    const src = byId.get(edge.source);
    const tgt = byId.get(edge.target);
    if (!src || !tgt) continue;
    const style = parseStyle(edge.style);
    edges.push({ edge, style, points: routeEdge(src, tgt, style) });
  }

  const markers = new Map<string, MarkerSpec>();
  const edgePaths = edges.map((e) => renderEdgePath(e, markers)).filter(Boolean);
  const edgeLabels = placeEdgeLabels(
    edges.map(layoutEdgeLabel).filter((l): l is EdgeLabel => Boolean(l)),
  );

  // Bounding box over nodes, edge routes and edge labels.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const grow = (b: Box) => {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  };
  for (const p of nodes) grow(p.box);
  for (const e of edges) for (const pt of e.points) grow({ x: pt.x, y: pt.y, w: 0, h: 0 });
  for (const l of edgeLabels) grow(l.box);
  const vx = Math.floor(minX - MARGIN);
  const vy = Math.floor(minY - MARGIN);
  const width = Math.max(1, Math.ceil(maxX + MARGIN) - vx);
  const height = Math.max(1, Math.ceil(maxY + MARGIN) - vy);

  // Z-order: containers (largest first) -> edges -> container titles + other nodes -> edge labels.
  const containers = nodes
    .filter((p) => p.isContainer)
    .map((p, idx) => ({ p, idx }))
    .sort((a, b) => b.p.box.w * b.p.box.h - a.p.box.w * a.p.box.h || a.idx - b.idx)
    .map((x) => x.p);
  const others = nodes.filter((p) => !p.isContainer);

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${vx} ${vy} ${width} ${height}">`,
  );
  if (markers.size > 0) {
    out.push(`<defs>${Array.from(markers.values()).map((m) => m.svg).join('')}</defs>`);
  }
  out.push(`<rect x="${vx}" y="${vy}" width="${width}" height="${height}" fill="#ffffff"/>`);
  out.push(`<g font-family="${escapeXml(FONT_FAMILY)}">`);
  out.push('<g class="containers">', ...containers.map(renderNodeShape), '</g>');
  out.push(
    '<g class="edges" fill="none" stroke-linejoin="round" stroke-linecap="round">',
    ...edgePaths,
    '</g>',
  );
  out.push(
    '<g class="nodes">',
    ...containers.map(renderNodeLabel),
    ...others.map(renderNode),
    '</g>',
  );
  if (edgeLabels.length > 0) {
    out.push('<g class="edge-labels">', ...edgeLabels.map((l) => l.svg), '</g>');
  }
  out.push('</g>');
  out.push('</svg>');
  return out.join('');
}
