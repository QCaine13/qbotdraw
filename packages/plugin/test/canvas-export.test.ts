import { describe, expect, it, vi } from 'vitest';
import {
  CanvasExportResultSchema,
  makeRpcRequest,
  makeRpcResult,
  PROTOCOL_VERSION,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import {
  DrawioUiLike,
  exportActivePageForBridge,
  installQbotDrawPlugin,
} from '../src/drawio-plugin/index.js';
import {
  buildCanvasExportResult,
  findPageBackground,
  listDiagramIds,
  MIN_FAITHFUL_VIEW_SCALE,
  normalizeExportData,
  PageExportObservation,
  utf8ToBase64,
} from '../src/shared/export-helpers.js';
import { BridgeWsClient, WebSocketLike, WS_READY_STATE } from '../src/shared/ws-client.js';
import {
  EmbedBridgeController,
  PostMessageTarget,
  WindowMessageBus,
} from '../src/workbench/embed-bridge.js';
import { CanvasSyncBridge, WorkbenchStateController } from '../src/workbench/state.js';

const TWO_PAGE_XML = `<mxfile host="test" compressed="false">
  <diagram id="page-main" name="Main">
    <mxGraphModel background="#102030">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="n-app" value="App" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="100" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
  <diagram id="page-two" name="Second">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUg==';
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg"><text>订单 ✓ é</text></svg>';
const SVG_B64 = Buffer.from(SVG_TEXT, 'utf8').toString('base64');

function decode(b64: string): string {
  return Buffer.from(b64, 'base64').toString('utf8');
}

describe('export helpers', () => {
  it('encodes UTF-8 text to padded base64 for every remainder length', () => {
    for (const text of ['', 'a', 'ab', 'abc', 'abcd', SVG_TEXT, '😀 emoji']) {
      expect(utf8ToBase64(text)).toBe(Buffer.from(text, 'utf8').toString('base64'));
    }
  });

  it('strips the data URL prefix and normalises every SVG payload shape to base64', () => {
    expect(normalizeExportData(`data:image/png;base64,${PNG_B64}`, 'png')).toEqual({
      mimeType: 'image/png',
      data: PNG_B64,
    });
    // What Draw.io returns for format svg (Editor.createSvgDataUri)
    expect(normalizeExportData(`data:image/svg+xml;base64,${SVG_B64}`, 'svg')).toEqual({
      mimeType: 'image/svg+xml',
      data: SVG_B64,
    });
    const variants = [
      SVG_TEXT,
      `data:image/svg+xml,${encodeURIComponent(SVG_TEXT)}`,
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SVG_TEXT)}`,
      `data:image/svg+xml;utf8,${SVG_TEXT}`,
    ];
    for (const raw of variants) {
      const out = normalizeExportData(raw, 'svg');
      expect(out.mimeType).toBe('image/svg+xml');
      expect(decode(out.data)).toBe(SVG_TEXT);
    }
  });

  it('rejects payloads that are empty or not the requested format', () => {
    expect(() => normalizeExportData('', 'png')).toThrow(/empty/);
    expect(() => normalizeExportData(`data:image/svg+xml;base64,${SVG_B64}`, 'png')).toThrow(/instead of image\/png/);
    expect(() => normalizeExportData(`data:image/png;base64,${PNG_B64}`, 'svg')).toThrow(/instead of image\/svg/);
    expect(() => normalizeExportData('not a data url', 'png')).toThrow(/unrecognised/);
    expect(() => normalizeExportData('data:image/png,rawbytes', 'png')).toThrow(/non-base64/);
  });

  it('reads page ids and page backgrounds from mxfile XML', () => {
    expect(listDiagramIds(TWO_PAGE_XML)).toEqual(['page-main', 'page-two']);
    expect(listDiagramIds('<mxfile><diagram name="x"/></mxfile>')).toEqual(['']);
    expect(listDiagramIds('not xml')).toEqual([]);
    expect(findPageBackground(TWO_PAGE_XML, 'page-main')).toBe('#102030');
    expect(findPageBackground(TWO_PAGE_XML, 'page-two')).toBeUndefined();
    expect(findPageBackground(TWO_PAGE_XML, 'nope')).toBeUndefined();
  });

  it('builds a reply only when Draw.io proves it rendered the requested page', () => {
    const png: PageExportObservation = {
      data: `data:image/png;base64,${PNG_B64}`,
      format: 'png',
      xml: TWO_PAGE_XML,
      currentPageIndex: 0,
    };
    // PNG honours pageId, so a non-active page is fine as long as Draw.io knows it.
    expect(buildCanvasExportResult({ pageId: 'page-two', format: 'png' }, png)).toEqual({
      pageId: 'page-two',
      format: 'png',
      mimeType: 'image/png',
      data: PNG_B64,
    });
    // Unknown page id: Draw.io would silently render the active page instead.
    expect(() => buildCanvasExportResult({ pageId: 'ghost', format: 'png' }, png)).toThrow(/no page "ghost"/);
    // No file XML: nothing proves which pages Draw.io holds.
    expect(() =>
      buildCanvasExportResult({ pageId: 'page-main', format: 'png' }, { ...png, xml: undefined }),
    ).toThrow(/cannot be confirmed/);

    const svg: PageExportObservation = {
      data: `data:image/svg+xml;base64,${SVG_B64}`,
      format: 'svg',
      xml: TWO_PAGE_XML,
      currentPageIndex: 0,
    };
    expect(buildCanvasExportResult({ pageId: 'page-main', format: 'svg' }, svg).data).toBe(SVG_B64);
    // SVG comes from the active page only.
    expect(() => buildCanvasExportResult({ pageId: 'page-two', format: 'svg' }, svg)).toThrow(/is not active/);
    expect(() =>
      buildCanvasExportResult({ pageId: 'page-main', format: 'svg' }, { ...svg, currentPageIndex: undefined }),
    ).toThrow(/is not active/);
    // Draw.io answered in another format than asked.
    expect(() => buildCanvasExportResult({ pageId: 'page-main', format: 'png' }, svg)).toThrow(/instead of png/);
  });

  it('refuses a live-view render taken while Draw.io is zoomed out too far to route edges', () => {
    const png: PageExportObservation = {
      data: `data:image/png;base64,${PNG_B64}`,
      format: 'png',
      xml: TWO_PAGE_XML,
      currentPageIndex: 0,
      viewScale: 0.01,
    };
    const svg: PageExportObservation = { ...png, data: `data:image/svg+xml;base64,${SVG_B64}`, format: 'svg' };
    // Active page: PNG and SVG are both drawn from the live view at 1% zoom.
    expect(() => buildCanvasExportResult({ pageId: 'page-main', format: 'png' }, png)).toThrow(/zoomed out to 1%/);
    expect(() => buildCanvasExportResult({ pageId: 'page-main', format: 'svg' }, svg)).toThrow(/zoomed out to 1%/);
    // Unknown active page: assume the live view.
    expect(() =>
      buildCanvasExportResult({ pageId: 'page-main', format: 'png' }, { ...png, currentPageIndex: undefined }),
    ).toThrow(/zoomed out/);
    // PNG of another page is drawn on a temporary graph at 100%, so zoom does not matter.
    expect(buildCanvasExportResult({ pageId: 'page-two', format: 'png' }, png).data).toBe(PNG_B64);
    // From 5% upwards the live view renders faithfully.
    expect(
      buildCanvasExportResult({ pageId: 'page-main', format: 'png' }, { ...png, viewScale: MIN_FAITHFUL_VIEW_SCALE }).data,
    ).toBe(PNG_B64);
  });
});

