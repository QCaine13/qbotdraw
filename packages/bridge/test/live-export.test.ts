import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  CanvasExportParamsSchema,
  makeRpcError,
  makeRpcRequest,
  makeRpcResult,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import { BridgeServer, createBridgeServer } from '../src/server.js';

const TWO_PAGE_XML = `<mxfile host="test" compressed="false">
  <diagram id="page-main" name="Main">
    <mxGraphModel>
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
        <mxCell id="n-two" value="Two" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="100" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUg==';
const SVG_B64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8').toString('base64');

interface ExportRequest {
  id: string | number;
  pageId: string;
  format: 'png' | 'svg';
}

/** What a mocked frontend does with a `canvas.export` request. */
type ExportBehaviour =
  | { kind: 'reply'; result: (req: ExportRequest) => unknown }
  | { kind: 'error'; message: string }
  | { kind: 'silent' }
  | { kind: 'disconnect' };

interface MockFrontend {
  ws: WebSocket;
  exportRequests: ExportRequest[];
  call(method: string, params?: unknown): Promise<Record<string, unknown>>;
}

const servers: BridgeServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
});

async function startBridge(exportTimeoutMs = 400): Promise<{ bridge: BridgeServer; mcpUrl: string; wsUrl: string }> {
  const bridge = createBridgeServer({
    config: { port: 0, exportTimeoutMs, pluginDistDir: '/nonexistent-plugin-dist' },
    env: {},
    storeOptions: { initialXml: TWO_PAGE_XML },
  });
  servers.push(bridge);
  const addr = await bridge.start();
  return { bridge, mcpUrl: addr.mcpUrl, wsUrl: addr.wsUrl };
}

/** A mocked Draw.io frontend: says hello, then answers `canvas.export` as told. */
async function connectFrontend(
  wsUrl: string,
  behaviour: ExportBehaviour,
  options: { frontendMode?: string; hello?: boolean } = {},
): Promise<MockFrontend> {
  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
  sockets.push(ws);

  const exportRequests: ExportRequest[] = [];
  const pending = new Map<string | number, (msg: Record<string, unknown>) => void>();
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const id = msg.id as string | number | undefined;
    if (id !== undefined && !('method' in msg)) {
      pending.get(id)?.(msg);
      pending.delete(id);
      return;
    }
    if (id === undefined || msg.method !== RPC_METHODS.CANVAS_EXPORT) return;
    const params = CanvasExportParamsSchema.parse(msg.params);
    const req: ExportRequest = { id, pageId: params.pageId, format: params.format };
    exportRequests.push(req);
    if (behaviour.kind === 'reply') {
      ws.send(JSON.stringify(makeRpcResult(id, behaviour.result(req))));
    } else if (behaviour.kind === 'error') {
      ws.send(JSON.stringify(makeRpcError(id, -32000, behaviour.message)));
    } else if (behaviour.kind === 'disconnect') {
      ws.close();
    }
  });

  let nextId = 1;
  const frontend: MockFrontend = {
    ws,
    exportRequests,
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        ws.send(JSON.stringify(makeRpcRequest(id, method, params)));
      });
    },
  };
  if (options.hello !== false) {
    await frontend.call(RPC_METHODS.HELLO, {
      clientId: `mock-${Math.random().toString(36).slice(2, 8)}`,
      frontendMode: options.frontendMode ?? 'embed-workbench',
    });
  }
  return frontend;
}

const livePng = (req: ExportRequest) => ({
  pageId: req.pageId,
  format: req.format,
  mimeType: req.format === 'svg' ? 'image/svg+xml' : 'image/png',
  data: req.format === 'svg' ? SVG_B64 : PNG_B64,
});

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: {
    pageId: string;
    renderer: 'drawio' | 'bridge-preview';
    requestedFormat: string;
    mimeType: string;
    base64Length: number;
    fallbackReason?: string;
  };
}

/** Calls `export_canvas_image` over real `POST /mcp`, like an MCP client would. */
async function exportOverMcp(mcpUrl: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'export_canvas_image', arguments: args },
    }),
  });
  const json = (await res.json()) as { result: ToolResult };
  return json.result;
}

function expectBridgePreview(result: ToolResult, pageId: string): void {
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    renderer: 'bridge-preview',
    mimeType: 'image/svg+xml',
    pageId,
  });
  expect(result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/svg+xml' });
  const svg = Buffer.from(result.content[1]!.data!, 'base64').toString('utf8');
  expect(svg.startsWith('<svg')).toBe(true);
}

describe('export_canvas_image live Draw.io export over canvas.export', () => {
  it('returns the frontend render as PNG and SVG with renderer drawio', async () => {
    const { mcpUrl, wsUrl } = await startBridge();
    const frontend = await connectFrontend(wsUrl, { kind: 'reply', result: livePng });

    const png = await exportOverMcp(mcpUrl);
    expect(png.isError).toBeUndefined();
    expect(png.structuredContent).toMatchObject({
      renderer: 'drawio',
      requestedFormat: 'png',
      mimeType: 'image/png',
      pageId: 'page-main',
      base64Length: PNG_B64.length,
    });
    expect(png.structuredContent!.fallbackReason).toBeUndefined();
    expect(png.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: PNG_B64 });
    expect(png.content[0]!.text).toContain('via Draw.io');

    const svg = await exportOverMcp(mcpUrl, { format: 'svg', pageId: 'page-two' });
    expect(svg.structuredContent).toMatchObject({
      renderer: 'drawio',
      requestedFormat: 'svg',
      mimeType: 'image/svg+xml',
      pageId: 'page-two',
    });
    expect(svg.content[1]!.data).toBe(SVG_B64);

    expect(frontend.exportRequests.map((r) => [r.pageId, r.format])).toEqual([
      ['page-main', 'png'],
      ['page-two', 'svg'],
    ]);
  });

  it('falls back to the Bridge preview when no frontend is connected', async () => {
    const { mcpUrl, wsUrl } = await startBridge();

    const none = await exportOverMcp(mcpUrl);
    expectBridgePreview(none, 'page-main');
    expect(none.structuredContent!.fallbackReason).toContain('no Draw.io frontend is connected');
    expect(none.content[0]!.text).toContain('Live Draw.io export is unavailable');
    expect(none.content[0]!.text).toContain('PNG is not available');

    // Clients that cannot render (no hello yet, or a CLI companion) are never asked.
    const anonymous = await connectFrontend(wsUrl, { kind: 'reply', result: livePng }, { hello: false });
    const cli = await connectFrontend(
      wsUrl,
      { kind: 'reply', result: livePng },
      { frontendMode: 'cli-companion' },
    );
    const stillNone = await exportOverMcp(mcpUrl);
    expectBridgePreview(stillNone, 'page-main');
    expect(anonymous.exportRequests).toHaveLength(0);
    expect(cli.exportRequests).toHaveLength(0);
  });

  it('falls back after the timeout when the frontend never answers', async () => {
    const { mcpUrl, wsUrl } = await startBridge(150);
    const frontend = await connectFrontend(wsUrl, { kind: 'silent' });

    const started = Date.now();
    const result = await exportOverMcp(mcpUrl, { pageId: 'page-two' });
    const elapsed = Date.now() - started;

    expectBridgePreview(result, 'page-two');
    expect(result.structuredContent!.fallbackReason).toContain('did not answer within 150ms');
    expect(frontend.exportRequests).toHaveLength(1);
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(2000);
  });

  it('falls back when the frontend refuses because the page is not its active page', async () => {
    const { mcpUrl, wsUrl } = await startBridge();
    await connectFrontend(wsUrl, {
      kind: 'error',
      message: 'Draw.io renders SVG from its active page only, and page "page-two" is not active',
    });

    const result = await exportOverMcp(mcpUrl, { format: 'svg', pageId: 'page-two' });
    expectBridgePreview(result, 'page-two');
    expect(result.structuredContent!.fallbackReason).toContain('is not active');
    // The preview is the Bridge's own render of the REQUESTED page, never the active one.
    const svg = Buffer.from(result.content[1]!.data!, 'base64').toString('utf8');
    expect(svg).toContain('Two');
    expect(svg).not.toContain('App');
  });

  it('never returns an image a frontend rendered for a different page or format', async () => {
    const { mcpUrl, wsUrl } = await startBridge();
    await connectFrontend(wsUrl, {
      kind: 'reply',
      result: (req) => ({ ...livePng(req), pageId: 'page-main' }),
    });

    const wrongPage = await exportOverMcp(mcpUrl, { pageId: 'page-two' });
    expectBridgePreview(wrongPage, 'page-two');
    expect(wrongPage.structuredContent!.fallbackReason).toContain('different page or format');
  });

  it('rejects malformed replies (data URL prefix, mime/format mismatch)', async () => {
    const { mcpUrl, wsUrl } = await startBridge();
    const replies: unknown[] = [
      { pageId: 'page-main', format: 'png', mimeType: 'image/png', data: `data:image/png;base64,${PNG_B64}` },
      { pageId: 'page-main', format: 'png', mimeType: 'image/svg+xml', data: SVG_B64 },
    ];
    await connectFrontend(wsUrl, { kind: 'reply', result: () => replies.shift() });

    for (let i = 0; i < 2; i++) {
      const result = await exportOverMcp(mcpUrl);
      expectBridgePreview(result, 'page-main');
      expect(result.structuredContent!.fallbackReason).toContain('invalid export result');
    }
  });

  it('falls back with a reason when the live PNG exceeds the MCP size cap', async () => {
    const { mcpUrl, wsUrl } = await startBridge();
    const huge = 'A'.repeat(1_400_004);
    await connectFrontend(wsUrl, {
      kind: 'reply',
      result: (req) => ({ ...livePng(req), data: huge }),
    });

    const result = await exportOverMcp(mcpUrl);
    expectBridgePreview(result, 'page-main');
    expect(result.structuredContent!.fallbackReason).toContain('too large for an MCP result');
    expect(result.content[0]!.text).toContain('too large');
    expect(result.content[1]!.data!.length).toBeLessThan(1_400_000);
  });

  it('asks the most recently active frontend first and moves on when it refuses', async () => {
    const { mcpUrl, wsUrl } = await startBridge();
    const older = await connectFrontend(wsUrl, { kind: 'reply', result: livePng });
    const newer = await connectFrontend(
      wsUrl,
      { kind: 'reply', result: livePng },
      { frontendMode: 'self-hosted-plugin' },
    );

    await exportOverMcp(mcpUrl);
    expect(newer.exportRequests).toHaveLength(1);
    expect(older.exportRequests).toHaveLength(0);

    // Activity on the older client makes it the preferred one.
    await older.call(RPC_METHODS.PROVIDERS_LIST);
    await exportOverMcp(mcpUrl);
    expect(older.exportRequests).toHaveLength(1);
    expect(newer.exportRequests).toHaveLength(1);

    // A refusing preferred client does not block the other one.
    const refusing = await connectFrontend(wsUrl, { kind: 'error', message: 'Draw.io editor is not ready yet' });
    const result = await exportOverMcp(mcpUrl);
    expect(refusing.exportRequests).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({ renderer: 'drawio', mimeType: 'image/png' });
    expect(older.exportRequests).toHaveLength(2);
  });

  it('falls back promptly when the frontend disconnects mid-request', async () => {
    const { bridge, mcpUrl, wsUrl } = await startBridge(5000);
    const frontend = await connectFrontend(wsUrl, { kind: 'disconnect' });

    const started = Date.now();
    const result = await exportOverMcp(mcpUrl);
    expect(Date.now() - started).toBeLessThan(2000);
    expectBridgePreview(result, 'page-main');
    expect(result.structuredContent!.fallbackReason).toContain('disconnected');
    expect(frontend.exportRequests).toHaveLength(1);

    // Nothing is left pending, so a later reply or shutdown has nothing to settle.
    const again = await bridge.exportPageViaFrontend('page-main', 'png');
    expect(again).toEqual({ unavailable: 'no Draw.io frontend is connected to the Bridge' });
  });

  it('ignores a response to an export request sent by a client that was not asked', async () => {
    const { bridge, wsUrl } = await startBridge(200);
    const asked = await connectFrontend(wsUrl, { kind: 'silent' });
    const intruder = await connectFrontend(wsUrl, { kind: 'silent' }, { frontendMode: 'cli-companion' });

    const outcome = bridge.exportPageViaFrontend('page-main', 'png');
    await new Promise((r) => setTimeout(r, 50));
    const requestId = asked.exportRequests[0]!.id;
    intruder.ws.send(
      JSON.stringify(
        makeRpcResult(requestId, { pageId: 'page-main', format: 'png', mimeType: 'image/png', data: PNG_B64 }),
      ),
    );
    await expect(outcome).resolves.toEqual({
      unavailable: 'the Draw.io frontend did not answer within 200ms',
    });
  });
});
