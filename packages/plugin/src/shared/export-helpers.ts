import {
  CANVAS_EXPORT_MIME_TYPES,
  CanvasExportFormat,
  CanvasExportParams,
  CanvasExportResult,
  CanvasExportResultSchema,
  findChildElements,
  parseXml,
} from '@qbotdraw/protocol';

/**
 * Pure helpers behind the `canvas.export` RPC (Bridge -> frontend live Draw.io render).
 * Shared by the Embed Workbench and the self-hosted `Draw.loadPlugin` bundle.
 */

/** What a Draw.io frontend observed for one export, before it is turned into an RPC reply. */
export interface PageExportObservation {
  /** Export payload from Draw.io: a `data:` URL, or raw `<svg …>` markup. */
  data: string;
  /** Format Draw.io reports for the payload. */
  format: string;
  /** Draw.io's own file XML at export time (`<mxfile>` with one `<diagram id>` per page). */
  xml?: string;
  /** Zero-based index of the page Draw.io had selected when it exported. */
  currentPageIndex?: number;
  /** Zoom of Draw.io's live view when it exported (1 = 100%). */
  viewScale?: number;
}

/**
 * Draw.io exports the active page from its live view. Measured on Draw.io 32.7.7: from
 * 5% zoom upwards the render is stable, but at 1-2% edge routes collapse into straight
 * lines, so such a render is refused instead of being passed off as the diagram.
 */
export const MIN_FAITHFUL_VIEW_SCALE = 0.05;

export const DEFAULT_EXPORT_BACKGROUND = '#ffffff';

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** UTF-8 encodes `text` and returns standard padded base64 (browser- and Node-safe). */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : undefined;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '=' : BASE64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '=' : BASE64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/**
 * Normalises a Draw.io export payload to `{ mimeType, data }` with plain base64 `data`
 * (no `data:<mime>;base64,` prefix). Accepts base64 data URLs (what Draw.io returns for
 * PNG and, via `Editor.createSvgDataUri`, for SVG), percent-encoded / `utf8` SVG data
 * URLs, and raw `<svg …>` markup. Throws when the payload is not the requested format.
 */
export function normalizeExportData(
  raw: string,
  format: CanvasExportFormat,
): { mimeType: CanvasExportResult['mimeType']; data: string } {
  const mimeType = CANVAS_EXPORT_MIME_TYPES[format];
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Draw.io returned an empty export payload');

  if (format === 'svg' && trimmed.startsWith('<')) {
    return { mimeType, data: utf8ToBase64(trimmed) };
  }

  const match = /^data:([^;,]*)((?:;[^;,]*)*),([\s\S]*)$/.exec(trimmed);
  if (!match) throw new Error(`Draw.io returned an unrecognised ${format} export payload`);
  const actualMime = (match[1] ?? '').trim().toLowerCase();
  const flags = (match[2] ?? '').toLowerCase().split(';');
  const body = match[3] ?? '';
  if (actualMime !== mimeType) {
    throw new Error(`Draw.io returned ${actualMime || 'an untyped payload'} instead of ${mimeType}`);
  }

  if (flags.includes('base64')) {
    const data = body.replace(/\s+/g, '');
    if (!data) throw new Error('Draw.io returned an empty export payload');
    return { mimeType, data };
  }
  if (format !== 'svg') {
    throw new Error(`Draw.io returned a non-base64 ${format} export payload`);
  }
  let svg = body;
  try {
    svg = decodeURIComponent(body);
  } catch {
    // Not percent-encoded (e.g. `data:image/svg+xml;utf8,<svg …>`): use the body as is.
  }
  if (!svg.trim().startsWith('<')) {
    throw new Error('Draw.io returned an unrecognised svg export payload');
  }
  return { mimeType, data: utf8ToBase64(svg.trim()) };
}

function readDiagrams(xml: string): Array<{ id: string; background?: string }> {
  let root;
  try {
    root = parseXml(xml).root;
  } catch {
    return [];
  }
  const diagrams =
    root.name === 'mxfile' ? findChildElements(root, 'diagram') : root.name === 'diagram' ? [root] : [];
  return diagrams.map((diagram) => {
    const model = findChildElements(diagram, 'mxGraphModel')[0];
    const background = model?.attrs.background;
    return {
      id: diagram.attrs.id ?? '',
      ...(background ? { background } : {}),
    };
  });
}

/** Page (`<diagram>`) ids of an `<mxfile>` in document order; pages without an id yield `''`. */
export function listDiagramIds(xml: string): string[] {
  return readDiagrams(xml).map((d) => d.id);
}

/**
 * The page's own background colour when its (uncompressed) `<mxGraphModel>` declares
 * one, so an export can keep it instead of forcing the default white.
 */
export function findPageBackground(xml: string, pageId: string): string | undefined {
  const background = readDiagrams(xml).find((d) => d.id === pageId)?.background;
  return background && background.toLowerCase() !== 'none' ? background : undefined;
}

/**
 * Turns what Draw.io returned into a `canvas.export` reply, or throws when the frontend
 * cannot prove the image shows exactly the requested page:
 *
 * - Draw.io must report its file XML and that XML must contain the page id (an unknown
 *   `pageId` makes Draw.io's PNG export silently render the active page instead).
 * - SVG is always rendered from the active page, so the active page must be the
 *   requested one.
 * - A render taken from the live view must not be zoomed out below
 *   `MIN_FAITHFUL_VIEW_SCALE`, where Draw.io's edge routing degrades.
 */
export function buildCanvasExportResult(
  params: CanvasExportParams,
  observed: PageExportObservation,
): CanvasExportResult {
  if (observed.format !== params.format) {
    throw new Error(`Draw.io returned a ${observed.format} export instead of ${params.format}`);
  }
  const pageIds = observed.xml ? listDiagramIds(observed.xml) : [];
  if (pageIds.length === 0) {
    throw new Error('Draw.io did not report its pages, so the exported page cannot be confirmed');
  }
  if (!pageIds.includes(params.pageId)) {
    throw new Error(`Draw.io has no page "${params.pageId}"`);
  }
  const index = observed.currentPageIndex;
  const activePageId =
    typeof index === 'number' ? pageIds[index] : pageIds.length === 1 ? pageIds[0] : undefined;
  if (params.format === 'svg' && activePageId !== params.pageId) {
    throw new Error(
      `Draw.io renders SVG from its active page only, and page "${params.pageId}" is not active`,
    );
  }
  // PNG of another page is drawn on a temporary graph at 100%; everything else (and an
  // unknown active page) comes from the live view at the user's zoom.
  const fromLiveView = params.format === 'svg' || activePageId === undefined || activePageId === params.pageId;
  if (
    fromLiveView &&
    typeof observed.viewScale === 'number' &&
    observed.viewScale < MIN_FAITHFUL_VIEW_SCALE
  ) {
    throw new Error(
      `Draw.io is zoomed out to ${Math.round(observed.viewScale * 100)}%, too far for a faithful render of its active page`,
    );
  }
  const { mimeType, data } = normalizeExportData(observed.data, params.format);
  return CanvasExportResultSchema.parse({
    pageId: params.pageId,
    format: params.format,
    mimeType,
    data,
  });
}
