import { describe, expect, it, vi } from 'vitest';
import {
  createEmptyMxFileXml,
  makeRpcNotification,
  makeRpcResult,
  PROTOCOL_VERSION,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import {
  DrawioHostWindowLike,
  DrawioUiLike,
  installQbotDrawPlugin,
  MxCellLike,
} from '../src/drawio-plugin/index.js';
import { BridgeWsClient, WebSocketLike, WS_READY_STATE } from '../src/shared/ws-client.js';
import { createDemoArchitectureXml } from '../src/shared/xml-helpers.js';
import { WorkbenchStateController } from '../src/workbench/state.js';

/**
 * Regression: with two Workbenches on one Bridge, a single selection bounced
 * between them forever. Each hop re-applied the same selection (mxGraph fires
 * CHANGE even when nothing changed) and re-centered the viewport on it, so the
 * canvas shook until the selected cell was deleted.
 */

/** Graph mock that, like mxGraphSelectionModel, fires CHANGE on every setCells. */
function createEchoingFrontend() {
  const cells = new Map<string, MxCellLike>([
    ['n-a', { id: 'n-a', vertex: true, value: 'A' }],
    ['n-b', { id: 'n-b', vertex: true, value: 'B' }],
  ]);
  let selected: MxCellLike[] = [];
  const selectionListeners = new Set<(sender: unknown, evt: unknown) => void>();
  const fireSelectionChange = () => {
    for (const fn of selectionListeners) fn(null, {});
  };
  const setSelectionCells = vi.fn((next: MxCellLike[]) => {
    selected = next;
    fireSelectionChange();
  });
  const scrollCellToVisible = vi.fn();
  const fileXml = createEmptyMxFileXml('Page-1', 'page-1');

  const ui: DrawioUiLike = {
    currentPage: { getId: () => 'page-1' },
    getFileData: () => fileXml,
    setFileData: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    editor: {
      graph: {
        model: {
          getCell: (id) => cells.get(id) ?? null,
          beginUpdate: vi.fn(),
          endUpdate: vi.fn(),
        },
        view: { invalidate: vi.fn(), validate: vi.fn() },
        getSelectionModel: () => ({
          getCells: () => selected,
          addListener: (_eventName, fn) => {
            selectionListeners.add(fn);
          },
          removeListener: (fn) => {
            selectionListeners.delete(fn);
          },
        }),
        getSelectionCells: () => selected,
        setSelectionCells,
        scrollCellToVisible,
        getCellStyle: () => ({}),
        refresh: vi.fn(),
      },
    },
  };

  const posts: Array<{ type: string; selectedIds?: string[] }> = [];
  const messageListeners = new Set<(ev: { data: unknown }) => void>();
  let onPost: (message: { type: string; selectedIds?: string[] }) => void = () => undefined;
  const hostWindow: DrawioHostWindowLike = {
    parent: {
      postMessage(message) {
        const msg = message as { type: string; selectedIds?: string[] };
        posts.push(msg);
        onPost(msg);
      },
    },
    addEventListener(_type, fn) {
      messageListeners.add(fn);
    },
    removeEventListener(_type, fn) {
      messageListeners.delete(fn);
    },
  };

  const plugin = installQbotDrawPlugin(ui, {
    hostWindow,
    enableDirectWs: false,
    mxEventRef: { CHANGE: 'change' },
  });

  return {
    plugin,
    posts,
    setSelectionCells,
    scrollCellToVisible,
    selectedIds: () => selected.map((c) => c.id),
    /** The user clicks cells on this canvas. */
    userSelect(ids: string[]) {
      selected = ids.map((id) => cells.get(id)!);
      fireSelectionChange();
    },
    deliver(data: unknown) {
      for (const fn of messageListeners) fn({ data });
    },
    setOnPost(fn: typeof onPost) {
      onPost = fn;
    },
  };
}

class MockWebSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((ev?: unknown) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.();
  }

  serverOpen(): void {
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.();
  }

  serverSend(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

describe('selection echo between two connected frontends', () => {
  it('does not re-apply or re-announce a selection the canvas already has', () => {
    const frontend = createEchoingFrontend();
    frontend.userSelect(['n-a']);
    const postsAfterClick = frontend.posts.filter((p) => p.type === 'qbotdraw:selection_changed').length;
    expect(postsAfterClick).toBe(1);

    frontend.deliver({ type: 'qbotdraw:select', ids: ['n-a'], center: false });

    expect(frontend.setSelectionCells).not.toHaveBeenCalled();
    expect(frontend.scrollCellToVisible).not.toHaveBeenCalled();
    expect(frontend.posts.filter((p) => p.type === 'qbotdraw:selection_changed')).toHaveLength(
      postsAfterClick,
    );

    // A genuinely different selection is still applied and announced once.
    frontend.deliver({ type: 'qbotdraw:select', ids: ['n-b'], center: false });
    expect(frontend.selectedIds()).toEqual(['n-b']);
    expect(frontend.setSelectionCells).toHaveBeenCalledTimes(1);
    expect(frontend.posts.filter((p) => p.type === 'qbotdraw:selection_changed')).toHaveLength(
      postsAfterClick + 1,
    );

    // An explicit "select and center" still centers an already-selected cell.
    frontend.deliver({ type: 'qbotdraw:select', ids: ['n-b'], center: true });
    expect(frontend.setSelectionCells).toHaveBeenCalledTimes(1);
    expect(frontend.scrollCellToVisible).toHaveBeenCalledTimes(1);

    frontend.plugin.dispose();
  });

  it('settles after one round trip when two frontends mirror each other', () => {
    const a = createEchoingFrontend();
    const b = createEchoingFrontend();
    let hops = 0;
    // Stand-in for host → Bridge → other host: every announced selection is
    // mirrored into the other canvas without centering.
    const mirrorInto = (other: ReturnType<typeof createEchoingFrontend>) => {
      return (msg: { type: string; selectedIds?: string[] }) => {
        if (msg.type !== 'qbotdraw:selection_changed') return;
        hops += 1;
        if (hops > 20) throw new Error('selection ping-pong did not settle');
        other.deliver({ type: 'qbotdraw:select', ids: msg.selectedIds ?? [], center: false });
      };
    };
    a.setOnPost(mirrorInto(b));
    b.setOnPost(mirrorInto(a));

    a.userSelect(['n-a']);

    expect(a.selectedIds()).toEqual(['n-a']);
    expect(b.selectedIds()).toEqual(['n-a']);
    // A announces, B mirrors and announces, A sees no change and stays quiet.
    expect(hops).toBe(2);
    expect(a.setSelectionCells).not.toHaveBeenCalled();
    expect(b.setSelectionCells).toHaveBeenCalledTimes(1);
    expect(a.scrollCellToVisible).not.toHaveBeenCalled();
    expect(b.scrollCellToVisible).not.toHaveBeenCalled();

    a.plugin.dispose();
    b.plugin.dispose();
  });

  it('mirrors a remote selection without centering and never re-broadcasts its echo', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-selection-echo',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });
    const selectCalls: Array<{ ids: string[]; center: boolean | undefined }> = [];
    const controller = new WorkbenchStateController({
      initialXml: createDemoArchitectureXml(),
      wsClient,
      canvasBridge: {
        loadXml: () => undefined,
        selectCells: (ids, center) => selectCalls.push({ ids, center }),
      },
    });
    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-selection-echo',
        providers: [],
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    controller.setNativePluginActive(true);

    const selectionNotifies = () =>
      mockWs.sent.filter((m) => m.method === RPC_METHODS.CANVAS_SELECTION_CHANGED);

    // Another frontend selects a node: mirrored into this canvas, viewport untouched.
    const before = selectionNotifies().length;
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CANVAS_SELECTION_CHANGED, {
        pageId: controller.getState().activePageId,
        selectedIds: ['n-gateway'],
        revision: controller.getState().revision,
      }),
    );
    expect(controller.getState().selectedIds).toEqual(['n-gateway']);
    expect(selectCalls[selectCalls.length - 1]).toEqual({ ids: ['n-gateway'], center: false });

    // The canvas reports the selection it was just given: not sent back to the Bridge.
    expect(controller.setSelectionFromCanvas(['n-gateway'])).toBe(false);
    expect(selectionNotifies()).toHaveLength(before);

    // A real local click still reaches the Bridge.
    expect(controller.setSelectionFromCanvas(['n-db'])).toBe(true);
    const after = selectionNotifies();
    expect(after).toHaveLength(before + 1);
    expect((after[after.length - 1]!.params as { selectedIds: string[] }).selectedIds).toEqual([
      'n-db',
    ]);

    controller.destroy();
    wsClient.disconnect();
  });
});
