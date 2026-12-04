import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyMxFileXml,
  EDGE_KIND_CATALOG,
  getEdgePreset,
  getNodePreset,
  getZonePreset,
  HITL_NODE_CATALOG,
  HITL_ZONE_CATALOG,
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
    dispatchMessage(data: unknown, origin?: string) {
      for (const fn of listeners) fn({ data, origin });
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

  it('supports drag-to-node hover/drop annotation creation, one-time send button state, feedback, resolved, and edit-reset', () => {
    const mock = createMockDrawioUi();
    const win = createMockHostWindow();
    const modelListeners = new Set<() => void>();
    const gwCell = mock.cells.get('n-gw')!;
    gwCell.geometry = { x: 100, y: 80, width: 140, height: 60 };

    const g = mock.ui.editor.graph;
    g.getDefaultParent = () => ({ id: '1' });
    g.getCellAt = (x, y) => (x >= 100 && x <= 240 && y >= 80 && y <= 140 ? gwCell : null);
    g.startEditingAtCell = vi.fn();
    g.stopEditing = vi.fn();
    g.model.addListener = (_ev, fn) => {
      modelListeners.add(fn as () => void);
    };
    g.model.getRoot = () => ({ id: '0', children: Array.from(mock.cells.values()) });
    g.model.setStyle = (cell, style) => {
      cell.style = style;
    };
    g.insertVertex = (_parent, id, value, x, y, width, height, style) => {
      const cellId = id ?? `v-${mock.cells.size}`;
      const cell: MxCellLike = {
        id: cellId,
        vertex: true,
        value,
        style,
        parent: { id: 'layer-human-notes' },
        geometry: { x, y, width, height },
      };
      mock.cells.set(cellId, cell);
      return cell;
    };
    g.insertEdge = (_parent, id, value, source, target, style) => {
      const cellId = id ?? `e-${mock.cells.size}`;
      const cell: MxCellLike = {
        id: cellId,
        edge: true,
        value,
        source,
        target,
        style,
        parent: { id: 'layer-human-notes' },
      };
      mock.cells.set(cellId, cell);
      return cell;
    };
    g.getEdges = (cell) =>
      Array.from(mock.cells.values()).filter(
        (c) => c.edge && (c.source === cell || c.target === cell),
      );

    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: win.hostWindow,
      enableDirectWs: false,
    });

    // 1. Hover over n-gw highlights it view-only & emits hover message
    win.dispatchMessage({ type: 'qbotdraw:annotate_drag_move', x: 150, y: 100 });
    expect(g.getCellStyle(gwCell, true)).toMatchObject({ strokeColor: '#d97706', strokeWidth: '4' });
    expect(win.parentPosts.some((p) => (p.message as { targetId?: string }).targetId === 'n-gw')).toBe(
      true,
    );

    // 2. Drop on n-gw creates bound note + arrow and triggers inline edit
    win.dispatchMessage({ type: 'qbotdraw:annotate_drag_drop', x: 150, y: 100 });
    const createdNote = Array.from(mock.cells.values()).find((c) => c.id.startsWith('human-note-'))!;
    const createdArrow = Array.from(mock.cells.values()).find((c) => c.id.startsWith('human-arrow-'))!;
    expect(createdNote).toBeDefined();
    expect(createdArrow).toBeDefined();
    expect(createdArrow.source).toBe(createdNote);
    expect(createdArrow.target).toBe(gwCell);
    expect((createdNote.value as { getAttribute: (k: string) => string }).getAttribute('human_state')).toBe(
      'draft',
    );

    // Empty text triggers editing instead of sending
    expect(plugin.sendHumanAnnotation(createdNote.id)).toBe(false);
    expect(g.startEditingAtCell).toHaveBeenCalled();

    // Write user opinion and send once -> transitions to sending & posts to host
    (createdNote.value as { setAttribute: (k: string, v: string) => void }).setAttribute(
      'label',
      '请给网关加上限流',
    );
    expect(plugin.sendHumanAnnotation(createdNote.id)).toBe(true);
    expect((createdNote.value as { getAttribute: (k: string) => string }).getAttribute('human_state')).toBe(
      'sending',
    );
    const sendMsg = win.parentPosts.find(
      (p) => (p.message as { type?: string }).type === 'qbotdraw:send_annotation_to_agent',
    );
    expect(sendMsg?.message).toMatchObject({
      type: 'qbotdraw:send_annotation_to_agent',
      noteId: createdNote.id,
      targetId: 'n-gw',
      text: '请给网关加上限流',
    });

    // 3. Agent feedback updates state back to feedback + stores agent_reply
    win.dispatchMessage({
      type: 'qbotdraw:update_annotation_state',
      noteId: createdNote.id,
      state: 'feedback',
      agentReply: '需要按 IP 还是按 UID 限流？',
    });
    expect((createdNote.value as { getAttribute: (k: string) => string }).getAttribute('human_state')).toBe(
      'feedback',
    );
    expect((createdNote.value as { getAttribute: (k: string) => string }).getAttribute('agent_reply')).toBe(
      '需要按 IP 还是按 UID 限流？',
    );

    // 4. Agent resolved marks note green; manual label edit resets it back to draft
    win.dispatchMessage({
      type: 'qbotdraw:update_annotation_state',
      noteId: createdNote.id,
      state: 'resolved',
      agentReply: '已添加限流规则',
    });
    expect(createdNote.style).toContain('#16a34a');
    expect(createdArrow.style).toContain('#16a34a');

    (createdNote.value as { setAttribute: (k: string, v: string) => void }).setAttribute(
      'label',
      '再加一个黑名单',
    );
    for (const fn of modelListeners) fn();
    expect((createdNote.value as { getAttribute: (k: string) => string }).getAttribute('human_state')).toBe(
      'draft',
    );
    expect(createdNote.style).toContain('#d97706');

    plugin.dispose();
  });
});