function createMockBus(): WindowMessageBus & { emit: (data: unknown) => void } {
  const listeners = new Set<(ev: { data: unknown; origin?: string; source?: unknown }) => void>();
  return {
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
    emit(data: unknown) {
      for (const fn of listeners) fn({ data, origin: 'https://embed.diagrams.net' });
    },
  };
}

function createReadyEmbedBridge() {
  const bus = createMockBus();
  const sent: Array<Record<string, unknown>> = [];
  const iframeWin: PostMessageTarget = {
    postMessage(message) {
      sent.push(JSON.parse(message as string) as Record<string, unknown>);
    },
  };
  const bridge = new EmbedBridgeController({
    initialXml: TWO_PAGE_XML,
    loadTimeoutMs: 0,
    windowBus: bus,
    getIframeWindow: () => iframeWin,
  });
  bridge.attach();
  bus.emit(JSON.stringify({ event: 'init' }));
  sent.length = 0;
  return { bridge, bus, sent };
}

describe('EmbedBridgeController.requestPageExport', () => {
  it('asks Draw.io for one page without reloading the file and reports what Draw.io rendered', async () => {
    const { bridge, bus, sent } = createReadyEmbedBridge();

    const promise = bridge.requestPageExport('png', 'page-two');
    expect(sent).toHaveLength(1);
    const action = sent[0]!;
    expect(action).toMatchObject({
      action: 'export',
      format: 'png',
      pageId: 'page-two',
      background: '#ffffff',
      transparent: false,
    });
    // `xml` would make Draw.io reload the file; a spinner would flash in the user's editor.
    expect(action).not.toHaveProperty('xml');
    expect(action).not.toHaveProperty('spin');
    expect(action).not.toHaveProperty('spinKey');

    bus.emit(
      JSON.stringify({
        event: 'export',
        format: 'png',
        data: `data:image/png;base64,${PNG_B64}`,
        xml: TWO_PAGE_XML,
        currentPage: 0,
        scale: 0.38,
        message: action,
      }),
    );
    await expect(promise).resolves.toEqual({
      data: `data:image/png;base64,${PNG_B64}`,
      format: 'png',
      xml: TWO_PAGE_XML,
      currentPageIndex: 0,
      viewScale: 0.38,
    });
    bridge.detach();
  });

  it('pairs replies by the echoed token so concurrent exports never swap results', async () => {
    const { bridge, bus, sent } = createReadyEmbedBridge();

    const sidebar = bridge.requestExport('png', 2000);
    const pageA = bridge.requestPageExport('png', 'page-main', { background: '#102030' });
    const pageB = bridge.requestPageExport('png', 'page-two');
    expect(sent[1]).toMatchObject({ pageId: 'page-main', background: '#102030' });

    const reply = (message: unknown, data: string) =>
      bus.emit(JSON.stringify({ event: 'export', format: 'png', data, xml: TWO_PAGE_XML, currentPage: 1, message }));
    // Draw.io answers out of order.
    reply(sent[2], 'data:image/png;base64,QkJC');
    reply(sent[1], 'data:image/png;base64,QUFB');
    reply(sent[0], 'data:image/png;base64,U0lERQ==');

    await expect(pageA).resolves.toMatchObject({ data: 'data:image/png;base64,QUFB', currentPageIndex: 1 });
    await expect(pageB).resolves.toMatchObject({ data: 'data:image/png;base64,QkJC' });
    await expect(sidebar).resolves.toBe('data:image/png;base64,U0lERQ==');
    bridge.detach();
  });

  it('drops a late reply for a timed-out page export instead of settling another request', async () => {
    vi.useFakeTimers();
    try {
      const { bridge, bus, sent } = createReadyEmbedBridge();
      const timedOut = bridge.requestPageExport('svg', 'page-main', { timeoutMs: 100 });
      const rejection = expect(timedOut).rejects.toThrow(/timed out after 100ms/);
      await vi.advanceTimersByTimeAsync(150);
      await rejection;

      const sidebar = bridge.requestExport('svg', 2000);
      const settled = vi.fn();
      void sidebar.then(settled, settled);
      bus.emit(
        JSON.stringify({ event: 'export', format: 'svg', data: `data:image/svg+xml;base64,${SVG_B64}`, message: sent[0] }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      bridge.detach();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses while Draw.io is not ready', async () => {
    const bridge = new EmbedBridgeController({
      loadTimeoutMs: 0,
      windowBus: createMockBus(),
      getIframeWindow: () => ({ postMessage() {} }),
    });
    bridge.attach();
    await expect(bridge.requestPageExport('png', 'page-main')).rejects.toThrow(/not ready/);
    bridge.detach();
  });
});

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

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function connectWorkbench(canvasBridge: Partial<CanvasSyncBridge>) {
  const mockWs = new MockWebSocket();
  const wsClient = new BridgeWsClient({
    url: 'ws://127.0.0.1:17734/ws',
    clientId: 'test-export',
    frontendMode: 'embed-workbench',
    autoReconnect: false,
    createWebSocket: () => mockWs,
  });
  const controller = new WorkbenchStateController({
    initialXml: TWO_PAGE_XML,
    wsClient,
    canvasBridge: { loadXml: () => {}, ...canvasBridge },
  });
  wsClient.connect();
  mockWs.serverOpen();
  mockWs.serverSend(
    makeRpcResult(mockWs.sent[0]!.id as number, {
      protocolVersion: PROTOCOL_VERSION,
      bridgeVersion: '0.1.0',
      sessionId: 'sess-1',
      providers: [],
    }),
  );
  await flush();

  /** Sends `canvas.export` like the Bridge does and returns the client's JSON-RPC response. */
  const requestExport = async (id: string, params: unknown) => {
    mockWs.serverSend(makeRpcRequest(id, RPC_METHODS.CANVAS_EXPORT, params));
    await flush();
    const response = mockWs.sent.find((m) => m.id === id);
    if (!response) throw new Error(`no response for ${id}`);
    return response as { id: string; result?: unknown; error?: { code: number; message: string } };
  };
  return { controller, mockWs, requestExport };
}

describe('Workbench canvas.export request handler', () => {
  it('answers the Bridge with plain base64 and the confirmed page', async () => {
    const requestPageExport = vi.fn(
      async (format: 'png' | 'svg'): Promise<PageExportObservation> => ({
        data: format === 'svg' ? `data:image/svg+xml;base64,${SVG_B64}` : `data:image/png;base64,${PNG_B64}`,
        format,
        xml: TWO_PAGE_XML,
        currentPageIndex: 0,
      }),
    );
    const { requestExport } = await connectWorkbench({ requestPageExport });

    const png = await requestExport('bridge-1', { pageId: 'page-two', format: 'png' });
    expect(png.error).toBeUndefined();
    expect(CanvasExportResultSchema.parse(png.result)).toEqual({
      pageId: 'page-two',
      format: 'png',
      mimeType: 'image/png',
      data: PNG_B64,
    });
    // page-two declares no background -> the embed bridge default (white) is used.
    expect(requestPageExport).toHaveBeenLastCalledWith('png', 'page-two', {});

    const svg = await requestExport('bridge-2', { pageId: 'page-main', format: 'svg' });
    expect(CanvasExportResultSchema.parse(svg.result)).toEqual({
      pageId: 'page-main',
      format: 'svg',
      mimeType: 'image/svg+xml',
      data: SVG_B64,
    });
    // page-main declares its own background, which the export keeps.
    expect(requestPageExport).toHaveBeenLastCalledWith('svg', 'page-main', { background: '#102030' });
  });

  it('replies with a JSON-RPC error instead of an image of the wrong page', async () => {
    const requestPageExport = vi.fn(
      async (format: 'png' | 'svg'): Promise<PageExportObservation> => ({
        data: `data:image/svg+xml;base64,${SVG_B64}`,
        format,
        xml: TWO_PAGE_XML,
        currentPageIndex: 0,
      }),
    );
    const { requestExport } = await connectWorkbench({ requestPageExport });

    // SVG of a page that is not the one open in Draw.io.
    const notActive = await requestExport('bridge-1', { pageId: 'page-two', format: 'svg' });
    expect(notActive.result).toBeUndefined();
    expect(notActive.error?.message).toMatch(/is not active/);

    // A page the open diagram does not have: Draw.io is never asked.
    requestPageExport.mockClear();
    const unknown = await requestExport('bridge-2', { pageId: 'ghost', format: 'png' });
    expect(unknown.error?.message).toMatch(/no page "ghost"/);
    expect(requestPageExport).not.toHaveBeenCalled();

    // Invalid params are rejected by the protocol schema.
    const invalid = await requestExport('bridge-3', { pageId: 'page-main', format: 'pdf' });
    expect(invalid.error).toBeDefined();
    expect(requestPageExport).not.toHaveBeenCalled();
  });

  it('refuses when there is no live canvas to render', async () => {
    const without = await connectWorkbench({});
    const unavailable = await without.requestExport('bridge-1', { pageId: 'page-main', format: 'png' });
    expect(unavailable.error?.message).toMatch(/unavailable/);

    const requestPageExport = vi.fn(async (): Promise<PageExportObservation> => {
      throw new Error('Draw.io editor is not ready yet');
    });
    const notReady = await connectWorkbench({ requestPageExport });
    const refused = await notReady.requestExport('bridge-2', { pageId: 'page-main', format: 'png' });
    expect(refused.error?.message).toMatch(/not ready/);

    requestPageExport.mockClear();
    notReady.controller.setOfflineFallback(true, 'timeout');
    const offline = await notReady.requestExport('bridge-3', { pageId: 'page-main', format: 'png' });
    expect(offline.error?.message).toMatch(/offline/);
    expect(requestPageExport).not.toHaveBeenCalled();
  });
});

function createExportUi(options: { activePageId?: string | null; background?: string } = {}) {
  const getSvg = vi.fn((..._args: unknown[]) => ({ svg: true }));
  const exportToCanvas = vi.fn((...args: unknown[]) => {
    const callback = args[0] as (canvas: { toDataURL(type: string): string }) => void;
    callback({ toDataURL: () => `data:image/png;base64,${PNG_B64}` });
  });
  const restore = vi.fn();
  const showGraphAsStored = vi.fn(() => restore);
  const activePageId = options.activePageId === undefined ? 'page-main' : options.activePageId;
  const graph = {
    model: { getCell: () => null },
    getSelectionModel: () => ({ addListener() {}, removeListener() {}, cells: [] }),
    getCellStyle: () => ({}),
    ...(options.background ? { background: options.background } : {}),
    getSvg,
  };
  const ui = {
    ...(activePageId === null ? {} : { currentPage: { getId: () => activePageId } }),
    editor: { graph, exportToCanvas },
    getFileData: () => TWO_PAGE_XML,
    showGraphAsStored,
  } as unknown as DrawioUiLike;
  const mxUtilsRef = { getXml: () => SVG_TEXT };
  return { ui, graph, getSvg, exportToCanvas, restore, showGraphAsStored, mxUtilsRef };
}

describe('Self-hosted Draw.io plugin canvas.export', () => {
  it('renders the active page to PNG and SVG with the live editor', async () => {
    const mock = createExportUi();

    const png = await exportActivePageForBridge(mock.ui, { pageId: 'page-main', format: 'png' }, mock.mxUtilsRef);
    expect(png).toEqual({ pageId: 'page-main', format: 'png', mimeType: 'image/png', data: PNG_B64 });
    const pngArgs = mock.exportToCanvas.mock.calls[0]!;
    expect(pngArgs[3]).toBe('#ffffff'); // background
    expect(pngArgs[6]).toBe(true); // ignoreSelection: whole page, not the user's selection
    expect(pngArgs[8]).toBe(false); // transparentBackground
    expect(pngArgs[11]).toBe(mock.graph);

    const svg = await exportActivePageForBridge(mock.ui, { pageId: 'page-main', format: 'svg' }, mock.mxUtilsRef);
    expect(svg.mimeType).toBe('image/svg+xml');
    expect(decode(svg.data)).toBe(SVG_TEXT);
    expect(mock.getSvg.mock.calls[0]![5]).toBe(true); // ignoreSelection

    // The stored view is shown for the render and always restored afterwards.
    expect(mock.showGraphAsStored).toHaveBeenCalledTimes(2);
    expect(mock.restore).toHaveBeenCalledTimes(2);
  });

  it('keeps the page background when the page declares one', async () => {
    const mock = createExportUi({ background: '#102030' });
    await exportActivePageForBridge(mock.ui, { pageId: 'page-main', format: 'svg' }, mock.mxUtilsRef);
    expect(mock.getSvg.mock.calls[0]![0]).toBe('#102030');
  });

  it('refuses any page that is not the active one, and an unknown active page', async () => {
    const mock = createExportUi();
    await expect(
      exportActivePageForBridge(mock.ui, { pageId: 'page-two', format: 'png' }, mock.mxUtilsRef),
    ).rejects.toThrow(/is not active/);
    expect(mock.exportToCanvas).not.toHaveBeenCalled();

    const noPage = createExportUi({ activePageId: null });
    await expect(
      exportActivePageForBridge(noPage.ui, { pageId: 'page-1', format: 'png' }, noPage.mxUtilsRef),
    ).rejects.toThrow(/did not report its active page/);
    expect(noPage.exportToCanvas).not.toHaveBeenCalled();
  });

  it('refuses to render while the editor is zoomed out too far', async () => {
    const mock = createExportUi();
    (mock.graph as { view?: { scale: number } }).view = { scale: 0.02 };
    await expect(
      exportActivePageForBridge(mock.ui, { pageId: 'page-main', format: 'png' }, mock.mxUtilsRef),
    ).rejects.toThrow(/zoomed out to 2%/);
  });

  it('restores the view and reports the failure when Draw.io cannot render', async () => {
    const mock = createExportUi();
    mock.exportToCanvas.mockImplementation((...args: unknown[]) => {
      (args[4] as (err?: unknown) => void)(new Error('canvas tainted'));
    });
    await expect(
      exportActivePageForBridge(mock.ui, { pageId: 'page-main', format: 'png' }, mock.mxUtilsRef),
    ).rejects.toThrow(/canvas tainted/);
    expect(mock.restore).toHaveBeenCalledTimes(1);
  });

  it('answers canvas.export over its direct Bridge WebSocket when standalone', async () => {
    const mock = createExportUi();
    const sent: Array<Record<string, unknown>> = [];
    const wsMock: WebSocketLike = {
      readyState: WS_READY_STATE.OPEN,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send(data: string) {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      },
      close() {},
    };
    const plugin = installQbotDrawPlugin(mock.ui, {
      hostWindow: null,
      enableDirectWs: true,
      autoReconnect: false,
      createWebSocket: () => wsMock,
      mxUtilsRef: mock.mxUtilsRef,
    });
    wsMock.onopen?.();

    wsMock.onmessage?.({
      data: JSON.stringify(makeRpcRequest('bridge-9', RPC_METHODS.CANVAS_EXPORT, { pageId: 'page-main' })),
    });
    await flush();
    const ok = sent.find((m) => m.id === 'bridge-9');
    expect(CanvasExportResultSchema.parse(ok?.result)).toMatchObject({ pageId: 'page-main', format: 'png', data: PNG_B64 });

    wsMock.onmessage?.({
      data: JSON.stringify(makeRpcRequest('bridge-10', RPC_METHODS.CANVAS_EXPORT, { pageId: 'page-two', format: 'svg' })),
    });
    await flush();
    const refused = sent.find((m) => m.id === 'bridge-10') as { error?: { message: string } } | undefined;
    expect(refused?.error?.message).toMatch(/is not active/);

    plugin.dispose();
  });
});
