import {
  applyGraphPatchToXml,
  CanvasApplyPatchParamsSchema,
  CanvasHighlightParams,
  CanvasHighlightParamsSchema,
  CanvasSelectParamsSchema,
  CanvasSetLayerVisibilityParamsSchema,
  CanvasSyncParamsSchema,
  EmbedPluginMessage,
  EmbedPluginMessageSchema,
  RPC_METHODS,
} from '@qbotdraw/protocol';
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
  parent?: MxCellLike | null;
  isVertex?: () => boolean;
  isEdge?: () => boolean;
}

export interface MxGraphModelLike {
  getCell(id: string): MxCellLike | null | undefined;
  beginUpdate?: () => void;
  endUpdate?: () => void;
  setVisible?: (cell: MxCellLike, visible: boolean) => void;
}

export interface MxSelectionModelLike {
  cells?: MxCellLike[];
  getCells?: () => MxCellLike[];
  addListener(eventName: string, fn: (sender: unknown, evt: unknown) => void): void;
  removeListener?: (fn: (sender: unknown, evt: unknown) => void) => void;
}

export interface MxViewLike {
  invalidate?: (cell?: MxCellLike, recurse?: boolean, includeEdges?: boolean) => void;
  validate?: () => void;
}

export interface MxGraphLike {
  model: MxGraphModelLike;
  view?: MxViewLike;
  getSelectionModel(): MxSelectionModelLike;
  getSelectionCells?: () => MxCellLike[];
  setSelectionCells?: (cells: MxCellLike[]) => void;
  scrollCellToVisible?: (cell: MxCellLike, center?: boolean) => void;
  getCellStyle(cell: MxCellLike, resolve?: boolean): Record<string, string>;
  addCellOverlay?: (cell: MxCellLike, overlay: unknown) => unknown;
  removeCellOverlay?: (cell: MxCellLike, overlay: unknown) => unknown;
  refresh?: (cell?: MxCellLike) => void;
}

export interface DrawioEditorLike {
  graph: MxGraphLike;
  getGraphXml?: () => Element | string;
  setGraphXml?: (node: Element | string) => void;
}

export interface DrawioUiLike {
  editor: DrawioEditorLike;
  currentPage?: { getId?: () => string; id?: string };
  addListener?: (eventName: string, fn: (sender: unknown, evt: unknown) => void) => void;
  removeListener?: (fn: (sender: unknown, evt: unknown) => void) => void;
  getFileData?: (forceXml?: boolean) => string;
  setFileData?: (xml: string) => void;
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

/**
 * Installs the qbotdraw native hooks onto a Draw.io `EditorUi` instance:
 * 1. Real-time `selectionModel` listener -> non-string JS object `postMessage` (`qbotdraw:selection_changed`) + WS sync.
 * 2. `embedLoaded` event listener (`jgraph/drawio#5837`) -> re-emits selection & re-applies transient overlays after `load`/`merge`/`patch`.
 * 3. View-only Dry-Run highlights via wrapped `graph.getCellStyle(cell, resolve)` (strictly guarding `resolve !== false` so saved/exported XML is NEVER dirtied!) + `addCellOverlay`.
 * 4. Optional live WebSocket RPC sync with `@qbotdraw/bridge`.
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
  const mxUtilsRef =
    options.mxUtilsRef ??
    getGlobalValue<{
      getXml?: (node: unknown) => string;
      parseXml?: (xml: string) => { documentElement: Element };
    }>('mxUtils');

  const isEmbedded = Boolean(hostWindow && hostWindow.parent && hostWindow.parent !== (hostWindow as unknown));

  // Transient highlight state (view-only: NEVER persisted into mxCell.style or XML!)
  const highlightedNodeIds = new Set<string>();
  const highlightedEdgeIds = new Set<string>();
  let highlightColor = '#f59e0b';
  let highlightTooltip: string | undefined;
  const activeOverlays = new Map<string, { cell: MxCellLike; overlay: unknown }>();

  // Wrap graph.getCellStyle with strict `resolve !== false` guard (Draw.io #5837 pattern)
  const originalGetCellStyle = graph.getCellStyle.bind(graph);
  graph.getCellStyle = (cell: MxCellLike, resolve?: boolean): Record<string, string> => {
    const baseStyle = originalGetCellStyle(cell, resolve);
    // CRITICAL: When resolve === false, Draw.io is reading the stored model style for
    // XML export, serialization, or Copy Style. Never inject transient highlights!
    if (resolve === false || !cell || typeof cell.id !== 'string') {
      return baseStyle;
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
      default:
        break;
    }
  }

  // 1. Real-time selection listener
  const onSelectionChange = () => {
    pushSelectionNow();
  };
  graph.getSelectionModel().addListener(mxEventRef.CHANGE, onSelectionChange);

  // 2. Draw.io `embedLoaded` event (v32.7.4+ #5837) — re-sync selection & re-apply overlays
  const onEmbedLoaded = () => {
    pushSelectionNow();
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

  // 3. Inbound non-string JS object postMessage listener from Workbench host
  const onWindowMessage = (ev: { data: unknown }) => {
    if (typeof ev.data !== 'object' || ev.data === null) return;
    const parsed = EmbedPluginMessageSchema.safeParse(ev.data);
    if (parsed.success) {
      handleHostPluginMessage(parsed.data);
    }
  };
  hostWindow?.addEventListener('message', onWindowMessage);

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
    dispose() {
      clearHighlights();
      graph.getCellStyle = originalGetCellStyle;
      graph.getSelectionModel().removeListener?.(onSelectionChange);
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