function enableHitlInsertion(mock: ReturnType<typeof createMockDrawioUi>) {
  const graph = mock.ui.editor.graph;
  graph.getDefaultParent = () => ({ id: '1' });
  graph.setSelectionCell = (cell) => graph.setSelectionCells?.([cell]);
  graph.startEditingAtCell = vi.fn();
  graph.insertVertex = (parent, id, value, x, y, width, height, style) => {
    const cell: MxCellLike = {
      id: id ?? `hitl-generated-${mock.cells.size}`,
      vertex: true,
      value,
      style,
      parent: parent ?? null,
      geometry: { x, y, width, height },
    };
    mock.cells.set(cell.id, cell);
    return cell;
  };
  return graph;
}

function readWrapperAttr(cell: MxCellLike, attr: string): string | null {
  return (cell.value as { getAttribute(name: string): string | null }).getAttribute(attr);
}

describe('Draw.io native HITL palette and drag-drop', () => {
  it('registers qbotdraw-hitl nodes, semantic edges, and swimlane/boundary zones', () => {
    const mock = createMockDrawioUi();
    const addPaletteFunctions = vi.fn();
    const createVertexTemplateEntry = vi.fn(
      (
        style: string,
        width: number,
        height: number,
        value: unknown,
        title: string,
        _showLabel?: boolean,
        _showTitle?: boolean,
        tags?: string,
      ) => ({ style, width, height, value, title, tags }),
    );
    const createEdgeTemplateEntry = vi.fn(
      (
        style: string,
        width: number,
        height: number,
        value: unknown,
        title: string,
        _showLabel?: boolean,
        tags?: string,
      ) => ({ edge: true, style, width, height, value, title, tags }),
    );
    mock.ui.sidebar = {
      addPaletteFunctions,
      createVertexTemplateEntry,
      createEdgeTemplateEntry,
    };

    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: null,
      enableDirectWs: false,
      diagramTheme: 'blueprint',
    });

    expect(HITL_NODE_CATALOG).toHaveLength(12);
    expect(addPaletteFunctions).toHaveBeenCalledTimes(3);
    expect(addPaletteFunctions).toHaveBeenNthCalledWith(
      1,
      'qbotdraw-hitl',
      '人机交互逻辑 · 节点 (qbotdraw)',
      true,
      expect.any(Array),
    );
    expect(addPaletteFunctions).toHaveBeenNthCalledWith(
      2,
      'qbotdraw-hitl-edges',
      '人机交互逻辑 · 关系连线',
      false,
      expect.any(Array),
    );
    expect(addPaletteFunctions).toHaveBeenNthCalledWith(
      3,
      'qbotdraw-hitl-zones',
      '人机交互逻辑 · 泳道与边界',
      false,
      expect.any(Array),
    );

    const fns = addPaletteFunctions.mock.calls[0]?.[3] as Array<() => unknown>;
    expect(fns).toHaveLength(12);
    const templates = fns.map((fn) => fn() as {
      style: string;
      width: number;
      height: number;
      value: unknown;
      title: string;
    });
    const expectedRoles = {
      human: 'human',
      ai: 'ai',
      team: 'hybrid',
      tool: 'system',
      system: 'system',
    } as const;
    const expectedPolicies = {
      none: 'auto',
      optional: 'confirm',
      required: 'approve_required',
    } as const;

    templates.forEach((template, index) => {
      const entry = HITL_NODE_CATALOG[index]!;
      const preset = getNodePreset(entry.kind, 'blueprint');
      const cell = { id: `template-${index}`, value: template.value };
      expect(template.title).toBe(`${entry.name} / ${entry.nameZh}`);
      expect(template.style).toBe(preset.style);
      expect(template.width).toBe(preset.width);
      expect(template.height).toBe(preset.height);
      expect(readWrapperAttr(cell, 'label')).toBe(entry.name);
      expect(readWrapperAttr(cell, 'qbotdraw_kind')).toBe(entry.kind);
      expect(readWrapperAttr(cell, 'actor_role')).toBe(expectedRoles[entry.defaultActorRole]);
      expect(readWrapperAttr(cell, 'hitl_policy')).toBe(expectedPolicies[entry.defaultHitlPolicy]);
    });

    const edgeFns = addPaletteFunctions.mock.calls[1]?.[3] as Array<() => unknown>;
    expect(edgeFns).toHaveLength(EDGE_KIND_CATALOG.length);
    edgeFns.forEach((fn, index) => {
      const entry = EDGE_KIND_CATALOG[index]!;
      const preset = getEdgePreset(entry.edgeKind, 'blueprint');
      const tpl = fn() as { style: string; width: number; height: number; value: unknown; title: string };
      expect(tpl.style).toBe(preset.style);
      expect(tpl.width).toBe(80);
      expect(tpl.height).toBe(40);
      expect(readWrapperAttr({ id: `edge-${index}`, value: tpl.value }, 'qbotdraw_edge_kind')).toBe(entry.edgeKind);
    });

    const zoneFns = addPaletteFunctions.mock.calls[2]?.[3] as Array<() => unknown>;
    expect(zoneFns).toHaveLength(HITL_ZONE_CATALOG.length);
    zoneFns.forEach((fn, index) => {
      const entry = HITL_ZONE_CATALOG[index]!;
      const preset = getZonePreset(entry.kind, 'blueprint');
      const tpl = fn() as { style: string; width: number; height: number; value: unknown; title: string };
      expect(tpl.style).toBe(preset.style);
      expect(tpl.width).toBe(preset.width);
      expect(tpl.height).toBe(preset.height);
      expect(readWrapperAttr({ id: `zone-${index}`, value: tpl.value }, 'qbotdraw_kind')).toBe(entry.kind);
    });

    expect(createVertexTemplateEntry).toHaveBeenCalledTimes(HITL_NODE_CATALOG.length + HITL_ZONE_CATALOG.length);
    expect(createEdgeTemplateEntry).toHaveBeenCalledTimes(EDGE_KIND_CATALOG.length);
    expect(createEdgeTemplateEntry.mock.calls[0]?.[5]).toBe(true);
    expect(createEdgeTemplateEntry.mock.calls[0]?.[6]).toContain('qbotdraw hitl edge relation');
    plugin.dispose();
  });

  it('re-registers all three HITL palettes on refresh_libraries without duplicating them', () => {
    const mock = createMockDrawioUi();
    const addPaletteFunctions = vi.fn();
    const removePalette = vi.fn(() => true);
    mock.ui.sidebar = { addPaletteFunctions, removePalette };
    const plugin = installQbotDrawPlugin(mock.ui, { hostWindow: null, enableDirectWs: false });
    expect(addPaletteFunctions).toHaveBeenCalledTimes(3);
    expect(removePalette).not.toHaveBeenCalled();

    plugin.handleHostPluginMessage({ type: 'qbotdraw:refresh_libraries', libraryUrls: ['http://127.0.0.1:17734/api/libraries/hitl.xml'] });
    expect(removePalette).toHaveBeenCalledWith('qbotdraw-hitl');
    expect(removePalette).toHaveBeenCalledWith('qbotdraw-hitl-edges');
    expect(removePalette).toHaveBeenCalledWith('qbotdraw-hitl-zones');
    expect(addPaletteFunctions).toHaveBeenCalledTimes(6);
    plugin.dispose();

    // Sidebars that cannot remove a palette keep the original instead of duplicating it.
    const legacy = createMockDrawioUi();
    const legacyAdd = vi.fn();
    legacy.ui.sidebar = { addPaletteFunctions: legacyAdd };
    const legacyPlugin = installQbotDrawPlugin(legacy.ui, { hostWindow: null, enableDirectWs: false });
    legacyPlugin.handleHostPluginMessage({ type: 'qbotdraw:refresh_libraries' });
    expect(legacyAdd).toHaveBeenCalledTimes(3);
    legacyPlugin.dispose();
  });

  it('passes real Draw.io vertex and edge template factories directly without double-wrapping', () => {
    const mock = createMockDrawioUi();
    const palettes: Record<string, unknown> = {};
    const renderedByPalette: Record<string, Array<{
      nodeType: number;
      tagName: string;
      style: string;
      width: number;
      height: number;
      value: unknown;
      title: string;
      tags?: string;
    }>> = {};

    const createVertexTemplateEntry = vi.fn(
      (
        style: string,
        width: number,
        height: number,
        value: unknown,
        title: string,
        _showLabel?: boolean,
        _showTitle?: boolean,
        tags?: string,
      ) =>
        () => ({
          nodeType: 1,
          tagName: 'A',
          style,
          width,
          height,
          value,
          title,
          tags,
        }),
    );

    const createEdgeTemplateEntry = vi.fn(
      (
        style: string,
        width: number,
        height: number,
        value: unknown,
        title: string,
        _showLabel?: boolean,
        tags?: string,
      ) =>
        () => ({
          nodeType: 1,
          tagName: 'A',
          style,
          width,
          height,
          value,
          title,
          tags,
        }),
    );

    // Mirrors real Draw.io Sidebar.prototype.addPaletteFunctions: invokes fn(container) and expects a DOM Node, not a function
    const addPaletteFunctions = vi.fn(
      (id: string, _title: string, _expand: boolean, fns: Array<() => unknown>) => {
        palettes[id] = [];
        renderedByPalette[id] = [];
        for (const fn of fns) {
          const domNode = fn();
          expect(typeof domNode).not.toBe('function');
          expect(domNode).toMatchObject({ nodeType: 1, tagName: 'A' });
          renderedByPalette[id]!.push(domNode as (typeof renderedByPalette)[string][number]);
        }
      },
    );

    const removePalette = vi.fn((id: string) => {
      if (palettes[id]) {
        delete palettes[id];
        return true;
      }
      return false;
    });

    mock.ui.sidebar = {
      palettes,
      addPaletteFunctions,
      createVertexTemplateEntry,
      createEdgeTemplateEntry,
      removePalette,
    };

    const plugin = installQbotDrawPlugin(mock.ui, { hostWindow: null, enableDirectWs: false });
    expect(addPaletteFunctions).toHaveBeenCalledTimes(3);
    expect(renderedByPalette['qbotdraw-hitl']).toHaveLength(HITL_NODE_CATALOG.length);
    expect(renderedByPalette['qbotdraw-hitl-edges']).toHaveLength(EDGE_KIND_CATALOG.length);
    expect(renderedByPalette['qbotdraw-hitl-zones']).toHaveLength(HITL_ZONE_CATALOG.length);

    // Simulate Draw.io sidebar.refresh() wiping `palettes`, followed by `embedLoaded`
    delete palettes['qbotdraw-hitl'];
    delete palettes['qbotdraw-hitl-edges'];
    delete palettes['qbotdraw-hitl-zones'];
    mock.triggerEmbedLoaded();
    expect(removePalette).not.toHaveBeenCalled();
    expect(addPaletteFunctions).toHaveBeenCalledTimes(6);
    expect(palettes['qbotdraw-hitl']).toBeDefined();
    expect(palettes['qbotdraw-hitl-edges']).toBeDefined();
    expect(palettes['qbotdraw-hitl-zones']).toBeDefined();
    plugin.dispose();
  });

  it('inserts a HITL node near its neighbor with preset style, metadata, selection, and inline editing', () => {
    const mock = createMockDrawioUi();
    const graph = enableHitlInsertion(mock);
    const nearCell = mock.cells.get('n-gw')!;
    nearCell.geometry = { x: 100, y: 80, width: 140, height: 60 };
    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: null,
      enableDirectWs: false,
      diagramTheme: 'high-contrast',
    });

    plugin.handleHostPluginMessage({
      type: 'qbotdraw:insert_hitl_node',
      kind: 'approval_gate',
      label: 'Release approval',
      nearNodeId: 'n-gw',
    });

    const created = Array.from(mock.cells.values()).find((cell) =>
      cell.id.startsWith('hitl-approval_gate-'),
    )!;
    const preset = getNodePreset('approval_gate', 'high-contrast');
    expect(created.geometry).toEqual({ x: 288, y: 80, width: 192, height: 68 });
    expect(created.style).toBe(preset.style);
    expect(readWrapperAttr(created, 'label')).toBe('Release approval');
    expect(readWrapperAttr(created, 'qbotdraw_kind')).toBe('approval_gate');
    expect(readWrapperAttr(created, 'actor_role')).toBe('human');
    expect(readWrapperAttr(created, 'hitl_policy')).toBe('approve_required');
    expect(graph.getSelectionCells?.()).toEqual([created]);
    expect(graph.startEditingAtCell).toHaveBeenCalledWith(created);
    plugin.dispose();
  });

  it('centers drag-drop nodes in graph coordinates, clears hover, and starts editing after 20ms', () => {
    vi.useFakeTimers();
    try {
      const mock = createMockDrawioUi();
      const graph = enableHitlInsertion(mock);
      graph.view!.scale = 2;
      graph.view!.translate = { x: 10, y: 20 };
      const hoverCell = mock.cells.get('n-gw')!;
      graph.getCellAt = () => hoverCell;
      const plugin = installQbotDrawPlugin(mock.ui, {
        hostWindow: null,
        enableDirectWs: false,
        diagramTheme: 'blueprint',
      });

      plugin.handleHostPluginMessage({ type: 'qbotdraw:hitl_drag_move', kind: 'mcp_tool', x: 400, y: 300 });
      expect(graph.getCellStyle(hoverCell, true)).toMatchObject({ strokeColor: '#d97706', strokeWidth: '4' });
      plugin.handleHostPluginMessage({ type: 'qbotdraw:hitl_drag_cancel' });
      expect(graph.getCellStyle(hoverCell, true).strokeColor).toBe('#6c8ebf');
      expect(() =>
        plugin.handleHostPluginMessage({ type: 'qbotdraw:refresh_libraries', libraryUrls: ['/api/libraries/hitl.xml'] }),
      ).not.toThrow();

      plugin.handleHostPluginMessage({ type: 'qbotdraw:hitl_drag_drop', kind: 'mcp_tool', x: 400, y: 300 });
      const created = Array.from(mock.cells.values()).find((cell) => cell.id.startsWith('hitl-mcp_tool-'))!;
      const preset = getNodePreset('mcp_tool', 'blueprint');
      expect(created.geometry).toEqual({ x: 90, y: 100, width: 200, height: 60 });
      expect(created.style).toBe(preset.style);
      expect(readWrapperAttr(created, 'qbotdraw_kind')).toBe('mcp_tool');
      expect(readWrapperAttr(created, 'actor_role')).toBe('system');
      expect(readWrapperAttr(created, 'hitl_policy')).toBe('confirm');
      expect(graph.getSelectionCells?.()).toEqual([created]);
      expect(graph.startEditingAtCell).not.toHaveBeenCalled();
      vi.advanceTimersByTime(19);
      expect(graph.startEditingAtCell).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(graph.startEditingAtCell).toHaveBeenCalledWith(created);
      plugin.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects untrusted host origins when configured and removes the listener on dispose', () => {
    const mock = createMockDrawioUi();
    const win = createMockHostWindow();
    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: win.hostWindow,
      enableDirectWs: false,
      allowedHostOrigins: ['http://127.0.0.1:17734'],
    });
    const message = {
      type: 'qbotdraw:highlight' as const,
      nodeIds: ['n-gw'],
      edgeIds: [],
    };

    win.dispatchMessage(message, 'https://evil.example');
    win.dispatchMessage(message);
    expect(plugin.getActiveHighlightIds().nodeIds).toEqual([]);
    win.dispatchMessage(message, 'http://127.0.0.1:17734');
    expect(plugin.getActiveHighlightIds().nodeIds).toEqual(['n-gw']);

    plugin.dispose();
    win.dispatchMessage(message, 'http://127.0.0.1:17734');
    expect(plugin.getActiveHighlightIds().nodeIds).toEqual([]);
  });

  it('pushes updated pageId on Draw.io editor pageSelected event and cleans up on dispose', () => {
    const mock = createMockDrawioUi();
    const win = createMockHostWindow();
    const editorListeners = new Set<(sender: unknown, evt: unknown) => void>();
    mock.ui.editor.addListener = (_eventName, fn) => {
      editorListeners.add(fn);
    };
    mock.ui.editor.removeListener = (fn) => {
      editorListeners.delete(fn);
    };
    let currentPageId = 'page-1';
    mock.ui.currentPage = { getId: () => currentPageId };

    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: win.hostWindow,
      enableDirectWs: false,
    });
    expect(win.parentPosts.at(-1)?.message).toEqual({
      type: 'qbotdraw:plugin_ready',
      pageId: 'page-1',
    });

    currentPageId = 'page-2';
    for (const fn of editorListeners) fn(mock.ui.editor, {});
    expect(win.parentPosts.at(-1)?.message).toEqual({
      type: 'qbotdraw:selection_changed',
      pageId: 'page-2',
      selectedIds: [],
    });

    plugin.dispose();
    expect(editorListeners.size).toBe(0);
  });
});
