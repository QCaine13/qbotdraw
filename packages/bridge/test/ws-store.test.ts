import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  createEmptyMxFileXml,
  GraphPatch,
  makeRpcRequest,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import { CanvasStore } from '../src/canvas-store.js';
import { BridgeServer, createBridgeServer } from '../src/server.js';

const servers: BridgeServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await srv.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-bridge-test-'));
  tempDirs.push(dir);
  return dir;
}

function connectWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function createWsClient(ws: WebSocket) {
  const notifications: Array<{ method: string; params: unknown }> = [];
  const pending = new Map<string | number, (msg: Record<string, unknown>) => void>();

  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    if ('id' in parsed && parsed.id !== undefined && pending.has(parsed.id as string | number)) {
      const resolve = pending.get(parsed.id as string | number)!;
      pending.delete(parsed.id as string | number);
      resolve(parsed);
    } else if ('method' in parsed) {
      notifications.push({ method: String(parsed.method), params: parsed.params });
    }
  });

  let nextId = 1;
  return {
    notifications,
    call(method: string, params?: unknown): Promise<Record<string, unknown>> {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        ws.send(JSON.stringify(makeRpcRequest(id, method, params)));
      });
    },
    async waitForNotification(method: string, timeoutMs = 2000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const found = notifications.find((n) => n.method === method);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for notification "${method}"`);
    },
  };
}

describe('BridgeServer WebSocket, CanvasStore, File Sync & Security', () => {
  it('syncs canvas, applies draft patch, broadcasts to clients, accepts proposal, and supports undo/redo + file persistence', async () => {
    const dir = makeTempDir();
    const diagramPath = path.join(dir, 'arch.drawio');
    const bridge = createBridgeServer({
      config: { port: 0, filePath: diagramPath, pluginDistDir: path.join(dir, 'plugin-dist') },
      env: {},
    });
    servers.push(bridge);
    const addr = await bridge.start();

    const ws1 = await connectWs(addr.wsUrl);
    const ws2 = await connectWs(addr.wsUrl);
    const c1 = createWsClient(ws1);
    const c2 = createWsClient(ws2);

    const hello = await c1.call(RPC_METHODS.HELLO, {
      clientId: 'client-1',
      frontendMode: 'embed-workbench',
    });
    expect((hello.result as { protocolVersion: string }).protocolVersion).toBe('1.0');

    await c2.call(RPC_METHODS.HELLO, {
      clientId: 'client-2',
      frontendMode: 'self-hosted-plugin',
    });

    // Push base XML
    const baseXml = createEmptyMxFileXml('Main', 'page-1');
    const syncRes = await c1.call(RPC_METHODS.CANVAS_SYNC, {
      xml: baseXml,
      activePageId: 'page-1',
      selectedIds: [],
      revision: 1,
    });
    expect((syncRes.result as { revision: number }).revision).toBeGreaterThanOrEqual(1);

    // Apply draft patch via WS
    const patch: GraphPatch = {
      schemaVersion: '1.0',
      patchId: 'patch-1',
      author: 'Claude',
      summary: 'Add gateway and auth service',
      mode: 'draft',
      ops: [
        {
          op: 'add_node',
          id: 'n-gw',
          label: 'API Gateway',
          kind: 'service',
          proposal: true,
          proposalId: 'prop-1',
        },
        {
          op: 'add_node',
          id: 'n-auth',
          label: 'Auth Service',
          kind: 'service',
          nearNodeId: 'n-gw',
          direction: 'right',
          proposal: true,
          proposalId: 'prop-1',
        },
        {
          op: 'add_edge',
          id: 'e-1',
          source: 'n-gw',
          target: 'n-auth',
          label: 'verify',
          proposal: true,
          proposalId: 'prop-1',
        },
      ],
    };

    const applyRes = await c1.call(RPC_METHODS.CANVAS_APPLY_PATCH, {
      patch,
      highlightCreated: true,
    });
    expect((applyRes.result as { appliedOps: number }).appliedOps).toBe(3);

    // Client 2 receives canvas.apply_patch broadcast
    const patchNotif = await c2.waitForNotification(RPC_METHODS.CANVAS_APPLY_PATCH);
    expect((patchNotif.params as { resultingXml: string }).resultingXml).toContain('API Gateway');

    // File persisted to disk
    expect(fs.existsSync(diagramPath)).toBe(true);
    expect(fs.readFileSync(diagramPath, 'utf8')).toContain('API Gateway');

    // Selection sync
    const selRes = await c1.call(RPC_METHODS.CANVAS_SELECTION_CHANGED, {
      pageId: 'page-1',
      selectedIds: ['n-gw'],
    });
    const selCtx = (selRes.result as { selectionContext: { neighborNodes: Array<{ id: string }> } })
      .selectionContext;
    expect(selCtx.neighborNodes.map((n) => n.id)).toContain('n-auth');

    // Accept proposal -> nodes promoted to confirmed
    expect(bridge.store.getProposals()).toHaveLength(1);
    await c1.call(RPC_METHODS.PROPOSAL_ACCEPT, { proposalId: 'prop-1' });
    expect(bridge.store.getProposals()).toHaveLength(0);
    expect(bridge.store.getXml()).toContain('status="confirmed"');

    // Undo restores draft state; redo restores confirmed state
    const undoRes = await c1.call('canvas.undo');
    expect((undoRes.result as { ok: boolean }).ok).toBe(true);
    expect(bridge.store.getProposals()).toHaveLength(1);

    const redoRes = await c1.call('canvas.redo');
    expect((redoRes.result as { ok: boolean }).ok).toBe(true);
    expect(bridge.store.getProposals()).toHaveLength(0);

    // Reject proposal removes draft cells cleanly while leaving confirmed cells intact
    await c1.call(RPC_METHODS.CANVAS_APPLY_PATCH, {
      patch: {
        schemaVersion: '1.0',
        patchId: 'patch-temp',
        mode: 'draft',
        ops: [
          {
            op: 'add_node',
            id: 'n-temp',
            label: 'Temporary Draft',
            proposal: true,
            proposalId: 'prop-temp',
          },
          {
            op: 'add_review_note',
            agent: 'Claude',
            targetId: 'n-gw',
            body: 'Check timeout',
          },
        ],
      },
    });
    expect(bridge.store.getProposals()).toHaveLength(1);
    await c1.call(RPC_METHODS.PROPOSAL_REJECT, { proposalId: 'prop-temp' });
    expect(bridge.store.getProposals()).toHaveLength(0);
    expect(bridge.store.getSnapshot().pages[0]!.nodes.some((n) => n.id === 'n-gw')).toBe(true);
    expect(bridge.store.getSnapshot().pages[0]!.nodes.some((n) => n.id === 'n-temp')).toBe(false);

    // Toggle review layer visibility
    const visRes = await c1.call(RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY, {
      layerId: 'layer-review-claude',
      visible: false,
    });
    expect((visRes.result as { found: boolean }).found).toBe(true);
    expect(
      bridge.store.getSnapshot().pages[0]!.layers.find((l) => l.id === 'layer-review-claude')
        ?.visible,
    ).toBe(false);

    ws1.close();
    ws2.close();
  });

  it('serves /healthz, /api/agents, static assets with loopback CORS, and never leaks secrets', async () => {
    const dir = makeTempDir();
    const pluginDist = path.join(dir, 'plugin-dist');
    fs.mkdirSync(pluginDist, { recursive: true });
    fs.writeFileSync(path.join(pluginDist, 'qbotdraw-plugin.js'), 'console.log("qbotdraw");');

    const secretOpenAi = 'sk-supersecret-openai-999999';
    const secretAnthropic = 'sk-ant-supersecret-claude-888888';
    const secretQbot = 'qbot-secret-token-777777';
    const secretBridge = 'bridge-secret-token-666666';

    const bridge = createBridgeServer({
      config: { port: 0, bridgeToken: secretBridge, pluginDistDir: pluginDist },
      env: {
        OPENAI_API_KEY: secretOpenAi,
        ANTHROPIC_API_KEY: secretAnthropic,
        QBOT_URL: 'http://127.0.0.1:7734',
        QBOT_TOKEN: secretQbot,
      },
    });
    servers.push(bridge);
    const addr = await bridge.start();

    const healthRes = await fetch(`${addr.url}/healthz`);
    const healthText = await healthRes.text();
    const health = JSON.parse(healthText) as {
      ok: boolean;
      clients: number;
      hasCanvas: boolean;
      agents: Record<string, boolean>;
    };
    expect(health.ok).toBe(true);
    expect(health.hasCanvas).toBe(true);
    expect(health.agents.openai).toBe(true);
    expect(health.agents.anthropic).toBe(true);
    expect(health.agents.deepseek).toBe(false);
    expect(healthText).not.toContain(secretOpenAi);
    expect(healthText).not.toContain(secretAnthropic);
    expect(healthText).not.toContain(secretQbot);
    expect(healthText).not.toContain(secretBridge);

    const agentsRes = await fetch(`${addr.url}/api/agents`);
    const agentsText = await agentsRes.text();
    const agentsJson = JSON.parse(agentsText) as {
      agents: Array<{ id: string; available: boolean }>;
    };
    expect(agentsJson.agents.length).toBeGreaterThanOrEqual(7);
    expect(agentsText).not.toContain(secretOpenAi);
    expect(agentsText).not.toContain(secretAnthropic);
    expect(agentsText).not.toContain(secretQbot);
    expect(agentsText).not.toContain(secretBridge);

    // Placeholder HTML when workbench/index.html is not built yet
    const rootRes = await fetch(`${addr.url}/`);
    expect(rootRes.status).toBe(200);
    expect(await rootRes.text()).toContain('qbotdraw Bridge is running');

    // Plugin JS with loopback CORS header
    const pluginRes = await fetch(`${addr.url}/plugin/qbotdraw-plugin.js`, {
      headers: { Origin: 'http://localhost:8080' },
    });
    expect(pluginRes.status).toBe(200);
    expect(pluginRes.headers.get('access-control-allow-origin')).toBe('http://localhost:8080');
    expect(await pluginRes.text()).toContain('qbotdraw');

    // Non-loopback Origin rejected on WS upgrade
    await expect(
      connectWs(addr.wsUrl, { Origin: 'https://evil.example.com' }),
    ).rejects.toThrow();

    // Bridge token enforcement over WS
    const wsUnauth = await connectWs(addr.wsUrl);
    const unauthClient = createWsClient(wsUnauth);
    const blocked = await unauthClient.call(RPC_METHODS.PROVIDERS_LIST);
    expect((blocked.error as { code: number }).code).toBe(-32001);

    const authHello = await unauthClient.call(RPC_METHODS.HELLO, {
      clientId: 'auth-client',
      frontendMode: 'embed-workbench',
      token: secretBridge,
    });
    expect(authHello.error).toBeUndefined();
    wsUnauth.close();
  });

  it('hydrates new tabs via welcome.activeCanvas, rejects stale empty syncs, and broadcasts selection changes', async () => {
    const dir = makeTempDir();
    const bridge = createBridgeServer({
      config: { port: 0, pluginDistDir: path.join(dir, 'plugin-dist') },
      env: {},
    });
    servers.push(bridge);
    const addr = await bridge.start();

    // Tab 1 draws a node
    const ws1 = await connectWs(addr.wsUrl);
    const c1 = createWsClient(ws1);
    await c1.call(RPC_METHODS.HELLO, {
      clientId: 'tab-1',
      frontendMode: 'embed-workbench',
    });
    await c1.call(RPC_METHODS.CANVAS_APPLY_PATCH, {
      patch: {
        schemaVersion: '1.0',
        patchId: 'init-cua',
        author: 'Codex',
        summary: '把接入方式拆成 CLI 和 MCP',
        mode: 'draft',
        ops: [{ op: 'add_node', id: 'n-cua', label: 'Computer Use 接入', kind: 'service' }],
      },
    });
    expect(bridge.store.getProposals()[0]?.summary).toBe('把接入方式拆成 CLI 和 MCP');

    // Tab 2 connects later: welcome includes activeCanvas with Computer Use 接入
    const ws2 = await connectWs(addr.wsUrl);
    const c2 = createWsClient(ws2);
    const hello2 = await c2.call(RPC_METHODS.HELLO, {
      clientId: 'tab-2',
      frontendMode: 'embed-workbench',
    });
    const welcome2 = hello2.result as {
      activeCanvas?: { xml: string; revision: number; hasContent?: boolean };
    };
    expect(welcome2.activeCanvas?.hasContent).toBe(true);
    expect(welcome2.activeCanvas?.revision).toBe(1);
    expect(welcome2.activeCanvas?.xml).toContain('Computer Use 接入');

    // Even if a stale Tab 2 pushes an empty canvas (revision: 0), Bridge rejects overwrite and pushes canonical canvas back
    const staleSync = await c2.call(RPC_METHODS.CANVAS_SYNC, {
      xml: createEmptyMxFileXml('Main', 'page-1'),
      activePageId: 'page-1',
      selectedIds: [],
      revision: 0,
      baseRevision: 0,
    });
    expect((staleSync.result as { accepted: boolean; stale: boolean }).accepted).toBe(false);
    expect((staleSync.result as { accepted: boolean; stale: boolean }).stale).toBe(true);
    expect(bridge.store.getSnapshot().pages[0]!.nodes.some((n) => n.id === 'n-cua')).toBe(true);
    const healNotif = await c2.waitForNotification(RPC_METHODS.CANVAS_SYNC);
    expect((healNotif.params as { xml: string }).xml).toContain('Computer Use 接入');

    // Tab 1 selects n-cua -> Tab 2 receives selection broadcast
    await c1.call(RPC_METHODS.CANVAS_SELECTION_CHANGED, {
      pageId: 'page-1',
      selectedIds: ['n-cua'],
    });
    const selNotif = await c2.waitForNotification(RPC_METHODS.CANVAS_SELECTION_CHANGED);
    expect((selNotif.params as { selectedIds: string[] }).selectedIds).toEqual(['n-cua']);

    ws1.close();
    ws2.close();
  });

  it('rejects stale non-empty full-canvas syncs with canvas.conflict while preserving peer changes until force sync', async () => {
    const dir = makeTempDir();
    const bridge = createBridgeServer({
      config: { port: 0, pluginDistDir: path.join(dir, 'plugin-dist') },
      env: {},
    });
    servers.push(bridge);
    const addr = await bridge.start();

    const ws1 = await connectWs(addr.wsUrl);
    const ws2 = await connectWs(addr.wsUrl);
    const c1 = createWsClient(ws1);
    const c2 = createWsClient(ws2);

    await c1.call(RPC_METHODS.HELLO, { clientId: 'tab-1', frontendMode: 'embed-workbench' });
    await c2.call(RPC_METHODS.HELLO, { clientId: 'tab-2', frontendMode: 'embed-workbench' });

    // Both tabs start at rev 1 with node A
    const { applyGraphPatchToXml } = await import('@qbotdraw/protocol');
    const xmlWithA = applyGraphPatchToXml(createEmptyMxFileXml('Main', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'add-a',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n-a', label: 'Node A', kind: 'service' }],
    }).xml;

    await c1.call(RPC_METHODS.CANVAS_SYNC, {
      xml: xmlWithA,
      activePageId: 'page-1',
      selectedIds: [],
      revision: 1,
      baseRevision: 0,
    });
    await c2.waitForNotification(RPC_METHODS.CANVAS_SYNC);

    // Tab 2 adds Node B -> Bridge advances to revision 2 containing [A, B]
    const xmlWithAB = applyGraphPatchToXml(xmlWithA, {
      schemaVersion: '1.0',
      patchId: 'add-b',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n-b', label: 'Node B', kind: 'service' }],
    }).xml;

    const sync2 = await c2.call(RPC_METHODS.CANVAS_SYNC, {
      xml: xmlWithAB,
      activePageId: 'page-1',
      selectedIds: [],
      revision: 2,
      baseRevision: 1,
    });
    expect((sync2.result as { accepted: boolean; revision: number }).accepted).toBe(true);
    expect((sync2.result as { accepted: boolean; revision: number }).revision).toBe(2);

    // Tab 1 (still based on revision 1) edits A -> A' without B and sends full XML with baseRevision: 1
    const staleXmlWithAPrime = applyGraphPatchToXml(xmlWithA, {
      schemaVersion: '1.0',
      patchId: 'edit-a',
      mode: 'direct',
      ops: [{ op: 'update_node', id: 'n-a', label: 'Node A Edited' }],
    }).xml;

    const conflictSync = await c1.call(RPC_METHODS.CANVAS_SYNC, {
      xml: staleXmlWithAPrime,
      activePageId: 'page-1',
      selectedIds: [],
      revision: 2,
      baseRevision: 1,
    });
    expect(conflictSync.result).toMatchObject({
      accepted: false,
      stale: true,
      conflict: true,
      revision: 2,
    });

    // Bridge preserved Node B and sent canvas.conflict (NOT a clobbering canvas.sync) to Tab 1
    expect(bridge.store.getSnapshot().pages[0]!.nodes.map((n) => n.id)).toEqual(
      expect.arrayContaining(['n-a', 'n-b']),
    );
    const conflictNotif = await c1.waitForNotification(RPC_METHODS.CANVAS_CONFLICT);
    expect((conflictNotif.params as { serverRevision: number; serverXml: string }).serverRevision).toBe(2);
    expect((conflictNotif.params as { serverXml: string }).serverXml).toContain('Node B');

    // Explicit force override on current serverRevision succeeds
    const forced = await c1.call(RPC_METHODS.CANVAS_SYNC, {
      xml: staleXmlWithAPrime,
      activePageId: 'page-1',
      selectedIds: [],
      revision: 3,
      baseRevision: 2,
      force: true,
    });
    expect((forced.result as { accepted: boolean; revision: number }).accepted).toBe(true);
    expect(bridge.store.getXml()).toContain('Node A Edited');

    ws1.close();
    ws2.close();
  });
  it('does not mistake its own save for an external edit when the XML ends with a newline', () => {
    const dir = makeTempDir();
    const diagramPath = path.join(dir, 'self-write.drawio');
    const store = new CanvasStore({ filePath: diagramPath });
    const reloads: number[] = [];
    store.on('file_reload', (evt: { revision: number }) => reloads.push(evt.revision));

    // Draw.io serialises with a trailing newline; the Bridge saves it verbatim.
    const xml = `${createEmptyMxFileXml('Page-1', 'page-1').trim()}\n`;
    const synced = store.syncFromClient({ xml, activePageId: 'page-1', selectedIds: [], revision: 1 });
    expect(synced.accepted).toBe(true);
    expect(fs.readFileSync(diagramPath, 'utf8')).toBe(xml);
    const revisionAfterSync = store.getRevision();

    // The watcher fires for the Bridge's own write: nothing to reload.
    expect(store.reloadFromFile()).toBe(false);
    expect(reloads).toEqual([]);
    expect(store.getRevision()).toBe(revisionAfterSync);

    // A real external edit is still picked up.
    const external = xml.replace('Page-1', 'Renamed externally');
    expect(external).not.toBe(xml);
    fs.writeFileSync(diagramPath, external, 'utf8');
    expect(store.reloadFromFile()).toBe(true);
    expect(reloads).toEqual([revisionAfterSync + 1]);

    store.stopWatching();
  });
});
