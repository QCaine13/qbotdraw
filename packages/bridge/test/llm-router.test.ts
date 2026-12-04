import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { CanvasStore } from '../src/canvas-store.js';
import { LlmRouter } from '../src/adapters/llm-router.js';

const mockServers: http.Server[] = [];

afterEach(async () => {
  while (mockServers.length > 0) {
    const srv = mockServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
  });
  mockServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, server };
}

describe('LlmRouter (OpenAI-compat, Anthropic, Parallel Review, Resilience & Redaction)', () => {
  it('parses GraphPatch from OpenAI-compatible response, falls back gracefully on prose, and runs parallel multi-agent reviews on isolated layers', async () => {
    const openaiKey = 'sk-test-openai-secret-1111';
    const anthropicKey = 'sk-ant-test-secret-2222';
    const deepseekKey = 'sk-test-deepseek-secret-3333';

    let seenAnthropicHeaders: http.IncomingHttpHeaders = {};
    let modeToggle = 'patch';

    const openaiMock = await startMockServer((req, body, res) => {
      expect(req.headers.authorization).toBe(`Bearer ${openaiKey}`);
      const parsed = JSON.parse(body) as { messages: Array<{ content: string }> };
      const sys = parsed.messages[0]?.content ?? '';

      if (sys.includes('reviewing a Draw.io architecture diagram')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'ChatGPT found missing retries',
                    notes: [
                      {
                        targetId: 'n-api',
                        severity: 'warning',
                        title: 'Add Retry Policy',
                        body: 'Use exponential backoff with jitter.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      if (sys.includes('execution walkthrough')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: '2-step walkthrough',
                    steps: [
                      {
                        title: 'Request enters API',
                        explanation: 'Client hits n-api.',
                        nodeIds: ['n-api'],
                        edgeIds: [],
                      },
                      {
                        title: 'Query DB',
                        explanation: 'API reads from n-db.',
                        nodeIds: ['n-db'],
                        edgeIds: ['e-db'],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      if (modeToggle === 'prose') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    'Consider adding a Redis cache in front of the primary database to reduce latency.',
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  explanation: 'Added Redis Cache in draft mode',
                  patch: {
                    schemaVersion: '1.0',
                    patchId: 'patch-redis',
                    mode: 'draft',
                    ops: [
                      {
                        op: 'add_node',
                        id: 'n-redis',
                        label: 'Redis Cache',
                        kind: 'database',
                        nearNodeId: 'n-api',
                        direction: 'right',
                        proposal: true,
                        proposalId: 'prop-redis',
                      },
                      {
                        op: 'add_edge',
                        id: 'e-redis',
                        source: 'n-api',
                        target: 'n-redis',
                        label: 'cache lookup',
                        proposal: true,
                        proposalId: 'prop-redis',
                      },
                    ],
                  },
                }),
              },
            },
          ],
        }),
      );
    });

    const anthropicMock = await startMockServer((req, _body, res) => {
      seenAnthropicHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                summary: 'Claude security review',
                notes: [
                  {
                    targetId: 'n-api',
                    severity: 'blocker',
                    title: 'Zero-Trust Auth',
                    body: 'Validate JWT signature before DB lookup.',
                  },
                ],
              }),
            },
          ],
        }),
      );
    });

    const deepseekMock = await startMockServer((req, _body, res) => {
      expect(req.headers.authorization).toBe(`Bearer ${deepseekKey}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: 'DeepSeek prose critique: monitor DB connection pool saturation.',
              },
            },
          ],
        }),
      );
    });

    const router = new LlmRouter({
      env: {
        OPENAI_API_KEY: openaiKey,
        OPENAI_BASE_URL: `${openaiMock.url}/v1`,
        ANTHROPIC_API_KEY: anthropicKey,
        ANTHROPIC_BASE_URL: anthropicMock.url,
        DEEPSEEK_API_KEY: deepseekKey,
        DEEPSEEK_BASE_URL: `${deepseekMock.url}/v1`,
      },
    });

    const store = new CanvasStore();
    store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'seed',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'n-api', label: 'API Server', kind: 'service' },
        { op: 'add_node', id: 'n-db', label: 'PostgreSQL', kind: 'database', nearNodeId: 'n-api' },
        { op: 'add_edge', id: 'e-db', source: 'n-api', target: 'n-db', label: 'SQL' },
      ],
    });

    // 1. Valid GraphPatch proposal
    const proposeOut = await router.runChat({
      target: { provider: 'llm', vendor: 'openai', label: 'ChatGPT' },
      prompt: 'Add caching',
      mode: 'propose',
      contextMode: 'selection',
      snapshot: store.getSnapshot(),
      selectedIds: ['n-api'],
    });
    expect(proposeOut.fallbackUsed).toBe(false);
    expect(proposeOut.patch?.ops).toHaveLength(2);
    store.applyPatch(proposeOut.patch!, { enforceDraft: true });
    expect(store.getSnapshot().pages[0]!.nodes.some((n) => n.id === 'n-redis')).toBe(true);

    // 2. Prose fallback resilience
    modeToggle = 'prose';
    const proseOut = await router.runChat({
      target: { provider: 'llm', vendor: 'openai', label: 'ChatGPT' },
      prompt: 'Suggest improvements',
      mode: 'propose',
      contextMode: 'page',
      snapshot: store.getSnapshot(),
    });
    expect(proseOut.fallbackUsed).toBe(true);
    expect(proseOut.patch?.ops[0]?.op).toBe('add_review_note');

    // 3. Parallel multi-agent review -> isolated color-coded layers
    const progressEvents: string[] = [];
    const reviews = await router.runParallelReview({
      requestId: 'rev-1',
      targets: [
        { provider: 'llm', vendor: 'openai', label: 'ChatGPT' },
        { provider: 'llm', vendor: 'anthropic', label: 'Claude' },
        { provider: 'llm', vendor: 'deepseek', label: 'DeepSeek' },
      ],
      snapshot: store.getSnapshot(),
      contextMode: 'selection',
      selectedIds: ['n-api'],
      onProgress: (e) => progressEvents.push(`${e.agent}:${e.status}`),
    });

    expect(seenAnthropicHeaders['x-api-key']).toBe(anthropicKey);
    expect(seenAnthropicHeaders['anthropic-version']).toBe('2023-06-01');
    expect(reviews.every((r) => r.status === 'done')).toBe(true);
    expect(progressEvents).toContain('Claude:done');

    for (const r of reviews) {
      store.applyPatch(r.patch!);
    }

    const layers = store.getSnapshot().pages[0]!.layers;
    const reviewLayers = layers.filter((l) => l.kind === 'review');
    expect(reviewLayers.map((l) => l.id).sort()).toEqual([
      'layer-review-chatgpt',
      'layer-review-claude',
      'layer-review-deepseek',
    ]);
    // Base layer nodes untouched
    const baseNodes = store.getSnapshot().pages[0]!.nodes.filter((n) => n.layerId === '1');
    expect(baseNodes.some((n) => n.id === 'n-api')).toBe(true);

    // 4. Dry-run walkthrough
    const dryRun = await router.runChat({
      target: { provider: 'llm', vendor: 'openai', label: 'ChatGPT' },
      prompt: 'Trace login request',
      mode: 'dry_run',
      contextMode: 'page',
      snapshot: store.getSnapshot(),
    });
    expect(dryRun.dryRunSteps).toHaveLength(2);
    expect(dryRun.dryRunSteps![0]!.nodeIds).toEqual(['n-api']);
    expect(dryRun.dryRunSteps![1]!.edgeIds).toEqual(['e-db']);

    // 5. Multi-page comparison (add_page + comparePages)
    store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'clone-opt-b',
      mode: 'direct',
      ops: [{ op: 'add_page', id: 'page-2', name: 'Option B', cloneFromPageId: 'page-1' }],
    });
    const cmp = await router.comparePages({
      target: { provider: 'llm', vendor: 'openai', label: 'ChatGPT' },
      snapshot: store.getSnapshot(),
      pageIdA: 'page-1',
      pageIdB: 'page-2',
    });
    expect(cmp.agent).toBe('ChatGPT');
    expect(cmp.text.length).toBeGreaterThan(0);
  });

  it('redacts API keys from error messages when upstream echoes secrets', async () => {
    const secret = 'sk-leaked-in-error-body-555555';
    const failMock = await startMockServer((_req, _body, res) => {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end(`Invalid Authorization: Bearer ${secret}`);
    });

    const router = new LlmRouter({
      env: {
        OPENAI_API_KEY: secret,
        OPENAI_BASE_URL: `${failMock.url}/v1`,
      },
    });
    const store = new CanvasStore();

    await expect(
      router.runChat({
        target: { provider: 'llm', vendor: 'openai' },
        prompt: 'hello',
        mode: 'ask',
        contextMode: 'page',
        snapshot: store.getSnapshot(),
      }),
    ).rejects.toThrow(/\[REDACTED\]/);

    try {
      await router.runChat({
        target: { provider: 'llm', vendor: 'openai' },
        prompt: 'hello',
        mode: 'ask',
        contextMode: 'page',
        snapshot: store.getSnapshot(),
      });
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }
  });

  it('passes structured review prompt to external targets and emits onResult incrementally', async () => {
    const router = new LlmRouter({});
    const store = new CanvasStore();
    const seenPrompts: string[] = [];
    const incrementalAgents: string[] = [];

    const results = await router.runParallelReview({
      requestId: 'rev-ext-1',
      targets: [
        { provider: 'cli', cliId: 'claude', label: 'Claude Code (本机)' },
        { provider: 'cli', cliId: 'agy', label: 'Antigravity (本机)' },
      ],
      snapshot: store.getSnapshot(),
      contextMode: 'page',
      onResult: (item) => incrementalAgents.push(`${item.agent}:${item.status}:${item.noteCount}`),
      runExternalTarget: async (target, prompt) => {
        seenPrompts.push(prompt);
        if (target.cliId === 'agy') {
          throw new Error('agy timed out');
        }
        return JSON.stringify({
          summary: 'Checked gateway SPOF',
          notes: [{ body: 'Add redundant gateway instance', severity: 'warning' }],
        });
      },
    });

    expect(seenPrompts).toHaveLength(2);
    for (const p of seenPrompts) {
      expect(p).toContain('"notes"');
    }
    expect(incrementalAgents).toEqual(['Claude Code (本机):done:1']);
    expect(results).toEqual([
      expect.objectContaining({
        agent: 'Claude Code (本机)',
        status: 'done',
        noteCount: 1,
        summary: 'Checked gateway SPOF',
      }),
      expect.objectContaining({
        agent: 'Antigravity (本机)',
        status: 'error',
        noteCount: 0,
        error: 'agy timed out',
      }),
    ]);
  });
});
