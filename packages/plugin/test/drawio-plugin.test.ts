import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyMxFileXml,
  makeRpcRequest,
  makeRpcResult,
  PROTOCOL_VERSION,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import {
  DrawioHostWindowLike,
  DrawioUiLike,
  installQbotDrawPlugin,
  MxCellLike,
  registerWithDrawGlobal,
} from '../src/drawio-plugin/index.js';
import { WebSocketLike, WS_READY_STATE } from '../src/shared/ws-client.js';

function createMockDrawioUi() {
  const cells = new Map<string, MxCellLike>([
    ['n-gw', { id: 'n-gw', vertex: true, value: 'API Gateway' }],
    ['n-db', { id: 'n-db', vertex: true, value: 'Orders DB' }],
    ['e-1', { id: 'e-1', edge: true, value: 'SQL' }],
    ['layer-review-claude', { id: 'layer-review-claude', value: 'Review: Claude' }],
  ]);

  let selectedCells: MxCellLike[] = [];
  const selectionListeners = new Set<(sender: unknown, evt: unknown) => void>();
  const uiListeners = new Map<string, Set<(sender: unknown, evt: unknown) => void>>();
  const overlays = new Map<string, unknown[]>();
  const visibleMap = new Map<string, boolean>([['layer-review-claude', true]]);
  let fileXml = createEmptyMxFileXml('Page-1', 'page-1');

  const ui: DrawioUiLike = {
    currentPage: { getId: () => 'page-1' },
    getFileData: () => fileXml,
    setFileData: (xml) => {
      fileXml = xml;
    },
    addListener(eventName, fn) {
      let set = uiListeners.get(eventName);
      if (!set) {
        set = new Set();
        uiListeners.set(eventName, set);
      }
      set.add(fn);
    },
    removeListener(fn) {
      for (const set of uiListeners.values()) set.delete(fn);
    },
    editor: {
      graph: {
        model: {
          getCell: (id) => cells.get(id) ?? null,
          beginUpdate: vi.fn(),
          endUpdate: vi.fn(),
          setVisible: (cell, visible) => {
            visibleMap.set(cell.id, visible);
          },
        },
        view: {
          invalidate: vi.fn(),
          validate: vi.fn(),
        },
        getSelectionModel: () => ({
          getCells: () => selectedCells,
          addListener: (_eventName, fn) => {
            selectionListeners.add(fn);
          },
          removeListener: (fn) => {
            selectionListeners.delete(fn);
          },
        }),
        getSelectionCells: () => selectedCells,
        setSelectionCells: (next) => {
          selectedCells = next;
        },
        scrollCellToVisible: vi.fn(),
        getCellStyle: (cell, _resolve) => ({
          rounded: '1',
          strokeColor: cell.id === 'e-1' ? '#475569' : '#6c8ebf',
          strokeWidth: '1',
        }),
        addCellOverlay: (cell, overlay) => {
          const list = overlays.get(cell.id) ?? [];
          list.push(overlay);
          overlays.set(cell.id, list);
          return overlay;
        },
        removeCellOverlay: (cell, overlay) => {
          const list = overlays.get(cell.id) ?? [];
          overlays.set(
            cell.id,
            list.filter((o) => o !== overlay),
          );
          return overlay;
        },
        refresh: vi.fn(),
      },
    },
  };

  return {
    ui,
    cells,
    overlays,
    visibleMap,
    getXml: () => fileXml,
    triggerSelection(ids: string[]) {
      selectedCells = ids.map((id) => cells.get(id)!).filter(Boolean);
      for (const fn of selectionListeners) fn(ui.editor.graph.getSelectionModel(), {});
    },
    triggerEmbedLoaded() {
      const set = uiListeners.get('embedLoaded');
      if (set) {
        for (const fn of set) fn(ui, { action: 'load' });
      }
    },
  };
}

