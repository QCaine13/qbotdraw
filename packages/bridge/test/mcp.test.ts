import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { QBOTDRAW_MCP_TOOLS } from '@qbotdraw/protocol';
import { runMcpStdio } from '../src/mcp-stdio.js';
import { BridgeServer, createBridgeServer } from '../src/server.js';

const servers: BridgeServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function postMcp(
  url: string,
  payload: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
  };
}

describe('MCP Streamable HTTP & Stdio Server', () => {
  it('implements initialize, tools/list with exact readOnlyHint annotations, and read/write tools/call with <400 char summaries', async () => {
    const bearer = 'mcp-secret-token-12345';
    const bridge = createBridgeServer({
      config: { port: 0, mcpBearerToken: bearer },
      env: {},
    });
    servers.push(bridge);
    const addr = await bridge.start();

    // Missing bearer rejected with 401
    const unauth = await postMcp(addr.mcpUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
    });
    expect(unauth.status).toBe(401);

    // Non-loopback origin rejected with 403
    const badOrigin = await postMcp(
      addr.mcpUrl,
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      { Authorization: `Bearer ${bearer}`, Origin: 'https://attacker.test' },
    );
    expect(badOrigin.status).toBe(403);

    const authHeaders = { Authorization: `Bearer ${bearer}` };

    // initialize
    const init = await postMcp(
      addr.mcpUrl,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      authHeaders,
    );
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    // notifications/initialized returns 202
    const notif = await postMcp(
      addr.mcpUrl,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { ...authHeaders, 'Mcp-Session-Id': sessionId! },
    );
    expect(notif.status).toBe(202);

    // tools/list verifies all 13 tools and readOnlyHint annotations
    const list = await postMcp(
      addr.mcpUrl,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      authHeaders,
    );
    const tools = (
      list.json?.result as {
        tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }>;
      }
    ).tools;
    expect(tools).toHaveLength(QBOTDRAW_MCP_TOOLS.length);

    const readTools = [
      'get_canvas_snapshot',
      'get_selection_context',
      'list_pages',
      'get_review_notes',
      'export_canvas_image',
      'get_design_context',
    ];
    const writeTools = [
      'propose_patch',
      'apply_patch',
      'add_review_note',
      'accept_proposal',
      'reject_proposal',
      'highlight_cells',
      'sync_design_context',
    ];
    for (const name of readTools) {
      expect(tools.find((t) => t.name === name)?.annotations.readOnlyHint).toBe(true);
    }
    for (const name of writeTools) {
      expect(tools.find((t) => t.name === name)?.annotations.readOnlyHint).toBe(false);
    }

    // propose_patch enforces draft mode even if caller passes mode: 'direct'
    const proposeRes = await postMcp(
      addr.mcpUrl,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'propose_patch',
          arguments: {
            patch: {
              schemaVersion: '1.0',
              patchId: 'mcp-p1',
              mode: 'direct',
              ops: [
                {
                  op: 'add_node',
                  id: 'n-api',
                  label: 'Order API',
                  kind: 'service',
                  proposal: false,
                  proposalId: 'prop-mcp',
                },
              ],
            },
          },
        },
      },
      authHeaders,
    );
    const proposeResult = proposeRes.json?.result as {
      content: Array<{ type: string; text: string }>;
      structuredContent: { mode: string; createdIds: string[] };
    };
    expect(proposeResult.structuredContent.mode).toBe('draft');
    expect(proposeResult.structuredContent.createdIds).toContain('n-api');
    expect(proposeResult.content[0]!.text.length).toBeLessThan(400);
    expect(bridge.store.getProposals()).toHaveLength(1);

    // add_review_note + get_review_notes
    const noteRes = await postMcp(
      addr.mcpUrl,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'add_review_note',
          arguments: {
            agent: 'Antigravity',
            targetId: 'n-api',
            severity: 'warning',
            title: 'Rate Limit',
            body: 'Add token bucket limiter on Order API.',
          },
        },
      },
      authHeaders,
    );
    expect(
      (noteRes.json?.result as { content: Array<{ text: string }> }).content[0]!.text.length,
    ).toBeLessThan(400);

    const readNotes = await postMcp(
      addr.mcpUrl,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'get_review_notes', arguments: { agent: 'Antigravity' } },
      },
      authHeaders,
    );
    const notesStructured = (
      readNotes.json?.result as { structuredContent: { notes: Array<{ agent: string }> } }
    ).structuredContent;
    expect(notesStructured.notes).toHaveLength(1);
    expect(notesStructured.notes[0]!.agent).toBe('Antigravity');

    // get_canvas_snapshot & export_canvas_image
    const snap = await postMcp(
      addr.mcpUrl,
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'get_canvas_snapshot', arguments: {} },
      },
      authHeaders,
    );
    const snapResult = snap.json?.result as {
      content: Array<{ text: string }>;
      structuredContent: { nodeCount: number };
    };
    expect(snapResult.content[0]!.text.length).toBeLessThan(400);
    expect(snapResult.structuredContent.nodeCount).toBeGreaterThanOrEqual(2);

    const img = await postMcp(
      addr.mcpUrl,
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'export_canvas_image', arguments: { format: 'svg' } },
      },
      authHeaders,
    );
    const imgResult = img.json?.result as {
      content: Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    };
    expect(imgResult.content[0]!.text!.length).toBeLessThan(400);
    expect(imgResult.content[1]!.type).toBe('image');
    expect(imgResult.content[1]!.data!.length).toBeLessThan(1_400_000);

    // accept_proposal
    await postMcp(
      addr.mcpUrl,
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'accept_proposal', arguments: { proposalId: 'prop-mcp' } },
      },
      authHeaders,
    );
    expect(bridge.store.getProposals()).toHaveLength(0);

    // DELETE /mcp closes session cleanly
    const del = await fetch(addr.mcpUrl, {
      method: 'DELETE',
      headers: { ...authHeaders, 'Mcp-Session-Id': sessionId! },
    });
    expect(del.status).toBe(204);
  });

  it('supports stdio transport in standalone file mode and HTTP proxy mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-mcp-stdio-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'standalone.drawio');

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (chunk: Buffer) => {
      lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    });

    const runPromise = runMcpStdio({ filePath, input, output });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_pages', arguments: {} },
      }) + '\n',
    );
    input.end();
    await runPromise;

    expect(lines).toHaveLength(2);
    const pagesResp = JSON.parse(lines[1]!) as {
      result: { structuredContent: { pages: Array<{ id: string }> } };
    };
    expect(pagesResp.result.structuredContent.pages).toHaveLength(1);

    // HTTP proxy mode connecting to live BridgeServer with bearer token
    const bearer = 'stdio-proxy-bearer-98765';
    const bridge = createBridgeServer({
      config: { port: 0, mcpBearerToken: bearer },
      env: {},
    });
    servers.push(bridge);
    const addr = await bridge.start();

    const proxyIn = new PassThrough();
    const proxyOut = new PassThrough();
    const proxyLines: string[] = [];
    proxyOut.on('data', (chunk: Buffer) => {
      proxyLines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    });

    const proxyPromise = runMcpStdio({
      bridgeUrl: addr.mcpUrl,
      bearerToken: bearer,
      input: proxyIn,
      output: proxyOut,
    });
    proxyIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
    proxyIn.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    proxyIn.end();
    await proxyPromise;

    expect(proxyLines).toHaveLength(2);
    const listResp = JSON.parse(proxyLines[1]!) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listResp.result.tools).toHaveLength(QBOTDRAW_MCP_TOOLS.length);
  });
});
