import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  makeRpcRequest,
  RPC_METHODS,
  WelcomeResult,
} from '@qbotdraw/protocol';
import { buildUnifiedTurnPrompt } from '../src/adapters/unified-action.js';
import { LlmRouter } from '../src/adapters/llm-router.js';
import { CanvasStore } from '../src/canvas-store.js';
import { ContextStore, resolveDefaultContextStorePath } from '../src/context-store.js';
import { McpServerHandler } from '../src/mcp.js';
import { BridgeServer, createBridgeServer } from '../src/server.js';
import { ThreadStore } from '../src/thread-store.js';

const servers: BridgeServer[] = [];
const httpServers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
  while (httpServers.length > 0) {
    const s = httpServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-ctx-test-'));
  tempDirs.push(dir);
  return dir;
}

function startMockHttp(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string }> {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
    });
    httpServers.push(srv);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function connectWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('Shared Design Context (Gemini <-> QbotDraw)', () => {
  it('persists document brief, page notes, entries, deleteEntry, clearContext, and upsertReviewSummary', () => {
    const dir = makeTempDir();
    const filePath = resolveDefaultContextStorePath(path.join(dir, 'arch.drawio'), {
      QBOTDRAW_DATA_DIR: dir,
    });
    const store1 = new ContextStore({ filePath, persist: true });
    const synced = store1.syncFromAgent({
      source: 'Gemini',
      documentBrief: '核心目标：支撑每日千万级风控决策',
      pageId: 'page-1',
      pageNote: '主链路聚焦低延迟拦截',
      entry: {
        kind: 'decision',
        scope: 'document',
        title: '状态存储选型',
        content: '采用 Redis Cluster 存储滑动窗口计数器',
      },
    });
    expect(synced.addedEntry?.id).toMatch(/^ctx-/);
    expect(synced.context.updatedBy).toBe('Gemini');

    store1.upsertReviewSummary({
      pageId: 'page-1',
      pageName: 'Page-1',
      summary: 'Claude (2条): 补充降级开关 | Kimi (1条): 建议增加限流兜底',
    });

    // Reload from disk in a new instance
    const store2 = new ContextStore({ filePath, persist: true });
    const loaded = store2.getContext();
    expect(loaded.documentBrief).toContain('千万级风控决策');
    expect(loaded.pageNotes['page-1']).toBe('主链路聚焦低延迟拦截');
    expect(loaded.entries).toHaveLength(2);
    expect(loaded.entries[1]?.kind).toBe('review_summary');

    // upsertReviewSummary replaces previous summary for the same page
    store2.upsertReviewSummary({
      pageId: 'page-1',
      pageName: 'Page-1',
      summary: '第二轮评审汇总',
    });
    expect(store2.getContext().entries.filter((e) => e.kind === 'review_summary')).toHaveLength(1);
    expect(store2.getContext().entries.find((e) => e.kind === 'review_summary')?.content).toBe('第二轮评审汇总');

    // deleteEntry & clearContext
    expect(store2.deleteEntry(synced.addedEntry!.id)).toBe(true);
    expect(store2.deleteEntry('nonexistent')).toBe(false);
    expect(store2.getContext().entries).toHaveLength(1);

    const cleared = store2.clearContext();
    expect(cleared.documentBrief).toBe('');
    expect(cleared.pageNotes).toEqual({});
    expect(cleared.entries).toHaveLength(0);
  });

  it('round-trips sync_design_context, propose_patch.contextNote, and get_design_context via MCP', async () => {
    const store = new CanvasStore();
    store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'seed-1',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'n-gw', label: 'API Gateway', kind: 'service' },
        {
          op: 'add_review_note',
          targetId: 'n-gw',
          agent: 'Claude',
          severity: 'warning',
          title: '单点风险',
          body: '需要多可用区冗余部署',
        },
      ],
    });
    const contextStore = new ContextStore({ persist: false });
    const threadStore = new ThreadStore({ persist: false });
    threadStore.appendMessage('t-1', {
      id: 'm-1',
      role: 'user',
      text: '这个网关目前吞吐目标是 10k QPS',
      timestamp: 1000,
    });
    threadStore.appendMessage('t-1', {
      id: 'm-2',
      role: 'assistant',
      agent: 'Claude Code (本机)',
      text: '建议在网关前加一层负载均衡并做连接池隔离',
      timestamp: 2000,
    });

    const mcp = new McpServerHandler({ store, contextStore, threadStore });

    // Empty sync fails with McpToolInputError
    const emptyErr = await mcp.callTool('sync_design_context', { source: 'Gemini' });
    expect(emptyErr.isError).toBe(true);

    // 1. sync_design_context writes business background & decision
    const syncRes = await mcp.callTool('sync_design_context', {
      source: 'Gemini',
      documentBrief: '出海电商网关重构，预算要求不能引入额外商业中间件',
      pageId: 'page-1',
      pageNote: '重点评审网关与风控的同步调用边界',
      entry: {
        kind: 'constraint',
        scope: 'document',
        title: '技术栈约束',
        content: '必须复用现有 Go + Redis 集群',
      },
    });
    expect(syncRes.isError).toBeUndefined();
    expect(syncRes.structuredContent).toMatchObject({
      updatedBy: 'Gemini',
      pageId: 'page-1',
      entryCount: 1,
    });

    // 2. propose_patch with contextNote auto-appends to Shared Design Context
    const patchRes = await mcp.callTool('propose_patch', {
      patch: {
        schemaVersion: '1.0',
        patchId: 'p-ctx-1',
        author: 'Gemini',
        summary: 'Add Redis Rate Limiter',
        ops: [{ op: 'add_node', id: 'n-rl', label: 'Rate Limiter', kind: 'guardrail' }],
      },
      contextNote: '限流器放在网关后，保护下游库存服务不被突发流量打垮',
    });
    expect(patchRes.isError).toBeUndefined();
    expect(patchRes.structuredContent?.contextSynced).toBe(true);

    // 3. get_design_context returns synced entries + recent in-app chat + review notes + markdown
    const getRes = await mcp.callTool('get_design_context', { pageId: 'page-1' });
    expect(getRes.isError).toBeUndefined();
    const sc = getRes.structuredContent as {
      documentBrief: string;
      pageNote: string;
      entries: Array<{ content: string; source: string }>;
      recentChat: Array<{ text: string }>;
      reviewNotes: Array<{ agent: string; label: string }>;
      markdown: string;
    };
    expect(sc.documentBrief).toContain('出海电商网关重构');
    expect(sc.pageNote).toContain('同步调用边界');
    expect(sc.entries).toHaveLength(2);
    expect(sc.entries[1]?.content).toContain('突发流量');
    expect(sc.recentChat).toHaveLength(2);
    expect(sc.recentChat[0]?.text).toContain('10k QPS');
    expect(sc.reviewNotes).toHaveLength(1);
    expect(sc.reviewNotes[0]?.label).toContain('多可用区冗余部署');
    expect(sc.markdown).toContain('## Shared Design Context');
  });

  it('injects Shared Design Context + recent chat into review prompts and broadcasts HTTP/WS updates', async () => {
    const dir = makeTempDir();
    const seenPrompts: string[] = [];

    const mockOpenAi = await startMockHttp((_req, body, res) => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      seenPrompts.push(parsed.messages.map((m) => m.content).join('\n'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: '基于共享背景确认：已对齐 10k QPS 目标与 Go 约束',
                  notes: [
                    {
                      targetId: 'n-gw',
                      severity: 'suggestion',
                      title: '限流策略细化',
                      body: '建议按商户维度在 Redis Cluster 上做令牌桶限流',
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );
    });

    const srv = createBridgeServer({
      config: { port: 0, mcpBearerToken: undefined, bridgeToken: undefined },
      env: { QBOTDRAW_DATA_DIR: dir },
      llmOptions: {
        env: {
          OPENAI_API_KEY: 'test-key-1234',
          OPENAI_BASE_URL: `${mockOpenAi.url}/v1`,
        },
      },
    });
    servers.push(srv);
    const addr = await srv.start();

    srv.store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'seed-srv',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n-gw', label: 'Gateway', kind: 'service' }],
    });
    srv.threadStore.appendMessage('t-srv', {
      id: 'm-u1',
      role: 'user',
      text: '我们要保证商户下单链路绝对不能丢单',
      timestamp: 1000,
    });

    // Connect WebSocket client & watch notifications
    const ws = await connectWs(addr.wsUrl);
    const notifications: Array<{ method: string; params: unknown }> = [];
    const rpcReplies = new Map<string | number, Record<string, unknown>>();
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if ('id' in msg && msg.id !== undefined) {
        rpcReplies.set(msg.id as string | number, msg);
      } else if (typeof msg.method === 'string') {
        notifications.push({ method: msg.method, params: msg.params });
      }
    });

    const sendRpc = <T>(id: number, method: string, params: unknown): Promise<T> =>
      new Promise((resolve) => {
        const timer = setInterval(() => {
          const reply = rpcReplies.get(id);
          if (reply) {
            clearInterval(timer);
            rpcReplies.delete(id);
            resolve(reply.result as T);
          }
        }, 10);
        ws.send(JSON.stringify(makeRpcRequest(id, method, params)));
      });

    const welcome = await sendRpc<WelcomeResult>(1, RPC_METHODS.HELLO, {
      protocolVersion: '1.0',
      clientId: 'test-ui',
      frontendMode: 'embed-workbench',
    });
    expect(welcome.designContext?.documentBrief).toBe('');

    // PUT /api/context updates store and broadcasts context.updated over WS
    const putRes = await fetch(`${addr.url}/api/context`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'Gemini',
        documentBrief: '核心前提：所有订单事件必须先落本地事务表再异步投递',
        pageId: 'page-1',
        pageNote: '主方案：Go 网关 + Kafka',
      }),
    });
    expect(putRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    const ctxUpdatedNotif = notifications.find((n) => n.method === RPC_METHODS.DESIGN_CONTEXT_UPDATED);
    expect(ctxUpdatedNotif).toBeDefined();

    // GET /api/context returns the updated context
    const getHttpRes = await fetch(`${addr.url}/api/context`);
    const getHttpJson = (await getHttpRes.json()) as { context: { documentBrief: string; updatedBy?: string } };
    expect(getHttpJson.context.documentBrief).toContain('本地事务表');
    expect(getHttpJson.context.updatedBy).toBe('Gemini');

    // Unified prompt builder also receives formatted Shared Design Context
    const unified = buildUnifiedTurnPrompt({
      snapshot: srv.store.getSnapshot(),
      pageId: 'page-1',
      contextMode: 'page',
      prompt: '检查当前网关设计',
      designContextText: srv.contextStore.formatForLlm({ pageId: 'page-1', pageName: 'Page-1' }),
    });
    expect(unified.promptText).toContain('本地事务表');
    expect(unified.promptText).toContain('Go 网关 + Kafka');

    // Run parallel review -> LLM receives Shared Design Context + Recent In-App Discussion
    await sendRpc(2, RPC_METHODS.REVIEW_RUN_MULTI, {
      requestId: 'rev-ctx-1',
      targets: [{ provider: 'llm', vendor: 'openai', label: 'ChatGPT' }],
      contextMode: 'page',
      pageId: 'page-1',
      focusPrompt: '检查可靠性',
    });

    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain('## Shared Design Context');
    expect(seenPrompts[0]).toContain('本地事务表');
    expect(seenPrompts[0]).toContain('## Recent In-App Discussion');
    expect(seenPrompts[0]).toContain('绝对不能丢单');

    // After review completes, summary is recorded back into ContextStore for Gemini to read via MCP
    const mcpCheck = await srv.mcpHandler.callTool('get_design_context', { pageId: 'page-1' });
    const mcpStructured = mcpCheck.structuredContent as {
      entries: Array<{ kind: string; content: string }>;
    };
    expect(mcpStructured.entries.some((e) => e.kind === 'review_summary' && e.content.includes('已对齐 10k QPS'))).toBe(
      true,
    );

    ws.close();
  });

  it('prepends Shared Design Context and Recent Discussion inside LlmRouter.runParallelReview directly', async () => {
    const captured: string[] = [];
    const mockSrv = await startMockHttp((_req, body, res) => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      captured.push(parsed.messages.map((m) => m.content).join('\n'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Looks aligned.' } }] }));
    });

    const router = new LlmRouter({
      env: {
        OPENAI_API_KEY: 'test-key-5678',
        OPENAI_BASE_URL: `${mockSrv.url}/v1`,
      },
    });
    const store = new CanvasStore();
    store.applyPatch({
      schemaVersion: '1.0',
      patchId: 's1',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n1', label: 'Worker', kind: 'service' }],
    });

    await router.runParallelReview({
      requestId: 'r-direct',
      targets: [{ provider: 'llm', vendor: 'openai', label: 'ChatGPT' }],
      snapshot: store.getSnapshot(),
      contextMode: 'page',
      designContextText: '## Shared Design Context\n已有决定：只部署单区域',
      recentChatSummary: '## Recent In-App Discussion\n- User: 预算有限',
    });

    expect(captured[0]).toContain('只部署单区域');
    expect(captured[0]).toContain('预算有限');
  });
});
