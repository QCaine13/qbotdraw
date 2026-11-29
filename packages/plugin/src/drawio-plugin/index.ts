import {
  applyGraphPatchToXml,
  buildHumanAnnotationStyle,
  buildHumanConnectorStyle,
  CanvasApplyPatchParamsSchema,
  CanvasExportParams,
  CanvasExportParamsSchema,
  CanvasExportResult,
  CanvasHighlightParams,
  CanvasHighlightParamsSchema,
  CanvasSelectParamsSchema,
  CanvasSetLayerVisibilityParamsSchema,
  CanvasSyncParamsSchema,
  cleanHumanAnnotationLabel,
  encodeXmlAttr,
  EmbedPluginMessage,
  EmbedPluginMessageSchema,
  HUMAN_ANNOTATION_KIND,
  HUMAN_LAYER_ID,
  HUMAN_LAYER_NAME,
  HUMAN_OPINION_TAG,
  HumanAnnotationState,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import {
  buildCanvasExportResult,
  DEFAULT_EXPORT_BACKGROUND,
} from '../shared/export-helpers.js';
import { BridgeWsClient, WebSocketFactory } from '../shared/ws-client.js';

/**
 * Minimal typed interfaces for Draw.io / mxGraph runtime objects so the plugin
 * works cleanly inside self-hosted `jgraph/drawio` (`v32.7.7+`) AND can be
 * thoroughly unit-tested in Node/Vitest with lightweight mocks.
 */
export interface MxCellLike {
  id: string;
  vertex?: boolean;
  edge?: boolean;
  value?: unknown;
  style?: string;
  source?: MxCellLike | null;
  target?: MxCellLike | null;
  parent?: MxCellLike | null;
  children?: MxCellLike[] | null;
  geometry?: {
    x: number;
    y: number;
    width: number;
    height: number;
    setTerminalPoint?: (pt: unknown, isSource: boolean) => void;
    targetPoint?: { x: number; y: number } | null;
  } | null;
  isVertex?: () => boolean;
  isEdge?: () => boolean;
  setId?: (id: string) => void;
}

export interface MxCellStateLike {
  cell: MxCellLike;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MxGraphModelLike {
  cells?: Record<string, MxCellLike>;
  getRoot?: () => MxCellLike | null | undefined;
  getCell(id: string): MxCellLike | null | undefined;
  getChildCount?: (cell: MxCellLike) => number;
  getChildAt?: (cell: MxCellLike, index: number) => MxCellLike | null | undefined;
  add?: (parent: MxCellLike, child: MxCellLike, index?: number) => MxCellLike;
  beginUpdate?: () => void;
  endUpdate?: () => void;
  setVisible?: (cell: MxCellLike, visible: boolean) => void;
  setStyle?: (cell: MxCellLike, style: string) => void;
  setValue?: (cell: MxCellLike, value: unknown) => void;
  isVertex?: (cell: MxCellLike) => boolean;
  isEdge?: (cell: MxCellLike) => boolean;
  getGeometry?: (cell: MxCellLike) => MxCellLike['geometry'];
  addListener?: (eventName: string, fn: (sender: unknown, evt: unknown) => void) => void;
  removeListener?: (fn: (sender: unknown, evt: unknown) => void) => void;
}

export interface MxSelectionModelLike {
  cells?: MxCellLike[];
  getCells?: () => MxCellLike[];
  addListener(eventName: string, fn: (sender: unknown, evt: unknown) => void): void;
  removeListener?: (fn: (sender: unknown, evt: unknown) => void) => void;
}

export interface MxViewLike {
  scale?: number;
  translate?: { x: number; y: number };
  getState?: (cell: MxCellLike) => MxCellStateLike | null | undefined;
  addListener?: (eventName: string, fn: (sender: unknown, evt: unknown) => void) => void;
  removeListener?: (fn: (sender: unknown, evt: unknown) => void) => void;
  invalidate?: (cell?: MxCellLike, recurse?: boolean, includeEdges?: boolean) => void;
  validate?: () => void;
}

export interface MxGraphLike {
  container?: HTMLElement | null;
  model: MxGraphModelLike;
  view?: MxViewLike;
  getDefaultParent?: () => MxCellLike;
  getSelectionModel(): MxSelectionModelLike;
  getSelectionCells?: () => MxCellLike[];
  setSelectionCell?: (cell: MxCellLike) => void;
  setSelectionCells?: (cells: MxCellLike[]) => void;
  scrollCellToVisible?: (cell: MxCellLike, center?: boolean) => void;
  getCellAt?: (
    x: number,
    y: number,
    parent?: MxCellLike | null,
    vertices?: boolean,
    edges?: boolean,
    ignoreFn?: (state: MxCellStateLike, x: number, y: number) => boolean,
  ) => MxCellLike | null | undefined;
  insertVertex?: (
    parent: MxCellLike | null | undefined,
    id: string | null,
    value: unknown,
    x: number,
    y: number,
    width: number,
    height: number,
    style?: string,
  ) => MxCellLike;
  insertEdge?: (
    parent: MxCellLike | null | undefined,
    id: string | null,
    value: unknown,
    source: MxCellLike | null,
    target: MxCellLike | null,
    style?: string,
  ) => MxCellLike;
  removeCells?: (cells: MxCellLike[], includeEdges?: boolean) => MxCellLike[];
  getEdges?: (cell: MxCellLike) => MxCellLike[];
  startEditingAtCell?: (cell: MxCellLike) => void;
  stopEditing?: (cancel?: boolean) => void;
  isEditing?: () => boolean;
  isCellVisible?: (cell: MxCellLike) => boolean;
  getCellStyle(cell: MxCellLike, resolve?: boolean): Record<string, string>;
  /** Page background colour (`'none'` / undefined when the page declares none). */
  background?: string | null;
  /** Draw.io `Graph.prototype.getSvg(background, scale, border, nocrop, crisp, ignoreSelection, showText, imgExport, linkTarget, hasShadow, incExtFonts, theme)`. */
  getSvg?: (...args: unknown[]) => unknown;
  addCellOverlay?: (cell: MxCellLike, overlay: unknown) => unknown;
  removeCellOverlay?: (cell: MxCellLike, overlay: unknown) => unknown;
  refresh?: (cell?: MxCellLike) => void;
  addListener?: (eventName: string, fn: (sender: unknown, evt: unknown) => void) => void;
  removeListener?: (fn: (sender: unknown, evt: unknown) => void) => void;
}

export interface DrawioEditorLike {
  graph: MxGraphLike;
  getGraphXml?: () => Element | string;
  setGraphXml?: (node: Element | string) => void;
  /** Draw.io `Editor.prototype.exportToCanvas(callback, width, imageCache, background, error, limitHeight, ignoreSelection, scale, transparentBackground, addShadow, converter, graph, border)`. */
  exportToCanvas?: (...args: unknown[]) => void;
}

export interface DrawioUiLike {
  editor: DrawioEditorLike;
  currentPage?: { getId?: () => string; id?: string };
  addListener?: (eventName: string, fn: (sender: unknown, evt: unknown) => void) => void;
  removeListener?: (fn: (sender: unknown, evt: unknown) => void) => void;
  getFileData?: (forceXml?: boolean) => string;
  setFileData?: (xml: string) => void;
  /** Shows layers as stored in the file for an export; returns a restore function. */
  showGraphAsStored?: (graph: MxGraphLike) => () => void;
}

export interface DrawioHostWindowLike {
  parent?: {
    postMessage(message: unknown, targetOrigin: string): void;
  } | null;
  location?: {
    search?: string;
    host?: string;
    protocol?: string;
  };
  addEventListener(type: 'message', fn: (ev: { data: unknown; origin?: string }) => void): void;
  removeEventListener(type: 'message', fn: (ev: { data: unknown; origin?: string }) => void): void;
}

export interface DrawioPluginOptions {
  /** Override bridge WebSocket URL (defaults to ?qbotdrawWs= or ws://127.0.0.1:17734/ws). */
  bridgeWsUrl?: string;
  /** Whether to open direct WS connection to @qbotdraw/bridge (default: true when standalone, false if embedded in Workbench unless specified). */
  enableDirectWs?: boolean;
  /** Parent postMessage targetOrigin (default '*'). */
  parentOrigin?: string;
  /** Optional bearer token for Bridge handshake; never logged. */
  token?: string;
  /** Injectable window object for testing. */
  hostWindow?: DrawioHostWindowLike | null;
  /** Injectable mxEvent constant map (defaults to global mxEvent). */
  mxEventRef?: { CHANGE: string };
  /** Injectable mxCellOverlay constructor (defaults to global mxCellOverlay). */
  mxCellOverlayCtor?: new (image: unknown, tooltip?: string) => unknown;
  /** Injectable mxUtils.getXml / parseXml helpers (defaults to global mxUtils). */
  mxUtilsRef?: {
    getXml?: (node: unknown) => string;
    parseXml?: (xml: string) => { documentElement: Element };
    createXmlDocument?: () => Document;
  };
  /** Injectable WebSocket factory for unit testing. */
  createWebSocket?: WebSocketFactory;
  /** Disable autoReconnect in tests. */
  autoReconnect?: boolean;
}

export interface InstalledDrawioPlugin {
  readonly wsClient: BridgeWsClient | null;
  getActiveHighlightIds(): { nodeIds: string[]; edgeIds: string[]; color: string };
  applyHighlight(params: CanvasHighlightParams): void;
  clearHighlights(): void;
  pushSelectionNow(): string[];
  handleHostPluginMessage(message: EmbedPluginMessage): void;
  sendHumanAnnotation(noteId: string): boolean;
  syncHumanOverlaysNow(): void;
  dispose(): void;
}

const DEFAULT_BRIDGE_WS_URL = 'ws://127.0.0.1:17734/ws';

function getGlobalValue<T>(key: string): T | undefined {
  return (globalThis as Record<string, unknown>)[key] as T | undefined;
}

function resolvePageId(ui: DrawioUiLike): string {
  if (typeof ui.currentPage?.getId === 'function') {
    return ui.currentPage.getId() || 'page-1';
  }
  if (typeof ui.currentPage?.id === 'string' && ui.currentPage.id) {
    return ui.currentPage.id;
  }
  return 'page-1';
}

function readSelectedIds(graph: MxGraphLike): string[] {
  const cells =
    typeof graph.getSelectionCells === 'function'
      ? graph.getSelectionCells()
      : typeof graph.getSelectionModel().getCells === 'function'
        ? graph.getSelectionModel().getCells!()
        : (graph.getSelectionModel().cells ?? []);

  const ids: string[] = [];
  for (const cell of cells) {
    if (cell && typeof cell.id === 'string' && cell.id !== '0' && cell.id !== '1') {
      ids.push(cell.id);
    }
  }
  return Array.from(new Set(ids));
}

/** The active page id, or null when Draw.io does not expose one (never guessed). */
function readActivePageId(ui: DrawioUiLike): string | null {
  if (typeof ui.currentPage?.getId === 'function') {
    return ui.currentPage.getId() || null;
  }
  if (typeof ui.currentPage?.id === 'string' && ui.currentPage.id) {
    return ui.currentPage.id;
  }
  return null;
}

const PLUGIN_EXPORT_TIMEOUT_MS = 10000;
const PLUGIN_EXPORT_BORDER = 8;

/**
 * Renders the ACTIVE page with the live Draw.io editor for the Bridge's `canvas.export`.
 * The plugin draws from `ui.editor.graph`, which only ever holds the active page, so a
 * request for any other page is refused (the Bridge then falls back to its own preview)
 * rather than answered with the wrong page.
 */
export async function exportActivePageForBridge(
  ui: DrawioUiLike,
  params: CanvasExportParams,
  mxUtilsRef?: { getXml?: (node: unknown) => string },
): Promise<CanvasExportResult> {
  const graph = ui.editor.graph;
  const activePageId = readActivePageId(ui);
  if (activePageId === null) {
    throw new Error('Draw.io did not report its active page, so the export cannot be confirmed');
  }
  if (activePageId !== params.pageId) {
    throw new Error(
      `The Draw.io plugin renders its active page only, and page "${params.pageId}" is not active`,
    );
  }
  const ownBackground =
    typeof graph.background === 'string' && graph.background && graph.background !== 'none'
      ? graph.background
      : undefined;
  const background = ownBackground ?? DEFAULT_EXPORT_BACKGROUND;
  const restoreView =
    typeof ui.showGraphAsStored === 'function' ? ui.showGraphAsStored(graph) : undefined;

  let data: string;
  try {
    if (params.format === 'svg') {
      if (typeof graph.getSvg !== 'function' || typeof mxUtilsRef?.getXml !== 'function') {
        throw new Error('This Draw.io build cannot export SVG from a plugin');
      }
      const svgRoot = graph.getSvg(
        background,
        1,
        PLUGIN_EXPORT_BORDER,
        null,
        null,
        true,
        null,
        null,
        null,
        false,
        null,
        'light',
      );
      data = mxUtilsRef.getXml(svgRoot);
    } else {
      const exportToCanvas = ui.editor.exportToCanvas;
      if (typeof exportToCanvas !== 'function') {
        throw new Error('This Draw.io build cannot export PNG from a plugin');
      }
      data = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Draw.io export (png) timed out after ${PLUGIN_EXPORT_TIMEOUT_MS}ms`)),
          PLUGIN_EXPORT_TIMEOUT_MS,
        );
        const settle = (fn: () => void) => {
          clearTimeout(timer);
          fn();
        };
        try {
          exportToCanvas.call(
            ui.editor,
            (canvas: { toDataURL(type: string): string }) => {
              settle(() => {
                try {
                  resolve(canvas.toDataURL('image/png'));
                } catch (err) {
                  reject(err instanceof Error ? err : new Error(String(err)));
                }
              });
            },
            null,
            null,
            background,
            (err?: unknown) => {
              settle(() =>
                reject(
                  new Error(
                    err instanceof Error ? err.message : 'Draw.io could not render the page to PNG',
                  ),
                ),
              );
            },
            null,
            true,
            1,
            false,
            false,
            null,
            graph,
            PLUGIN_EXPORT_BORDER,
          );
        } catch (err) {
          settle(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      });
    }
  } finally {
    restoreView?.();
  }

  // The plugin drew from the active page's own graph, so that page is what was rendered.
  return buildCanvasExportResult(params, {
    data,
    format: params.format,
    xml: `<mxfile><diagram id="${encodeXmlAttr(activePageId)}"/></mxfile>`,
    currentPageIndex: 0,
    ...(typeof graph.view?.scale === 'number' ? { viewScale: graph.view.scale } : {}),
  });
}

function readCurrentXml(
  ui: DrawioUiLike,
  mxUtilsRef?: { getXml?: (node: unknown) => string },
): string | null {
  if (typeof ui.getFileData === 'function') {
    const data = ui.getFileData(true);
    if (typeof data === 'string' && data.length > 0) return data;
  }
  if (typeof ui.editor.getGraphXml === 'function') {
    const raw = ui.editor.getGraphXml();
    if (typeof raw === 'string') return raw;
    if (raw && typeof mxUtilsRef?.getXml === 'function') {
      return mxUtilsRef.getXml(raw);
    }
  }
  return null;
}

function writeXmlToUi(
  ui: DrawioUiLike,
  xml: string,
  mxUtilsRef?: { parseXml?: (xml: string) => { documentElement: Element } },
): boolean {
  if (typeof ui.setFileData === 'function') {
    ui.setFileData(xml);
    return true;
  }
  if (typeof ui.editor.setGraphXml === 'function') {
    if (typeof mxUtilsRef?.parseXml === 'function') {
      const doc = mxUtilsRef.parseXml(xml);
      ui.editor.setGraphXml(doc.documentElement);
    } else {
      ui.editor.setGraphXml(xml);
    }
    return true;
  }
  return false;
}

function getCellAttr(cell: MxCellLike | null | undefined, attr: string): string | undefined {
  if (!cell || cell.value === null || cell.value === undefined) return undefined;
  const val = cell.value as { getAttribute?: (k: string) => string | null; [k: string]: unknown };
  if (typeof val === 'object') {
    if (typeof val.getAttribute === 'function') {
      const got = val.getAttribute(attr);
      return got === null ? undefined : got;
    }
    const direct = val[attr];
    return typeof direct === 'string' ? direct : undefined;
  }
  return undefined;
}

function setCellAttr(cell: MxCellLike, attr: string, value: string | undefined): void {
  const val = cell.value as
    | { setAttribute?: (k: string, v: string) => void; removeAttribute?: (k: string) => void; [k: string]: unknown }
    | undefined;
  if (val && typeof val === 'object') {
    if (typeof val.setAttribute === 'function' && typeof val.removeAttribute === 'function') {
      if (value === undefined) val.removeAttribute(attr);
      else val.setAttribute(attr, value);
      return;
    }
    if (value === undefined) delete val[attr];
    else val[attr] = value;
  }
}

function getCellRawLabel(cell: MxCellLike | null | undefined): string {
  if (!cell) return '';
  if (typeof cell.value === 'string') return cell.value;
  return getCellAttr(cell, 'label') ?? '';
}

function isVertexCell(cell: MxCellLike, model?: MxGraphModelLike): boolean {
  if (typeof cell.isVertex === 'function') return cell.isVertex();
  if (typeof model?.isVertex === 'function') return model.isVertex(cell);
  return Boolean(cell.vertex);
}

function isEdgeCell(cell: MxCellLike, model?: MxGraphModelLike): boolean {
  if (typeof cell.isEdge === 'function') return cell.isEdge();
  if (typeof model?.isEdge === 'function') return model.isEdge(cell);
  return Boolean(cell.edge);
}

function isHumanCell(cell: MxCellLike | null | undefined): boolean {
  if (!cell) return false;
  if (cell.id === HUMAN_LAYER_ID || cell.parent?.id === HUMAN_LAYER_ID) return true;
  if (getCellAttr(cell, 'qbotdraw_human') === '1') return true;
  if (getCellAttr(cell, 'qbotdraw_kind') === HUMAN_ANNOTATION_KIND) return true;
  const tags = getCellAttr(cell, 'tags');
  return Boolean(tags && tags.split(',').some((t) => t.trim() === HUMAN_OPINION_TAG));
}

function createWrapperValue(
  attrs: Record<string, string>,
  mxUtilsRef?: { createXmlDocument?: () => Document },
  doc?: Document | null,
): unknown {
  const xmlDoc = mxUtilsRef?.createXmlDocument?.();
  if (xmlDoc && typeof xmlDoc.createElement === 'function') {
    const el = xmlDoc.createElement('object');
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    return el;
  }
  if (doc && typeof doc.createElement === 'function') {
    const el = doc.createElement('object');
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    return el;
  }
  const map: Record<string, unknown> = { ...attrs };
  return {
    ...attrs,
    getAttribute: (k: string) => (typeof map[k] === 'string' ? (map[k] as string) : null),
    setAttribute: (k: string, v: string) => {
      map[k] = v;
    },
    removeAttribute: (k: string) => {
      delete map[k];
    },
  };
}

function collectModelCells(model: MxGraphModelLike): MxCellLike[] {
  const result: MxCellLike[] = [];
  const seen = new Set<MxCellLike>();

  const walk = (cell: MxCellLike | null | undefined) => {
    if (!cell || seen.has(cell)) return;
    seen.add(cell);
    result.push(cell);
    if (typeof model.getChildCount === 'function' && typeof model.getChildAt === 'function') {
      const count = model.getChildCount(cell);
      for (let i = 0; i < count; i++) {
        walk(model.getChildAt(cell, i));
      }
    } else if (Array.isArray(cell.children)) {
      for (const child of cell.children) walk(child);
    }
  };

  const root = model.getRoot?.() ?? model.getCell('0');
  if (root) walk(root);
  if (model.cells) {
    for (const cell of Object.values(model.cells)) {
      if (cell && !seen.has(cell)) {
        seen.add(cell);
        result.push(cell);
      }
    }
  }
  return result;
}

/**
 * Installs the qbotdraw native hooks onto a Draw.io `EditorUi` instance:
 * 1. Real-time `selectionModel` listener -> non-string JS object `postMessage` (`qbotdraw:selection_changed`) + WS sync.
 * 2. `embedLoaded` event listener (`jgraph/drawio#5837`) -> re-emits selection & re-applies transient overlays after `load`/`merge`/`patch`.
 * 3. View-only Dry-Run & drag-hover highlights via wrapped `graph.getCellStyle(cell, resolve)` (strictly guarding `resolve !== false` so saved/exported XML is NEVER dirtied!) + `addCellOverlay`.
 * 4. Interactive Human Annotation drag-drop creation, in-card one-time send button, and Agent feedback overlays.
 * 5. Optional live WebSocket RPC sync with `@qbotdraw/bridge`.
 */
export function installQbotDrawPlugin(
  ui: DrawioUiLike,
  options: DrawioPluginOptions = {},
): InstalledDrawioPlugin {
  const graph = ui.editor.graph;
  const hostWindow: DrawioHostWindowLike | null =
    options.hostWindow !== undefined
      ? options.hostWindow
      : typeof window !== 'undefined'
        ? (window as unknown as DrawioHostWindowLike)
        : null;

  const parentOrigin = options.parentOrigin ?? '*';
  const mxEventRef = options.mxEventRef ?? getGlobalValue<{ CHANGE: string }>('mxEvent') ?? { CHANGE: 'change' };
  const mxCellOverlayCtor =
    options.mxCellOverlayCtor ??
    getGlobalValue<new (image: unknown, tooltip?: string) => unknown>('mxCellOverlay');
  const mxCellCtor = getGlobalValue<new (value?: unknown) => MxCellLike>('mxCell');
  const mxPointCtor = getGlobalValue<new (x: number, y: number) => unknown>('mxPoint');
  const mxUtilsRef =
    options.mxUtilsRef ??
    getGlobalValue<{
      getXml?: (node: unknown) => string;
      parseXml?: (xml: string) => { documentElement: Element };
      createXmlDocument?: () => Document;
    }>('mxUtils');

  const isEmbedded = Boolean(hostWindow && hostWindow.parent && hostWindow.parent !== (hostWindow as unknown));

  // Transient highlight state (view-only: NEVER persisted into mxCell.style or XML!)
  const highlightedNodeIds = new Set<string>();
  const highlightedEdgeIds = new Set<string>();
  let dragHoverCellId: string | null = null;
  let highlightColor = '#f59e0b';
  let highlightTooltip: string | undefined;
  const activeOverlays = new Map<string, { cell: MxCellLike; overlay: unknown }>();
  const lastKnownLabels = new Map<string, string>();
  let overlaySyncScheduled = false;
  let disposed = false;

  // Wrap graph.getCellStyle with strict `resolve !== false` guard (Draw.io #5837 pattern)
  const originalGetCellStyle = graph.getCellStyle.bind(graph);
  graph.getCellStyle = (cell: MxCellLike, resolve?: boolean): Record<string, string> => {
    const baseStyle = originalGetCellStyle(cell, resolve);
    // CRITICAL: When resolve === false, Draw.io is reading the stored model style for
    // XML export, serialization, or Copy Style. Never inject transient highlights!
    if (resolve === false || !cell || typeof cell.id !== 'string') {
      return baseStyle;
    }

    if (dragHoverCellId && cell.id === dragHoverCellId) {
      return {
        ...baseStyle,
        strokeColor: '#d97706',
        strokeWidth: '4',
        shadow: '1',
      };
    }

    const isHighlightedNode = highlightedNodeIds.has(cell.id);
    const isHighlightedEdge = highlightedEdgeIds.has(cell.id);
    if (!isHighlightedNode && !isHighlightedEdge) {
      return baseStyle;
    }

    return {
      ...baseStyle,
      strokeColor: highlightColor,
      strokeWidth: isHighlightedEdge ? '3' : '3',
      ...(isHighlightedNode ? { shadow: '1' } : {}),
    };
  };

  function postToParent(message: EmbedPluginMessage): void {
    if (!hostWindow?.parent || hostWindow.parent === (hostWindow as unknown)) return;
    const validated = EmbedPluginMessageSchema.parse(message);
    // Non-string JS object postMessage (Draw.io proto=json ignores non-string objects)
    hostWindow.parent.postMessage(validated, parentOrigin);
  }

  function invalidateHighlightedCells(cellIds: Iterable<string>): void {
    for (const id of cellIds) {
      const cell = graph.model.getCell(id);
      if (!cell) continue;
      if (typeof graph.refresh === 'function') {
        graph.refresh(cell);
      } else {
        graph.view?.invalidate?.(cell, false, true);
      }
    }
    graph.view?.validate?.();
  }

  function clearHighlights(): void {
    const previousIds = [...highlightedNodeIds, ...highlightedEdgeIds];
    highlightedNodeIds.clear();
    highlightedEdgeIds.clear();
    highlightTooltip = undefined;

    for (const { cell, overlay } of activeOverlays.values()) {
      graph.removeCellOverlay?.(cell, overlay);
    }
    activeOverlays.clear();

    if (previousIds.length > 0) {
      invalidateHighlightedCells(previousIds);
    }
  }

  function applyHighlight(params: CanvasHighlightParams): void {
    const parsed = CanvasHighlightParamsSchema.parse(params);
    if (parsed.clearPrevious) {
      clearHighlights();
    }

    highlightColor = parsed.color || '#f59e0b';
    highlightTooltip = parsed.title
      ? parsed.explanation
        ? `${parsed.title}: ${parsed.explanation}`
        : parsed.title
      : parsed.explanation;

    for (const id of parsed.nodeIds) highlightedNodeIds.add(id);
    for (const id of parsed.edgeIds) highlightedEdgeIds.add(id);

    const touchedIds = [...parsed.nodeIds, ...parsed.edgeIds];

    if (typeof graph.addCellOverlay === 'function' && mxCellOverlayCtor) {
      for (const id of parsed.nodeIds) {
        const cell = graph.model.getCell(id);
        if (!cell) continue;
        const existing = activeOverlays.get(id);
        if (existing) {
          graph.removeCellOverlay?.(existing.cell, existing.overlay);
        }
        const badgeImage = {
          src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="%23f59e0b" stroke="white" stroke-width="2"/></svg>',
          width: 16,
          height: 16,
        };
        const overlay = new mxCellOverlayCtor(badgeImage, highlightTooltip ?? 'Dry-Run active step');
        graph.addCellOverlay(cell, overlay);
        activeOverlays.set(id, { cell, overlay });
      }
    }

    invalidateHighlightedCells(touchedIds);
  }

  function selectCells(ids: string[], center = true): void {
    const cells: MxCellLike[] = [];
    for (const id of ids) {
      const cell = graph.model.getCell(id);
      if (cell) cells.push(cell);
    }
    graph.setSelectionCells?.(cells);
    if (center && cells[0]) {
      graph.scrollCellToVisible?.(cells[0], true);
    }
  }

  function setLayerVisibility(layerId: string, visible: boolean): void {
    const layerCell = graph.model.getCell(layerId);
    if (!layerCell || typeof graph.model.setVisible !== 'function') return;
    graph.model.beginUpdate?.();
    try {
      graph.model.setVisible(layerCell, visible);
    } finally {
      graph.model.endUpdate?.();
    }
  }

  function refreshCell(cell: MxCellLike): void {
    if (typeof graph.refresh === 'function') {
      graph.refresh(cell);
    } else {
      graph.view?.invalidate?.(cell, false, true);
    }
  }

  function setDragHoverCell(nextCell: MxCellLike | null | undefined): void {
    const nextId = nextCell?.id ?? null;
    if (dragHoverCellId === nextId) return;
    const prevId = dragHoverCellId;
    dragHoverCellId = nextId;
    if (prevId) {
      const prevCell = graph.model.getCell(prevId);
      if (prevCell) refreshCell(prevCell);
    }
    if (nextCell) {
      refreshCell(nextCell);
    }
    graph.view?.validate?.();
  }

  function clientToGraphCoords(iframeX: number, iframeY: number): {
    containerX: number;
    containerY: number;
    graphX: number;
    graphY: number;
  } {
    const container = graph.container;
    const rect = container?.getBoundingClientRect?.();
    const scrollLeft = container?.scrollLeft ?? 0;
    const scrollTop = container?.scrollTop ?? 0;
    const containerX = rect ? iframeX - rect.left + scrollLeft : iframeX;
    const containerY = rect ? iframeY - rect.top + scrollTop : iframeY;
    const scale = graph.view?.scale ?? 1;
    const tr = graph.view?.translate ?? { x: 0, y: 0 };
    return {
      containerX,
      containerY,
      graphX: Math.round(containerX / scale - tr.x),
      graphY: Math.round(containerY / scale - tr.y),
    };
  }

  function findAnnotatableCellAt(
    iframeX: number,
    iframeY: number,
  ): {
    targetCell: MxCellLike | null;
    graphX: number;
    graphY: number;
  } {
    const coords = clientToGraphCoords(iframeX, iframeY);
    let hit = graph.getCellAt?.(
      coords.containerX,
      coords.containerY,
      null,
      true,
      false,
      (state) => {
        if (!state?.cell) return true;
        if (state.cell.id === '0' || state.cell.id === '1') return true;
        return isHumanCell(state.cell);
      },
    );
    if (hit && (hit.id === '0' || hit.id === '1' || isHumanCell(hit))) {
      hit = null;
    }
    return {
      targetCell: hit ?? null,
      graphX: coords.graphX,
      graphY: coords.graphY,
    };
  }

  function ensureHumanLayerInModel(): MxCellLike {
    const existing = graph.model.getCell(HUMAN_LAYER_ID);
    if (existing) return existing;

    const rootCell = graph.model.getCell('0') ?? graph.model.getRoot?.() ?? null;
    const doc = graph.container?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const layerValue = createWrapperValue(
      {
        id: HUMAN_LAYER_ID,
        label: HUMAN_LAYER_NAME,
        qbotdraw_layer_kind: 'human',
        qbotdraw_color: '#d97706',
      },
      mxUtilsRef,
      doc,
    );

    if (mxCellCtor && rootCell && typeof graph.model.add === 'function') {
      const layerCell = new mxCellCtor(layerValue);
      if (typeof layerCell.setId === 'function') layerCell.setId(HUMAN_LAYER_ID);
      else layerCell.id = HUMAN_LAYER_ID;
      graph.model.add(rootCell, layerCell);
      return layerCell;
    }
    return graph.getDefaultParent?.() ?? graph.model.getCell('1') ?? ({ id: '1' } as MxCellLike);
  }

  function resolveAttachedHumanEdges(noteCell: MxCellLike): MxCellLike[] {
    const edges =
      typeof graph.getEdges === 'function'
        ? graph.getEdges(noteCell)
        : collectModelCells(graph.model).filter(
            (c) => isEdgeCell(c, graph.model) && (c.source === noteCell || c.target === noteCell),
          );
    return edges.filter(
      (e) =>
        isHumanCell(e) ||
        getCellAttr(e, 'qbotdraw_human') === '1' ||
        e.parent?.id === HUMAN_LAYER_ID,
    );
  }

  function resolveBoundTargetId(noteCell: MxCellLike): string | undefined {
    const edges = resolveAttachedHumanEdges(noteCell);
    for (const edge of edges) {
      const other = edge.source === noteCell ? edge.target : edge.source;
      if (other && typeof other.id === 'string' && !isHumanCell(other)) {
        return other.id;
      }
    }
    const fallback = getCellAttr(noteCell, 'target_id');
    return fallback && !edges.length ? fallback : undefined;
  }

  function updateAnnotationStateInModel(
    noteId: string,
    nextState: HumanAnnotationState,
    agentReply?: string,
  ): boolean {
    const cell = graph.model.getCell(noteId);
    if (!cell) return false;
    const nextStyle = buildHumanAnnotationStyle(nextState);
    const nextEdgeStyle = buildHumanConnectorStyle(nextState);
    const attached = resolveAttachedHumanEdges(cell);

    graph.model.beginUpdate?.();
    try {
      setCellAttr(cell, 'human_state', nextState);
      if (agentReply !== undefined) {
        setCellAttr(cell, 'agent_reply', agentReply);
      } else if (nextState === 'draft') {
        setCellAttr(cell, 'agent_reply', undefined);
      }
      if (typeof graph.model.setStyle === 'function') {
        graph.model.setStyle(cell, nextStyle);
      } else {
        cell.style = nextStyle;
      }
      for (const edge of attached) {
        if (typeof graph.model.setStyle === 'function') {
          graph.model.setStyle(edge, nextEdgeStyle);
        } else {
          edge.style = nextEdgeStyle;
        }
      }
    } finally {
      graph.model.endUpdate?.();
    }
    syncHumanOverlaysNow();
    return true;
  }

  function deleteAnnotationInModel(noteId: string): boolean {
    const cell = graph.model.getCell(noteId);
    if (!cell) return false;
    const attached = resolveAttachedHumanEdges(cell);
    const toRemove = [cell, ...attached];
    graph.model.beginUpdate?.();
    try {
      if (typeof graph.removeCells === 'function') {
        graph.removeCells(toRemove, true);
      } else {
        for (const item of toRemove) {
          if (item.parent?.children) {
            item.parent.children = item.parent.children.filter((c) => c !== item);
          }
          if (graph.model.cells) {
            delete graph.model.cells[item.id];
          }
        }
      }
    } finally {
      graph.model.endUpdate?.();
    }
    lastKnownLabels.delete(noteId);
    syncHumanOverlaysNow();
    return true;
  }

  function handleAnnotateDragMove(x: number, y: number): void {
    const { targetCell } = findAnnotatableCellAt(x, y);
    setDragHoverCell(targetCell);
    const rawLabel = targetCell ? getCellRawLabel(targetCell) : '';
    const cleanLabel = rawLabel
      ? cleanHumanAnnotationLabel(rawLabel) || targetCell?.id
      : targetCell?.id;
    postToParent({
      type: 'qbotdraw:annotate_drag_hover',
      targetId: targetCell?.id ?? null,
      ...(cleanLabel ? { targetLabel: cleanLabel.slice(0, 32) } : {}),
    });
  }

  function handleAnnotateDragCancel(): void {
    setDragHoverCell(null);
    postToParent({
      type: 'qbotdraw:annotate_drag_hover',
      targetId: null,
    });
  }

  function handleAnnotateDragDrop(x: number, y: number): MxCellLike | null {
    setDragHoverCell(null);
    const { targetCell, graphX, graphY } = findAnnotatableCellAt(x, y);
    const doc = graph.container?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const suffix = Math.random().toString(36).slice(2, 8);
    const noteId = `human-note-${suffix}`;
    const arrowId = `human-arrow-${suffix}`;

    const noteW = 240;
    const noteH = 104;
    let noteX = graphX + 36;
    let noteY = Math.max(16, graphY - Math.round(noteH / 2));

    const targetGeo = targetCell
      ? (graph.model.getGeometry?.(targetCell) ?? targetCell.geometry)
      : null;
    if (targetGeo) {
      noteX = Math.round(targetGeo.x + targetGeo.width + 48);
      noteY = Math.round(targetGeo.y - 12);
    }

    let createdNote: MxCellLike | null = null;
    graph.model.beginUpdate?.();
    try {
      const humanLayer = ensureHumanLayerInModel();
      const noteValue = createWrapperValue(
        {
          id: noteId,
          label: '',
          owner: 'user',
          tags: HUMAN_OPINION_TAG,
          human_state: 'draft',
          qbotdraw_kind: HUMAN_ANNOTATION_KIND,
          qbotdraw_human: '1',
          ...(targetCell?.id ? { target_id: targetCell.id } : {}),
        },
        mxUtilsRef,
        doc,
      );

      if (typeof graph.insertVertex === 'function') {
        createdNote = graph.insertVertex(
          humanLayer,
          noteId,
          noteValue,
          noteX,
          noteY,
          noteW,
          noteH,
          buildHumanAnnotationStyle('draft'),
        );
      }

      if (createdNote && typeof graph.insertEdge === 'function') {
        const arrowValue = createWrapperValue(
          {
            id: arrowId,
            label: '',
            owner: 'user',
            tags: HUMAN_OPINION_TAG,
            qbotdraw_human: '1',
            ...(targetCell?.id ? { target_id: targetCell.id } : {}),
          },
          mxUtilsRef,
          doc,
        );
        const edgeCell = graph.insertEdge(
          humanLayer,
          arrowId,
          arrowValue,
          createdNote,
          targetCell,
          buildHumanConnectorStyle('draft'),
        );
        if (!targetCell && edgeCell?.geometry) {
          const tp = mxPointCtor ? new mxPointCtor(graphX, graphY) : { x: graphX, y: graphY };
          if (typeof edgeCell.geometry.setTerminalPoint === 'function') {
            edgeCell.geometry.setTerminalPoint(tp, false);
          } else {
            edgeCell.geometry.targetPoint = { x: graphX, y: graphY };
          }
        }
      }
    } finally {
      graph.model.endUpdate?.();
    }

    if (createdNote) {
      lastKnownLabels.set(createdNote.id, '');
      if (typeof graph.setSelectionCell === 'function') {
        graph.setSelectionCell(createdNote);
      } else {
        graph.setSelectionCells?.([createdNote]);
      }
      syncHumanOverlaysNow();
      setTimeout(() => {
        if (!disposed && createdNote) {
          graph.startEditingAtCell?.(createdNote);
        }
      }, 20);
    }

    postToParent({
      type: 'qbotdraw:annotate_drag_hover',
      targetId: null,
    });
    return createdNote;
  }

  function sendHumanAnnotation(noteId: string): boolean {
    const cell = graph.model.getCell(noteId);
    if (!cell) return false;
    graph.stopEditing?.(false);

    const text = cleanHumanAnnotationLabel(getCellRawLabel(cell));
    if (!text || text === '双击输入意见…') {
      if (typeof graph.setSelectionCell === 'function') {
        graph.setSelectionCell(cell);
      } else {
        graph.setSelectionCells?.([cell]);
      }
      graph.startEditingAtCell?.(cell);
      return false;
    }

    lastKnownLabels.set(noteId, getCellRawLabel(cell));
    updateAnnotationStateInModel(noteId, 'sending');

    const targetId = resolveBoundTargetId(cell);
    const liveXml = readCurrentXml(ui, mxUtilsRef) ?? undefined;
    postToParent({
      type: 'qbotdraw:send_annotation_to_agent',
      noteId,
      ...(targetId ? { targetId } : {}),
      text,
      ...(liveXml ? { xml: liveXml } : {}),
    });
    return true;
  }

  // In-card overlay root anchored inside graph.container (tracks zoom/pan/drag 1:1)
  const containerDoc =
    graph.container?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  let styleTag: HTMLStyleElement | null = null;
  let overlayRoot: HTMLDivElement | null = null;

  if (containerDoc && graph.container) {
    const STYLE_ID = 'qbotdraw-native-human-overlay-css';
    if (!containerDoc.getElementById(STYLE_ID)) {
      const style = containerDoc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = `
        .qbotdraw-human-overlay-root {
          position: absolute;
          left: 0;
          top: 0;
          width: 0;
          height: 0;
          overflow: visible;
          pointer-events: none;
          z-index: 1;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        .qbotdraw-card-footer {
          position: absolute;
          box-sizing: border-box;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 4px;
          padding: 0 5px 4px;
          overflow: hidden;
          pointer-events: none;
        }
        .qbotdraw-card-btn {
          pointer-events: auto;
          border: 1px solid #d97706;
          background: #f59e0b;
          color: #1c1917;
          font-size: 10px;
          font-weight: 700;
          line-height: 1.15;
          padding: 2px 7px;
          border-radius: 999px;
          cursor: pointer;
          box-shadow: 0 1px 3px rgba(0,0,0,0.18);
          white-space: nowrap;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .qbotdraw-card-btn:hover {
          background: #d97706;
          color: #ffffff;
        }
        .qbotdraw-card-badge {
          pointer-events: none;
          font-size: 11px;
          font-weight: 700;
          line-height: 1.2;
          padding: 2px 8px;
          border-radius: 999px;
          white-space: nowrap;
        }
        .qbotdraw-card-badge.sending {
          background: rgba(245, 158, 11, 0.2);
          color: #92400e;
          border: 1px solid rgba(217, 119, 6, 0.5);
        }
        .qbotdraw-card-badge.resolved {
          background: #16a34a;
          color: #ffffff;
        }
        .qbotdraw-card-del {
          pointer-events: auto;
          border: 0;
          background: rgba(120, 53, 15, 0.1);
          color: #78350f;
          width: 18px;
          height: 18px;
          border-radius: 999px;
          font-size: 10px;
          line-height: 18px;
          text-align: center;
          padding: 0;
          cursor: pointer;
          margin-left: auto;
        }
        .qbotdraw-card-del:hover {
          background: #dc2626;
          color: #ffffff;
        }
        .qbotdraw-card-feedback {
          position: absolute;
          box-sizing: border-box;
          pointer-events: auto;
          background: #fffbeb;
          border: 1px solid #f59e0b;
          color: #78350f;
          border-radius: 8px;
          padding: 5px 8px;
          font-size: 11px;
          line-height: 1.35;
          box-shadow: 0 4px 12px rgba(0,0,0,0.14);
          max-height: 76px;
          overflow-y: auto;
        }
      `;
      containerDoc.head?.appendChild(style);
      styleTag = style;
    }

    overlayRoot = containerDoc.createElement('div');
    overlayRoot.className = 'qbotdraw-human-overlay-root';
    graph.container.appendChild(overlayRoot);
  }

  function syncHumanOverlaysNow(): void {
    if (disposed || !overlayRoot || !containerDoc) return;
    overlayRoot.innerHTML = '';

    const cells = collectModelCells(graph.model);
    for (const cell of cells) {
      if (!isVertexCell(cell, graph.model) || !isHumanCell(cell)) continue;
      if (graph.isCellVisible && !graph.isCellVisible(cell)) continue;
      const state = graph.view?.getState?.(cell);
      if (!state || state.width <= 20 || state.height <= 20) continue;

      const humanState = (getCellAttr(cell, 'human_state') as HumanAnnotationState | undefined) ?? 'draft';
      const agentReply = getCellAttr(cell, 'agent_reply') ?? '';
      const scale = graph.view?.scale ?? 1;
      const showCompact = scale >= 0.4;
      if (!showCompact) continue;

      const footer = containerDoc.createElement('div');
      footer.className = 'qbotdraw-card-footer';
      footer.setAttribute('data-qbotdraw-note-id', cell.id);
      footer.style.left = `${Math.round(state.x)}px`;
      footer.style.top = `${Math.round(state.y + state.height - 26)}px`;
      footer.style.width = `${Math.round(state.width)}px`;

      if (humanState === 'sending') {
        const badge = containerDoc.createElement('span');
        badge.className = 'qbotdraw-card-badge sending';
        badge.textContent = '⏳ Agent 处理中…';
        footer.appendChild(badge);
      } else if (humanState === 'resolved') {
        const badge = containerDoc.createElement('span');
        badge.className = 'qbotdraw-card-badge resolved';
        badge.textContent = '✓ 已调整';
        footer.appendChild(badge);
      } else {
        const sendBtn = containerDoc.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'qbotdraw-card-btn';
        sendBtn.setAttribute('data-qbotdraw-send', cell.id);
        sendBtn.textContent = '✦ 发给 Agent';
        const stop = (ev: Event) => ev.stopPropagation();
        sendBtn.addEventListener('pointerdown', stop);
        sendBtn.addEventListener('mousedown', stop);
        sendBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          sendHumanAnnotation(cell.id);
        });
        footer.appendChild(sendBtn);
      }

      if (humanState !== 'sending') {
        const delBtn = containerDoc.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'qbotdraw-card-del';
        delBtn.setAttribute('data-qbotdraw-delete', cell.id);
        delBtn.title = '删除标注';
        delBtn.textContent = '✕';
        const stop = (ev: Event) => ev.stopPropagation();
        delBtn.addEventListener('pointerdown', stop);
        delBtn.addEventListener('mousedown', stop);
        delBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          deleteAnnotationInModel(cell.id);
        });
        footer.appendChild(delBtn);
      }

      overlayRoot.appendChild(footer);

      if (humanState === 'feedback' && agentReply) {
        const fb = containerDoc.createElement('div');
        fb.className = 'qbotdraw-card-feedback';
        fb.setAttribute('data-qbotdraw-feedback', cell.id);
        fb.style.left = `${Math.round(state.x)}px`;
        fb.style.top = `${Math.round(state.y + state.height + 4)}px`;
        fb.style.width = `${Math.round(Math.max(state.width, 230))}px`;
        fb.textContent = `🤖 ${agentReply}`;
        overlayRoot.appendChild(fb);
      }
    }
  }

  function scheduleSyncOverlays(): void {
    if (overlaySyncScheduled || disposed) return;
    overlaySyncScheduled = true;
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (fn: () => void) => setTimeout(fn, 16);
    raf(() => {
      overlaySyncScheduled = false;
      syncHumanOverlaysNow();
    });
  }

  // Optional direct WS connection when running standalone (or explicitly requested)
  let wsClient: BridgeWsClient | null = null;
  let revision = 0;

  const enableDirectWs = options.enableDirectWs ?? !isEmbedded;
  if (enableDirectWs) {
    const searchParams =
      typeof URLSearchParams !== 'undefined' && hostWindow?.location?.search
        ? new URLSearchParams(hostWindow.location.search)
        : null;
    const bridgeWsUrl =
      options.bridgeWsUrl ?? searchParams?.get('qbotdrawWs') ?? DEFAULT_BRIDGE_WS_URL;

    wsClient = new BridgeWsClient({
      url: bridgeWsUrl,
      clientId: `drawio-plugin-${Math.random().toString(36).slice(2, 8)}`,
      frontendMode: 'self-hosted-plugin',
      token: options.token,
      createWebSocket: options.createWebSocket,
      autoReconnect: options.autoReconnect ?? true,
    });

    wsClient.setRequestHandler(async (method, params) => {
      switch (method) {
        case RPC_METHODS.CANVAS_GET_SNAPSHOT: {
          const xml = readCurrentXml(ui, mxUtilsRef);
          if (!xml) throw new Error('Unable to serialize Draw.io graph XML');
          return {
            xml,
            activePageId: resolvePageId(ui),
            selectedIds: readSelectedIds(graph),
            revision,
          };
        }
        case RPC_METHODS.CANVAS_APPLY_PATCH: {
          const parsed = CanvasApplyPatchParamsSchema.parse(params);
          const currentXml = readCurrentXml(ui, mxUtilsRef);
          const nextXml =
            parsed.resultingXml ??
            (currentXml ? applyGraphPatchToXml(currentXml, parsed.patch).xml : null);
          if (!nextXml) throw new Error('No XML available to apply patch');
          writeXmlToUi(ui, nextXml, mxUtilsRef);
          revision = parsed.revision ?? revision + 1;
          return { ok: true, revision };
        }
        case RPC_METHODS.CANVAS_EXPORT: {
          return exportActivePageForBridge(ui, CanvasExportParamsSchema.parse(params), mxUtilsRef);
        }
        case RPC_METHODS.CANVAS_HIGHLIGHT: {
          const parsed = CanvasHighlightParamsSchema.parse(params);
          applyHighlight(parsed);
          return { ok: true };
        }
        case RPC_METHODS.CANVAS_SELECT: {
          const parsed = CanvasSelectParamsSchema.parse(params);
          selectCells(parsed.ids, parsed.center);
          return { ok: true };
        }
        case RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY: {
          const parsed = CanvasSetLayerVisibilityParamsSchema.parse(params);
          setLayerVisibility(parsed.layerId, parsed.visible);
          return { ok: true };
        }
        default:
          throw new Error(`Unsupported Draw.io plugin RPC: ${method}`);
      }
    });

    wsClient.onNotification((method, params) => {
      if (method === RPC_METHODS.CANVAS_SYNC) {
        const parsed = CanvasSyncParamsSchema.safeParse(params);
        if (parsed.success) {
          writeXmlToUi(ui, parsed.data.xml, mxUtilsRef);
          revision = parsed.data.revision;
        }
      } else if (method === RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY) {
        const parsed = CanvasSetLayerVisibilityParamsSchema.safeParse(params);
        if (parsed.success) {
          setLayerVisibility(parsed.data.layerId, parsed.data.visible);
        }
      } else if (method === RPC_METHODS.CANVAS_SELECT) {
        const parsed = CanvasSelectParamsSchema.safeParse(params);
        if (parsed.success) {
          selectCells(parsed.data.ids, parsed.data.center);
        }
      } else if (method === RPC_METHODS.CANVAS_HIGHLIGHT) {
        const parsed = CanvasHighlightParamsSchema.safeParse(params);
        if (parsed.success) applyHighlight(parsed.data);
      } else if (method === RPC_METHODS.CANVAS_APPLY_PATCH) {
        const parsed = CanvasApplyPatchParamsSchema.safeParse(params);
        if (parsed.success) {
          const currentXml = readCurrentXml(ui, mxUtilsRef);
          const nextXml =
            parsed.data.resultingXml ??
            (currentXml ? applyGraphPatchToXml(currentXml, parsed.data.patch).xml : null);
          if (nextXml) {
            writeXmlToUi(ui, nextXml, mxUtilsRef);
            revision = parsed.data.revision ?? revision + 1;
          }
        }
      }
    });

    wsClient.connect();
  }

  function pushSelectionNow(): string[] {
    const selectedIds = readSelectedIds(graph);
    const pageId = resolvePageId(ui);

    postToParent({
      type: 'qbotdraw:selection_changed',
      pageId,
      selectedIds,
    });

    if (wsClient?.isConnected()) {
      wsClient.notify(RPC_METHODS.CANVAS_SELECTION_CHANGED, {
        pageId,
        selectedIds,
        revision,
      });
    }

    return selectedIds;
  }

  function handleHostPluginMessage(message: EmbedPluginMessage): void {
    const parsed = EmbedPluginMessageSchema.parse(message);
    switch (parsed.type) {
      case 'qbotdraw:highlight':
        applyHighlight({
          nodeIds: parsed.nodeIds,
          edgeIds: parsed.edgeIds,
          color: parsed.color ?? '#f59e0b',
          title: parsed.title,
          explanation: parsed.explanation,
          clearPrevious: parsed.clearPrevious ?? true,
        });
        break;
      case 'qbotdraw:select':
        selectCells(parsed.ids, parsed.center ?? true);
        break;
      case 'qbotdraw:set_layer_visibility':
        setLayerVisibility(parsed.layerId, parsed.visible);
        break;
      case 'qbotdraw:annotate_drag_move':
        handleAnnotateDragMove(parsed.x, parsed.y);
        break;
      case 'qbotdraw:annotate_drag_drop':
        handleAnnotateDragDrop(parsed.x, parsed.y);
        break;
      case 'qbotdraw:annotate_drag_cancel':
        handleAnnotateDragCancel();
        break;
      case 'qbotdraw:update_annotation_state':
        updateAnnotationStateInModel(parsed.noteId, parsed.state, parsed.agentReply);
        break;
      case 'qbotdraw:delete_annotation':
        deleteAnnotationInModel(parsed.noteId);
        break;
      default:
        break;
    }
  }

  // 1. Real-time selection listener
  const onSelectionChange = () => {
    pushSelectionNow();
  };
  graph.getSelectionModel().addListener(mxEventRef.CHANGE, onSelectionChange);

  // 2. Draw.io `embedLoaded` event (v32.7.4+ #5837) — re-sync selection, overlays & highlights
  const onEmbedLoaded = () => {
    lastKnownLabels.clear();
    for (const cell of collectModelCells(graph.model)) {
      if (isVertexCell(cell, graph.model) && isHumanCell(cell)) {
        lastKnownLabels.set(cell.id, getCellRawLabel(cell));
      }
    }
    pushSelectionNow();
    syncHumanOverlaysNow();
    if (highlightedNodeIds.size > 0 || highlightedEdgeIds.size > 0) {
      applyHighlight({
        nodeIds: Array.from(highlightedNodeIds),
        edgeIds: Array.from(highlightedEdgeIds),
        color: highlightColor,
        title: highlightTooltip,
        clearPrevious: false,
      });
    }
  };
  ui.addListener?.('embedLoaded', onEmbedLoaded);

  // 3. Model / View / Scroll listeners to keep in-card overlays synced + reset resolved cards if re-edited
  let resettingResolved = false;
  const onModelOrViewChange = () => {
    if (!resettingResolved) {
      const cells = collectModelCells(graph.model);
      for (const cell of cells) {
        if (!isVertexCell(cell, graph.model) || !isHumanCell(cell)) continue;
        const currLabel = getCellRawLabel(cell);
        const prevLabel = lastKnownLabels.get(cell.id);
        const hState = getCellAttr(cell, 'human_state');
        if (prevLabel !== undefined && prevLabel !== currLabel && hState === 'resolved') {
          lastKnownLabels.set(cell.id, currLabel);
          resettingResolved = true;
          try {
            updateAnnotationStateInModel(cell.id, 'draft');
          } finally {
            resettingResolved = false;
          }
          return;
        }
        lastKnownLabels.set(cell.id, currLabel);
      }
    }
    scheduleSyncOverlays();
  };
  graph.model.addListener?.(mxEventRef.CHANGE, onModelOrViewChange);
  graph.view?.addListener?.('scale', scheduleSyncOverlays);
  graph.view?.addListener?.('translate', scheduleSyncOverlays);
  graph.view?.addListener?.('scaleAndTranslate', scheduleSyncOverlays);
  graph.addListener?.('labelChanged', onModelOrViewChange);
  const onContainerScroll = () => scheduleSyncOverlays();
  graph.container?.addEventListener?.('scroll', onContainerScroll);

  // 4. Inbound non-string JS object postMessage listener from Workbench host
  const onWindowMessage = (ev: { data: unknown }) => {
    if (typeof ev.data !== 'object' || ev.data === null) return;
    const parsed = EmbedPluginMessageSchema.safeParse(ev.data);
    if (parsed.success) {
      handleHostPluginMessage(parsed.data);
    }
  };
  hostWindow?.addEventListener('message', onWindowMessage);

  // Seed initial known labels and render any initial human overlays
  for (const cell of collectModelCells(graph.model)) {
    if (isVertexCell(cell, graph.model) && isHumanCell(cell)) {
      lastKnownLabels.set(cell.id, getCellRawLabel(cell));
    }
  }
  syncHumanOverlaysNow();

  // Announce plugin readiness to parent Embed Workbench
  postToParent({
    type: 'qbotdraw:plugin_ready',
    pageId: resolvePageId(ui),
  });

  return {
    wsClient,
    getActiveHighlightIds() {
      return {
        nodeIds: Array.from(highlightedNodeIds),
        edgeIds: Array.from(highlightedEdgeIds),
        color: highlightColor,
      };
    },
    applyHighlight,
    clearHighlights,
    pushSelectionNow,
    handleHostPluginMessage,
    sendHumanAnnotation,
    syncHumanOverlaysNow,
    dispose() {
      disposed = true;
      clearHighlights();
      setDragHoverCell(null);
      graph.getCellStyle = originalGetCellStyle;
      graph.getSelectionModel().removeListener?.(onSelectionChange);
      graph.model.removeListener?.(onModelOrViewChange);
      graph.view?.removeListener?.(scheduleSyncOverlays);
      graph.removeListener?.(onModelOrViewChange);
      graph.container?.removeEventListener?.('scroll', onContainerScroll);
      overlayRoot?.remove();
      styleTag?.remove();
      ui.removeListener?.(onEmbedLoaded);
      hostWindow?.removeEventListener('message', onWindowMessage);
      wsClient?.disconnect();
    },
  };
}

/**
 * Auto-registers via `Draw.loadPlugin` when executed inside self-hosted Draw.io.
 * Safe no-op in Node/Vitest environments where `Draw` global is absent.
 */
export function registerWithDrawGlobal(options?: DrawioPluginOptions): boolean {
  const drawGlobal = getGlobalValue<{
    loadPlugin?: (callback: (ui: DrawioUiLike) => void) => void;
  }>('Draw');

  if (!drawGlobal || typeof drawGlobal.loadPlugin !== 'function') {
    return false;
  }

  drawGlobal.loadPlugin((ui: DrawioUiLike) => {
    installQbotDrawPlugin(ui, options);
  });
  return true;
}

// Auto-register when bundled and loaded by self-hosted Draw.io
registerWithDrawGlobal();
