import crypto from 'node:crypto';
import type http from 'node:http';
import {
  CanvasHighlightParams,
  GraphPatchSchema,
  McpAddReviewNoteInputSchema,
  McpExportCanvasImageInputSchema,
  McpGetCanvasSnapshotInputSchema,
  McpGetReviewNotesInputSchema,
  McpGetSelectionContextInputSchema,
  McpHighlightCellsInputSchema,
  McpListPagesInputSchema,
  McpProposalDecisionInputSchema,
  McpProposePatchInputSchema,
  QBOTDRAW_MCP_TOOLS,
} from '@qbotdraw/protocol';
import { CanvasStore } from './canvas-store.js';
import {
  BRIDGE_VERSION,
  isLoopbackOrigin,
  sanitizeErrorMessage,
} from './config.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26' as const;
const MAX_MCP_TEXT_SUMMARY_CHARS = 380;
const MAX_MCP_IMAGE_BASE64_CHARS = 1_400_000;
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;

export interface McpToolCallResult {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  >;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpServerHooks {
  onHighlightCells?: (params: CanvasHighlightParams) => void;
  onExportImage?: (
    pageId: string | undefined,
    format: 'png' | 'svg',
  ) => Promise<{ mimeType: string; data: string } | undefined>;
  onClientActivity?: () => void;
  getSecrets?: () => Iterable<string>;
}

export interface McpServerOptions {
  store: CanvasStore;
  bearerToken?: string;
  hooks?: McpServerHooks;
}

const TOOL_JSON_SCHEMAS: Record<string, Record<string, unknown>> = {
  get_canvas_snapshot: {
    type: 'object',
    properties: {
      pageId: { type: 'string', description: 'Optional page id; defaults to active page.' },
      includeHiddenLayers: { type: 'boolean', default: false },
      includeXml: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },
  get_selection_context: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      hops: { type: 'integer', minimum: 0, maximum: 3, default: 1 },
      includeReviewNotes: { type: 'boolean', default: true },
    },
    additionalProperties: false,
  },
  list_pages: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  get_review_notes: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      agent: { type: 'string' },
    },
    additionalProperties: false,
  },
  export_canvas_image: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      format: { type: 'string', enum: ['png', 'svg'], default: 'png' },
    },
    additionalProperties: false,
  },
  propose_patch: {
    type: 'object',
    required: ['patch'],
    properties: {
      patch: {
        type: 'object',
        description:
          'Typed GraphPatch object (forced into non-destructive draft mode). Always set patch.summary (concise purpose shown on the proposal card) and patch.author.',
      },
      highlightCreated: { type: 'boolean', default: true },
    },
    additionalProperties: false,
  },
  apply_patch: {
    type: 'object',
    required: ['patch'],
    properties: {
      patch: {
        type: 'object',
        description: 'Typed GraphPatch object applied directly onto the canvas.',
      },
      highlightCreated: { type: 'boolean', default: true },
    },
    additionalProperties: false,
  },
  add_review_note: {
    type: 'object',
    required: ['agent', 'body'],
    properties: {
      pageId: { type: 'string' },
      targetId: { type: 'string' },
      agent: { type: 'string', minLength: 1 },
      severity: {
        type: 'string',
        enum: ['info', 'suggestion', 'warning', 'blocker'],
        default: 'suggestion',
      },
      title: { type: 'string' },
      body: { type: 'string', minLength: 1 },
      color: { type: 'string' },
    },
    additionalProperties: false,
  },
  accept_proposal: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      proposalId: { type: 'string' },
      ids: { type: 'array', items: { type: 'string' } },
      targetLayerId: { type: 'string' },
    },
    additionalProperties: false,
  },
  reject_proposal: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      proposalId: { type: 'string' },
      ids: { type: 'array', items: { type: 'string' } },
      targetLayerId: { type: 'string' },
    },
    additionalProperties: false,
  },
  highlight_cells: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      nodeIds: { type: 'array', items: { type: 'string' }, default: [] },
      edgeIds: { type: 'array', items: { type: 'string' }, default: [] },
      title: { type: 'string' },
      explanation: { type: 'string' },
      stepIndex: { type: 'integer', minimum: 0 },
      totalSteps: { type: 'integer', minimum: 1 },
      color: { type: 'string' },
    },
    additionalProperties: false,
  },
};

