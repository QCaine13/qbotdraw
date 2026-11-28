import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { makeRpcRequest, RPC_METHODS } from '@qbotdraw/protocol';
import { AcpAdapter } from '../src/adapters/acp.js';
import {
  QbotAdapter,
  unicodeScalarLength,
  validateQbotBaseUrl,
} from '../src/adapters/qbot.js';
import { BridgeServer, createBridgeServer } from '../src/server.js';

const mockServers: http.Server[] = [];
const bridgeServers: BridgeServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (bridgeServers.length > 0) {
    await bridgeServers.pop()!.stop();
  }
  while (mockServers.length > 0) {
    const s = mockServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('QbotAdapter & AcpAdapter', () => {
  it('enforces QBOT_URL security rules and Unicode scalar offset counting', () => {
    expect(validateQbotBaseUrl('https://qbot.example.com/')).toBe('https://qbot.example.com');
    expect(validateQbotBaseUrl('http://127.0.0.1:7734')).toBe('http://127.0.0.1:7734');
    expect(validateQbotBaseUrl('http://localhost:7734')).toBe('http://localhost:7734');

    expect(() => validateQbotBaseUrl('http://remote.example.com')).toThrow(/loopback/i);
    expect(() => validateQbotBaseUrl('https://user:pass@qbot.example.com')).toThrow(/credentials/i);
    expect(() => validateQbotBaseUrl('https://qbot.example.com?foo=bar')).toThrow(/query/i);
    expect(() => validateQbotBaseUrl('https://qbot.example.com#frag')).toThrow(/fragment/i);

    // Multi-byte emoji: UTF-16 length is 4, Unicode scalar count is 2
    expect('🚀🔥'.length).toBe(4);
    expect(unicodeScalarLength('🚀🔥')).toBe(2);
  });

  it('communicates with mock qbotd with X-Qbot-Device, strict payloads, /live Unicode scalar offsets, and WS approval forwarding', async () => {
    const qbotToken = 'qbot-live-secret-token-9999';
    const cfId = 'cf-client-id-123';
    const cfSecret = 'cf-client-secret-abcde';
    const deviceId = 'macbook-pro_01';

    let liveCallCount = 0;
    const seenContentFromOffsets: number[] = [];
    let approvedToolCallId: string | undefined;
    let seenHeadersOnMessage: http.IncomingHttpHeaders = {};
    let seenAgentBotsHeader: string | undefined;

    const mockQbotd = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;

        if (req.headers.authorization !== `Bearer ${qbotToken}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'unauthorized', message: 'bad token' }));
          return;
        }
        if (
          req.headers['cf-access-client-id'] !== cfId ||
          req.headers['cf-access-client-secret'] !== cfSecret
        ) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'forbidden', message: 'missing cf headers' }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/v1/bots') {
          seenAgentBotsHeader = String(req.headers['x-qbot-agent-bots'] ?? '');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([{ id: 'architect-bot', name: 'Architect Bot' }]));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/v1/conversations') {
          // Strict schema enforcement like real qbotd (422 on unknown fields)
          const allowed = new Set(['bot_id', 'title', 'workdir']);
          for (const key of Object.keys(body ?? {})) {
            if (!allowed.has(key)) {
              res.writeHead(422, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ code: 'invalid_request', message: `unknown field ${key}` }));
              return;
            }
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'conv-42', bot_id: body?.bot_id }));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/v1/conversations/conv-42/messages') {
          seenHeadersOnMessage = req.headers;
          const allowed = new Set(['request_id', 'content', 'attachments', 'agent']);
          for (const key of Object.keys(body ?? {})) {
            if (!allowed.has(key)) {
              res.writeHead(422, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ code: 'invalid_request', message: `unknown field ${key}` }));
              return;
            }
          }
          expect(typeof body?.request_id).toBe('string');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'gen-100', status: 'running' }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/v1/generations/gen-100/live') {
          seenContentFromOffsets.push(Number(url.searchParams.get('content_from') ?? '0'));
          liveCallCount++;
          if (liveCallCount === 1) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                version: 1,
                step: 1,
                status: 'waiting_approval',
                finished: false,
                content_delta: '🚀Plan: ',
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              version: 2,
              step: 2,
              status: 'completed',
              finished: true,
              content_delta: 'approved!',
            }),
          );
          return;
        }

        if (req.method === 'GET' && url.pathname === '/v1/approvals') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                tool_call_id: 'tc-77',
                conversation_id: 'conv-42',
                bot_id: 'architect-bot',
                tool_name: 'mcp.qbotdraw.propose_patch',
                summary: 'Propose adding queue node',
                arguments: { patch: { ops: [] } },
              },
            ]),
          );
          return;
        }

        if (req.method === 'POST' && url.pathname === '/v1/tool-calls/tc-77/approve') {
          approvedToolCallId = 'tc-77';
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });
    mockServers.push(mockQbotd);
    await new Promise<void>((resolve) => mockQbotd.listen(0, '127.0.0.1', () => resolve()));
    const qbotPort = (mockQbotd.address() as { port: number }).port;

    const qbotAdapter = new QbotAdapter({
      baseUrl: `http://127.0.0.1:${qbotPort}`,
      token: qbotToken,
      deviceId,
      cfAccessClientId: cfId,
      cfAccessClientSecret: cfSecret,
      agentBots: true,
      liveWaitSecs: 1,
    });

    const bridge = createBridgeServer({
      config: { port: 0 },
      env: {},
      qbotAdapter,
    });
    bridgeServers.push(bridge);
    const addr = await bridge.start();

    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(addr.wsUrl);
      sock.once('open', () => resolve(sock));
      sock.once('error', reject);
    });

    const receivedApprovals: Array<{ toolCallId: string; toolName: string }> = [];
    const responses = new Map<number, Record<string, unknown>>();
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (msg.method === RPC_METHODS.QBOT_APPROVAL_REQUESTED) {
        receivedApprovals.push(msg.params as { toolCallId: string; toolName: string });
      } else if (typeof msg.id === 'number') {
        responses.set(msg.id, msg);
      }
    });

    const rpc = (id: number, method: string, params?: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        ws.send(JSON.stringify(makeRpcRequest(id, method, params)));
        const check = setInterval(() => {
          if (responses.has(id)) {
            clearInterval(check);
            resolve(responses.get(id)!);
          }
        }, 10);
      });

    await rpc(1, RPC_METHODS.HELLO, {
      clientId: 'qbot-ui',
      frontendMode: 'embed-workbench',
    });

    const chatRes = await rpc(2, RPC_METHODS.CHAT_SEND, {
      requestId: 'req-qbot-1',
      prompt: 'Review architecture',
      target: { provider: 'qbot', label: 'qbot' },
      contextMode: 'page',
      mode: 'ask',
    });

    expect((chatRes.result as { text: string }).text).toBe('🚀Plan: approved!');
    expect(seenAgentBotsHeader).toBe('1');
    expect(seenHeadersOnMessage['x-qbot-device']).toBe(deviceId);
    // '🚀Plan: ' has UTF-16 length 8, Unicode scalar length 7!
    expect(seenContentFromOffsets).toEqual([0, 7]);
    expect(receivedApprovals).toHaveLength(1);
    expect(receivedApprovals[0]!.toolCallId).toBe('tc-77');
    expect(receivedApprovals[0]!.toolName).toBe('mcp.qbotdraw.propose_patch');

    // User clicks Approve in UI -> forwarded to POST /v1/tool-calls/tc-77/approve
    const decideRes = await rpc(3, RPC_METHODS.QBOT_APPROVAL_DECIDE, {
      toolCallId: 'tc-77',
      decision: 'approve',
      remember: true,
    });
    expect((decideRes.result as { ok: boolean }).ok).toBe(true);
    expect(approvedToolCallId).toBe('tc-77');

    ws.close();
  });

  it('runs a mocked stdio ACP subprocess and strips unrelated secret env vars', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-acp-test-'));
    tempDirs.push(dir);
    const mockScript = path.join(dir, 'mock-acp.mjs');
    fs.writeFileSync(
      mockScript,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    const leaked = Boolean(process.env.OPENAI_API_KEY || process.env.QBOT_TOKEN);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { delta: 'ACP reply (leaked=' + leaked + ')' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
}
`,
    );

    const adapter = new AcpAdapter(
      { command: process.execPath, args: [mockScript], timeoutMs: 5000 },
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OPENAI_API_KEY: 'sk-must-not-leak-to-acp',
        QBOT_TOKEN: 'qbot-must-not-leak-to-acp',
      },
    );
    expect(adapter.isConfigured()).toBe(true);

    const deltas: string[] = [];
    const res = await adapter.runPrompt({
      prompt: 'Inspect architecture',
      onDelta: (d) => deltas.push(d),
    });

    expect(res.sessionId).toBe('sess-1');
    expect(res.text).toBe('ACP reply (leaked=false)');
    expect(deltas).toEqual(['ACP reply (leaked=false)']);
  });
});