function createMockHostWindow() {
  const parentPosts: Array<{ message: unknown; origin: string }> = [];
  const listeners = new Set<(ev: { data: unknown; origin?: string }) => void>();

  const hostWindow: DrawioHostWindowLike = {
    parent: {
      postMessage(message, targetOrigin) {
        parentPosts.push({ message, origin: targetOrigin });
      },
    },
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
  };

  return {
    hostWindow,
    parentPosts,
    dispatchMessage(data: unknown) {
      for (const fn of listeners) fn({ data });
    },
  };
}

class FakeCellOverlay {
  constructor(
    public readonly image: unknown,
    public readonly tooltip?: string,
  ) {}
}

describe('Self-Hosted Draw.io Native Plugin (Draw.loadPlugin)', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).Draw;
  });

  it('guards gracefully when Draw global is missing and registers via Draw.loadPlugin when present', () => {
    expect(registerWithDrawGlobal()).toBe(false);

    const registered: Array<(ui: DrawioUiLike) => void> = [];
    (globalThis as Record<string, unknown>).Draw = {
      loadPlugin: (cb: (ui: DrawioUiLike) => void) => {
        registered.push(cb);
      },
    };

    expect(registerWithDrawGlobal({ enableDirectWs: false })).toBe(true);
    expect(registered).toHaveLength(1);
  });

  it('hooks selectionModel, embedLoaded, non-string postMessage, and view-only overlays without dirtying XML styles', () => {
    const mock = createMockDrawioUi();
    const win = createMockHostWindow();

    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: win.hostWindow,
      enableDirectWs: false,
      mxEventRef: { CHANGE: 'change' },
      mxCellOverlayCtor: FakeCellOverlay,
    });

    // 1. Announces plugin_ready as a non-string JS object postMessage
    expect(win.parentPosts[0]?.message).toEqual({
      type: 'qbotdraw:plugin_ready',
      pageId: 'page-1',
    });
    expect(typeof win.parentPosts[0]?.message).toBe('object');

    // 2. Selection change emits qbotdraw:selection_changed object message
    mock.triggerSelection(['n-gw', 'e-1']);
    expect(win.parentPosts[1]?.message).toEqual({
      type: 'qbotdraw:selection_changed',
      pageId: 'page-1',
      selectedIds: ['n-gw', 'e-1'],
    });

    // 3. Inbound non-string postMessage highlights cells view-only (resolve !== false)
    win.dispatchMessage({
      type: 'qbotdraw:highlight',
      nodeIds: ['n-gw'],
      edgeIds: ['e-1'],
      color: '#f59e0b',
      title: 'Step 1',
      explanation: 'Gateway forwards request',
    });

    const gwCell = mock.cells.get('n-gw')!;
    const edgeCell = mock.cells.get('e-1')!;

    // Rendered style (resolve !== false) gets transient highlight
    expect(mock.ui.editor.graph.getCellStyle(gwCell, true)).toMatchObject({
      strokeColor: '#f59e0b',
      strokeWidth: '3',
      shadow: '1',
    });
    expect(mock.ui.editor.graph.getCellStyle(edgeCell, true)).toMatchObject({
      strokeColor: '#f59e0b',
      strokeWidth: '3',
    });

    // CRITICAL: Stored/export style (resolve === false) remains completely clean!
    expect(mock.ui.editor.graph.getCellStyle(gwCell, false)).toEqual({
      rounded: '1',
      strokeColor: '#6c8ebf',
      strokeWidth: '1',
    });
    expect(mock.ui.editor.graph.getCellStyle(edgeCell, false)).toEqual({
      rounded: '1',
      strokeColor: '#475569',
      strokeWidth: '1',
    });

    // mxCellOverlay attached for view-only badge
    expect(mock.overlays.get('n-gw')).toHaveLength(1);

    // 4. embedLoaded re-emits selection & preserves active overlays
    const beforeCount = win.parentPosts.length;
    mock.triggerEmbedLoaded();
    expect(win.parentPosts.length).toBe(beforeCount + 1);
    expect(win.parentPosts[win.parentPosts.length - 1]?.message).toMatchObject({
      type: 'qbotdraw:selection_changed',
      selectedIds: ['n-gw', 'e-1'],
    });
    expect(plugin.getActiveHighlightIds().nodeIds).toEqual(['n-gw']);

    // 5. Inbound non-string postMessage for layer visibility & selection
    win.dispatchMessage({
      type: 'qbotdraw:set_layer_visibility',
      layerId: 'layer-review-claude',
      visible: false,
    });
    expect(mock.visibleMap.get('layer-review-claude')).toBe(false);

    win.dispatchMessage({
      type: 'qbotdraw:select',
      ids: ['n-db'],
      center: true,
    });
    expect(mock.ui.editor.graph.getSelectionCells?.().map((c) => c.id)).toEqual(['n-db']);

    // 6. Clear highlights & dispose restore original graph.getCellStyle
    plugin.clearHighlights();
    expect(mock.overlays.get('n-gw')).toEqual([]);
    expect(mock.ui.editor.graph.getCellStyle(gwCell, true).strokeColor).toBe('#6c8ebf');

    plugin.dispose();
  });

  it('syncs selection and applies remote patches over live WebSocket when standalone', async () => {
    const mock = createMockDrawioUi();
    const sent: Array<Record<string, unknown>> = [];

    const wsMock: WebSocketLike = {
      readyState: WS_READY_STATE.CONNECTING,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send(data: string) {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      },
      close() {
        (this as { readyState: number }).readyState = WS_READY_STATE.CLOSED;
      },
    };

    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: null,
      enableDirectWs: true,
      autoReconnect: false,
      createWebSocket: () => wsMock,
    });

    (wsMock as { readyState: number }).readyState = WS_READY_STATE.OPEN;
    wsMock.onopen?.();
    const helloId = sent[0]!.id as number;
    wsMock.onmessage?.({
      data: JSON.stringify(
        makeRpcResult(helloId, {
          protocolVersion: PROTOCOL_VERSION,
          bridgeVersion: '0.1.0',
          sessionId: 'plugin-sess',
          providers: [],
        }),
      ),
    });
    await new Promise((r) => setTimeout(r, 0));

    // Selection pushes canvas.selection_changed over WS
    mock.triggerSelection(['n-gw']);
    expect(
      sent.some(
        (m) =>
          m.method === RPC_METHODS.CANVAS_SELECTION_CHANGED &&
          (m.params as { selectedIds: string[] }).selectedIds[0] === 'n-gw',
      ),
    ).toBe(true);

    // Bridge sends canvas.apply_patch RPC -> plugin updates file XML
    wsMock.onmessage?.({
      data: JSON.stringify(
        makeRpcRequest(77, RPC_METHODS.CANVAS_APPLY_PATCH, {
          patch: {
            schemaVersion: '1.0',
            patchId: 'p-1',
            mode: 'draft',
            ops: [{ op: 'add_node', id: 'n-new', label: 'New Worker', kind: 'service' }],
          },
          revision: 5,
        }),
      ),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.getXml()).toContain('New Worker');
    expect(sent.find((m) => m.id === 77)?.result).toEqual({ ok: true, revision: 5 });

    // Bridge broadcasts canvas.sync (e.g., undo/reload) -> plugin updates XML without echo
    const restoredXml = createEmptyMxFileXml('Restored Page', 'page-1');
    const sentBeforeSync = sent.length;
    wsMock.onmessage?.({
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: RPC_METHODS.CANVAS_SYNC,
        params: {
          xml: restoredXml,
          activePageId: 'page-1',
          selectedIds: [],
          revision: 6,
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(mock.getXml()).toBe(restoredXml);
    expect(sent.length).toBe(sentBeforeSync);

    // Bridge broadcasts canvas.set_layer_visibility -> plugin toggles layer visibility
    wsMock.onmessage?.({
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY,
        params: {
          layerId: 'layer-review-claude',
          visible: false,
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(mock.visibleMap.get('layer-review-claude')).toBe(false);

    plugin.dispose();
  });
});