function truncateSummary(text: string, max = MAX_MCP_TEXT_SUMMARY_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 3)}...`;
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export class McpServerHandler {
  private readonly store: CanvasStore;
  private readonly bearerToken?: string;
  private readonly hooks: McpServerHooks;
  private readonly sessions = new Set<string>();
  private readonly sseStreams = new Set<http.ServerResponse>();

  constructor(options: McpServerOptions) {
    this.store = options.store;
    this.bearerToken = options.bearerToken;
    this.hooks = options.hooks ?? {};
  }

  close(): void {
    for (const stream of this.sseStreams) {
      try {
        stream.end();
      } catch {
        // ignore
      }
    }
    this.sseStreams.clear();
    this.sessions.clear();
  }

  getToolDefinitions() {
    return QBOTDRAW_MCP_TOOLS.map((spec) => ({
      name: spec.name,
      title: spec.title,
      description: spec.description,
      inputSchema: TOOL_JSON_SCHEMAS[spec.name] ?? { type: 'object', properties: {} },
      annotations: { ...spec.annotations },
    }));
  }

  async callTool(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
    const argsObj = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

    try {
      switch (name) {
        case 'get_canvas_snapshot': {
          const input = McpGetCanvasSnapshotInputSchema.parse(argsObj);
          const snapshot = this.store.getSnapshot();
          const page =
            snapshot.pages.find((p) => p.id === (input.pageId ?? snapshot.activePageId)) ??
            snapshot.pages[0]!;
          const markdown = this.store.getSummaryForLlm({
            pageId: page.id,
            includeHiddenLayers: input.includeHiddenLayers,
          });
          const structuredContent: Record<string, unknown> = {
            revision: this.store.getRevision(),
            activePageId: snapshot.activePageId,
            pageId: page.id,
            pageName: page.name,
            nodeCount: page.nodes.length,
            edgeCount: page.edges.length,
            layerCount: page.layers.length,
            snapshot,
            markdown,
          };
          if (input.includeXml) {
            structuredContent.xml = this.store.getXml();
          }
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Page "${page.name}" (${page.id}): ${page.nodes.length} nodes, ${page.edges.length} edges, ${page.layers.length} layers (rev ${this.store.getRevision()}).`,
                ),
              },
            ],
            structuredContent,
          };
        }

        case 'get_selection_context': {
          const input = McpGetSelectionContextInputSchema.parse(argsObj);
          const ctx = this.store.getSelectionContext(undefined, {
            pageId: input.pageId,
            hops: input.hops,
            includeReviewNotes: input.includeReviewNotes,
          });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Selection on "${ctx.pageName}": ${ctx.primaryNodes.length} primary nodes, ${ctx.neighborNodes.length} neighbor nodes, ${ctx.primaryEdges.length + ctx.connectingEdges.length} edges.`,
                ),
              },
            ],
            structuredContent: {
              revision: this.store.getRevision(),
              selectionContext: ctx,
            },
          };
        }

        case 'list_pages': {
          McpListPagesInputSchema.parse(argsObj);
          const pages = this.store.listPages();
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `${pages.length} page(s): ${pages.map((p) => `${p.name} (${p.id})`).join(', ')}.`,
                ),
              },
            ],
            structuredContent: {
              activePageId: this.store.getActivePageId(),
              pages,
            },
          };
        }

        case 'get_review_notes': {
          const input = McpGetReviewNotesInputSchema.parse(argsObj);
          const notes = this.store.getReviewNotes({
            pageId: input.pageId,
            agent: input.agent,
          });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Found ${notes.length} review note(s)${input.agent ? ` from ${input.agent}` : ''}.`,
                ),
              },
            ],
            structuredContent: {
              pageId: input.pageId ?? this.store.getActivePageId(),
              notes,
            },
          };
        }

        case 'export_canvas_image': {
          const input = McpExportCanvasImageInputSchema.parse(argsObj);
          const format = input.format ?? 'png';
          let exported = await this.hooks.onExportImage?.(input.pageId, format);
          if (!exported) {
            const svg = this.store.renderFallbackSvg(input.pageId);
            exported = {
              mimeType: 'image/svg+xml',
              data: Buffer.from(svg, 'utf8').toString('base64'),
            };
          }
          if (exported.data.length > MAX_MCP_IMAGE_BASE64_CHARS) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Exported image exceeds max size (${MAX_MCP_IMAGE_BASE64_CHARS} base64 chars).`,
                },
              ],
            };
          }
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Exported page "${input.pageId ?? this.store.getActivePageId()}" as ${exported.mimeType} (${exported.data.length} base64 chars).`,
                ),
              },
              {
                type: 'image',
                mimeType: exported.mimeType,
                data: exported.data,
              },
            ],
            structuredContent: {
              pageId: input.pageId ?? this.store.getActivePageId(),
              mimeType: exported.mimeType,
              base64Length: exported.data.length,
            },
          };
        }

        case 'propose_patch': {
          const input = McpProposePatchInputSchema.parse(argsObj);
          const outcome = this.store.applyPatch(input.patch, {
            enforceDraft: true,
            highlightCreated: input.highlightCreated ?? true,
          });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Draft patch applied (rev ${outcome.revision}): ${outcome.result.appliedOps} op(s), ${outcome.result.createdIds.length} created.`,
                ),
              },
            ],
            structuredContent: {
              revision: outcome.revision,
              mode: 'draft',
              appliedOps: outcome.result.appliedOps,
              createdIds: outcome.result.createdIds,
              deletedIds: outcome.result.deletedIds,
              affectedPageIds: outcome.result.affectedPageIds,
              warnings: outcome.result.warnings,
            },
          };
        }

        case 'apply_patch': {
          const input = McpProposePatchInputSchema.parse(argsObj);
          const outcome = this.store.applyPatch(input.patch, {
            enforceDraft: false,
            highlightCreated: input.highlightCreated ?? true,
          });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Patch applied (rev ${outcome.revision}): ${outcome.result.appliedOps} op(s), ${outcome.result.createdIds.length} created, ${outcome.result.deletedIds.length} deleted.`,
                ),
              },
            ],
            structuredContent: {
              revision: outcome.revision,
              mode: outcome.patch.mode,
              appliedOps: outcome.result.appliedOps,
              createdIds: outcome.result.createdIds,
              deletedIds: outcome.result.deletedIds,
              affectedPageIds: outcome.result.affectedPageIds,
              warnings: outcome.result.warnings,
            },
          };
        }

        case 'add_review_note': {
          const input = McpAddReviewNoteInputSchema.parse(argsObj);
          const patch = GraphPatchSchema.parse({
            schemaVersion: '1.0',
            patchId: `mcp-review-${crypto.randomUUID().slice(0, 8)}`,
            author: input.agent,
            summary: input.title ?? `Review note from ${input.agent}`,
            mode: 'draft',
            ops: [
              {
                op: 'add_review_note',
                pageId: input.pageId,
                targetId: input.targetId,
                agent: input.agent,
                severity: input.severity ?? 'suggestion',
                title: input.title,
                body: input.body,
                color: input.color,
              },
            ],
          });
          const outcome = this.store.applyPatch(patch, { highlightCreated: true });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Added review note from ${input.agent} (rev ${outcome.revision}, ids: ${outcome.result.createdIds.join(', ')}).`,
                ),
              },
            ],
            structuredContent: {
              revision: outcome.revision,
              agent: input.agent,
              createdIds: outcome.result.createdIds,
              warnings: outcome.result.warnings,
            },
          };
        }

        case 'accept_proposal': {
          const input = McpProposalDecisionInputSchema.parse(argsObj);
          const patch = GraphPatchSchema.parse({
            schemaVersion: '1.0',
            patchId: `mcp-accept-${crypto.randomUUID().slice(0, 8)}`,
            summary: 'Accept draft proposal',
            mode: 'direct',
            ops: [
              {
                op: 'accept_proposal',
                pageId: input.pageId,
                proposalId: input.proposalId,
                ids: input.ids,
                targetLayerId: input.targetLayerId,
              },
            ],
          });
          const outcome = this.store.applyPatch(patch, { highlightCreated: false });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Accepted proposal (rev ${outcome.revision}, applied=${outcome.result.appliedOps}).`,
                ),
              },
            ],
            structuredContent: {
              revision: outcome.revision,
              appliedOps: outcome.result.appliedOps,
              warnings: outcome.result.warnings,
            },
          };
        }

        case 'reject_proposal': {
          const input = McpProposalDecisionInputSchema.parse(argsObj);
          const patch = GraphPatchSchema.parse({
            schemaVersion: '1.0',
            patchId: `mcp-reject-${crypto.randomUUID().slice(0, 8)}`,
            summary: 'Reject draft proposal',
            mode: 'direct',
            ops: [
              {
                op: 'reject_proposal',
                pageId: input.pageId,
                proposalId: input.proposalId,
                ids: input.ids,
              },
            ],
          });
          const outcome = this.store.applyPatch(patch, { highlightCreated: false });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Rejected proposal (rev ${outcome.revision}, deleted=${outcome.result.deletedIds.length}).`,
                ),
              },
            ],
            structuredContent: {
              revision: outcome.revision,
              appliedOps: outcome.result.appliedOps,
              deletedIds: outcome.result.deletedIds,
              warnings: outcome.result.warnings,
            },
          };
        }

        case 'highlight_cells': {
          const input = McpHighlightCellsInputSchema.parse(argsObj);
          const params: CanvasHighlightParams = {
            pageId: input.pageId ?? this.store.getActivePageId(),
            nodeIds: input.nodeIds ?? [],
            edgeIds: input.edgeIds ?? [],
            title: input.title,
            explanation: input.explanation,
            stepIndex: input.stepIndex,
            totalSteps: input.totalSteps,
            color: input.color ?? '#f59e0b',
            clearPrevious: true,
          };
          this.hooks.onHighlightCells?.(params);
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Highlighted ${params.nodeIds.length} node(s) and ${params.edgeIds.length} edge(s).`,
                ),
              },
            ],
            structuredContent: {
              pageId: params.pageId,
              nodeIds: params.nodeIds,
              edgeIds: params.edgeIds,
            },
          };
        }

        default:
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown MCP tool "${name}".` }],
          };
      }
    } catch (err) {
      const secrets = this.hooks.getSecrets?.() ?? [];
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: truncateSummary(sanitizeErrorMessage(err, secrets)),
          },
        ],
      };
    }
  }

  async handleJsonRpcMessage(
    message: unknown,
  ): Promise<{ response?: Record<string, unknown>; newSessionId?: string; isNotification?: boolean }> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        response: {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC request' },
        },
      };
    }

    const req = message as Partial<JsonRpcRequest>;
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return {
        response: {
          jsonrpc: '2.0',
          id: req.id ?? null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 envelope' },
        },
      };
    }

    const hasId = req.id !== undefined && req.id !== null;
    this.hooks.onClientActivity?.();

    switch (req.method) {
      case 'initialize': {
        const sessionId = crypto.randomUUID();
        this.sessions.add(sessionId);
        return {
          newSessionId: sessionId,
          response: {
            jsonrpc: '2.0',
            id: req.id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: {
                name: 'qbotdraw-bridge',
                version: BRIDGE_VERSION,
              },
            },
          },
        };
      }

      case 'notifications/initialized':
      case 'notifications/cancelled': {
        if (!hasId) return { isNotification: true };
        return {
          response: { jsonrpc: '2.0', id: req.id, result: {} },
        };
      }

      case 'ping': {
        return {
          response: { jsonrpc: '2.0', id: req.id ?? null, result: {} },
        };
      }

      case 'tools/list': {
        return {
          response: {
            jsonrpc: '2.0',
            id: req.id ?? null,
            result: {
              tools: this.getToolDefinitions(),
            },
          },
        };
      }

      case 'tools/call': {
        const params = req.params as { name?: string; arguments?: unknown } | undefined;
        if (!params || typeof params.name !== 'string') {
          return {
            response: {
              jsonrpc: '2.0',
              id: req.id ?? null,
              error: { code: -32602, message: 'Missing required parameter "name"' },
            },
          };
        }
        const toolResult = await this.callTool(params.name, params.arguments);
        return {
          response: {
            jsonrpc: '2.0',
            id: req.id ?? null,
            result: toolResult,
          },
        };
      }

      default: {
        if (!hasId) return { isNotification: true };
        return {
          response: {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          },
        };
      }
    }
  }

  private checkHttpAuthAndOrigin(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): boolean {
    const origin = req.headers.origin;
    if (!isLoopbackOrigin(origin)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return false;
    }

    if (this.bearerToken) {
      const auth = req.headers.authorization;
      const prefix = 'Bearer ';
      if (
        !auth ||
        !auth.startsWith(prefix) ||
        !constantTimeTokenMatch(auth.slice(prefix.length).trim(), this.bearerToken)
      ) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return false;
      }
    }

    return true;
  }

  async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!this.checkHttpAuthAndOrigin(req, res)) return;

    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'DELETE') {
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string') {
        this.sessions.delete(sessionId);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET') {
      const accept = req.headers.accept ?? '';
      if (accept.includes('text/event-stream')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(': qbotdraw mcp stream ready\n\n');
        this.sseStreams.add(res);
        req.on('close', () => {
          this.sseStreams.delete(res);
        });
        return;
      }
      res.writeHead(405, {
        'content-type': 'application/json',
        allow: 'POST, GET, DELETE',
      });
      res.end(JSON.stringify({ error: 'Use POST for MCP JSON-RPC or GET with Accept: text/event-stream' }));
      return;
    }

    if (method !== 'POST') {
      res.writeHead(405, {
        'content-type': 'application/json',
        allow: 'POST, GET, DELETE',
      });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, MAX_HTTP_BODY_BYTES);
    } catch {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Request body too large' }));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }),
      );
      return;
    }

    if (Array.isArray(parsed)) {
      const responses: Record<string, unknown>[] = [];
      let newSessionId: string | undefined;
      for (const item of parsed) {
        const out = await this.handleJsonRpcMessage(item);
        if (out.newSessionId) newSessionId = out.newSessionId;
        if (out.response) responses.push(out.response);
      }
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (newSessionId) headers['mcp-session-id'] = newSessionId;
      res.writeHead(200, headers);
      res.end(JSON.stringify(responses));
      return;
    }

    const out = await this.handleJsonRpcMessage(parsed);
    if (out.isNotification && !out.response) {
      res.writeHead(202);
      res.end();
      return;
    }

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (out.newSessionId) headers['mcp-session-id'] = out.newSessionId;
    res.writeHead(200, headers);
    res.end(JSON.stringify(out.response ?? {}));
  }
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
