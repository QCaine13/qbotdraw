import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  AgentTarget,
  BridgeStatusEvent,
  CanvasApplyPatchParamsSchema,
  CanvasExportFormat,
  CanvasExportParams,
  CanvasExportResultSchema,
  CanvasHighlightParams,
  CanvasSelectionChangedParamsSchema,
  CanvasSetLayerVisibilityParamsSchema,
  CanvasSyncParamsSchema,
  ChatActionMode,
  ChatCompleteEvent,
  ChatDeltaEvent,
  ChatErrorEvent,
  ChatHistoryItem,
  ChatSendParamsSchema,
  ContextMode,
  DesignContextEntryKindSchema,
  DesignContextEntrySchema,
  DesignContextScopeSchema,
  DesignContextUpdatedEvent,
  DetectedAction,
  DryRunStartParamsSchema,
  GraphPatch,
  GraphPatchSchema,
  HelloParamsSchema,
  HumanAnnotationState,
  MCP_AGENT_FORBIDDEN_PATCH_OPS,
  listHumanAnnotationInfos,
  makeRpcError,
  makeRpcNotification,
  makeRpcRequest,
  makeRpcResult,
  PagesCompareParamsSchema,
  ProposalDecisionParamsSchema,
  PROTOCOL_VERSION,
  ProviderInfo,
  QbotApprovalDecisionParamsSchema,
  QbotApprovalRequestEvent,
  ReviewProgressEvent,
  ReviewRunMultiParamsSchema,
  RPC_METHODS,
  RpcId,
  RpcRequestEnvelope,
  RpcResponseEnvelope,
  WelcomeResult,
  WsMessageSchema,
} from '@qbotdraw/protocol';
import type { QbotdrawSettings, SettingsUpdatedEvent } from '@qbotdraw/protocol';
import { AcpAdapter, AcpAdapterConfig } from './adapters/acp.js';
import {
  buildSettingsPromptAddendum,
  LlmRouter,
  LlmRouterOptions,
  parseDryRunSteps,
  parsePatchOrFallback,
  parseReviewOrFallback,
} from './adapters/llm-router.js';
import { LocalCliAdapter, LocalCliAdapterOptions } from './adapters/local-cli.js';
import { QbotAdapter, QbotAdapterConfig } from './adapters/qbot.js';
import {
  buildUnifiedTurnPrompt,
  parseUnifiedActionResponse,
} from './adapters/unified-action.js';
import {
  ApplyPatchOutcome,
  CanvasStore,
  CanvasStoreOptions,
  RevisionConflictError,
  suggestSaveAsPath,
} from './canvas-store.js';
import {
  ContextStore,
  ContextStoreOptions,
  resolveDefaultContextStorePath,
} from './context-store.js';
import { SettingsStore, SettingsStoreOptions } from './settings-store.js';
import {
  BuiltInTemplateError,
  InvalidTemplateError,
  TemplateStore,
  TemplateStoreOptions,
} from './templates.js';
import {
  resolveDefaultThreadStorePath,
  ThreadStore,
  ThreadStoreOptions,
} from './thread-store.js';
import {
  BRIDGE_VERSION,
  BridgeConfig,
  BridgeConfigOverrides,
  isLoopbackOrigin,
  loadBridgeConfig,
  sanitizeErrorMessage,
} from './config.js';
import { McpExportImageOutcome, McpServerHandler } from './mcp.js';

export interface BridgeServerOptions {
  config?: BridgeConfigOverrides;
  env?: Record<string, string | undefined>;
  store?: CanvasStore;
  storeOptions?: CanvasStoreOptions;
  threadStore?: ThreadStore;
  threadStoreOptions?: ThreadStoreOptions;
  contextStore?: ContextStore;
  contextStoreOptions?: ContextStoreOptions;
  llmRouter?: LlmRouter;
  llmOptions?: LlmRouterOptions;
  localCliAdapter?: LocalCliAdapter;
  localCliOptions?: LocalCliAdapterOptions;
  qbotAdapter?: QbotAdapter;
  qbotOptions?: QbotAdapterConfig;
  acpAdapter?: AcpAdapter;
  acpOptions?: AcpAdapterConfig;
  settingsStore?: SettingsStore;
  settingsStoreOptions?: SettingsStoreOptions;
  templateStore?: TemplateStore;
  templateStoreOptions?: TemplateStoreOptions;
}

class HttpRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface ClientSession {
  id: string;
  ws: WebSocket;
  authenticated: boolean;
  clientId?: string;
  frontendMode?: string;
  /** Last time this client sent the Bridge a request or notification (ms epoch). */
  lastActiveAt: number;
  /** Monotonic tie-breaker for clients active within the same millisecond. */
  activitySeq: number;
}

/** A Bridge -> client JSON-RPC request waiting for that client's response. */
interface PendingClientRequest {
  session: ClientSession;
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Card state an agent turn leaves a human annotation in. */
type AnnotationTurnState = Extract<HumanAnnotationState, 'feedback' | 'resolved' | 'proposed'>;

interface AnnotationTurnOutcome {
  state: AnnotationTurnState;
  reply: string;
  agent?: string;
  /** Draft proposal answering the card (only with `proposed`). */
  proposalId?: string;
  /** Page hint: the page the turn worked on. */
  pageId?: string;
}

/** `[...annotationIds, annotationId]`, de-duplicated, empty ids dropped. */
function collectAnnotationIds(params: { annotationId?: unknown; annotationIds?: unknown }): string[] {
  const ids: string[] = [];
  if (Array.isArray(params.annotationIds)) {
    for (const id of params.annotationIds) if (typeof id === 'string' && id) ids.push(id);
  }
  if (typeof params.annotationId === 'string' && params.annotationId) ids.push(params.annotationId);
  return Array.from(new Set(ids));
}

/** Frontend modes that embed a real Draw.io editor and can answer `canvas.export`. */
const EXPORT_CAPABLE_FRONTENDS: ReadonlySet<string> = new Set([
  'embed-workbench',
  'self-hosted-plugin',
]);

const MAX_EXPORT_FAILURE_REASON_CHARS = 140;

function clipReason(reason: string): string {
  const flat = reason.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_EXPORT_FAILURE_REASON_CHARS
    ? `${flat.slice(0, MAX_EXPORT_FAILURE_REASON_CHARS - 1)}…`
    : flat;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function renderWorkbenchPlaceholderHtml(host: string, port: number): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>qbotdraw Bridge</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 40px; }
    .card { max-width: 680px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; }
    h1 { margin-top: 0; font-size: 22px; color: #f8fafc; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; color: #38bdf8; }
    ul { line-height: 1.8; }
  </style>
</head>
<body>
  <div class="card">
    <h1>qbotdraw Bridge is running</h1>
    <p>The workbench UI bundle (<code>packages/plugin/dist/workbench/index.html</code>) has not been built yet.</p>
    <ul>
      <li>WebSocket Hub: <code>ws://${host}:${port}/ws</code></li>
      <li>MCP Streamable HTTP: <code>http://${host}:${port}/mcp</code></li>
      <li>Health Check: <code>http://${host}:${port}/healthz</code></li>
      <li>Agents API: <code>http://${host}:${port}/api/agents</code></li>
    </ul>
    <p>Run <code>pnpm --filter @qbotdraw/plugin build</code> and reload this page to open the Draw.io Embed Workbench.</p>
  </div>
</body>
</html>`;
}

export class BridgeServer {
  readonly config: BridgeConfig;
  readonly store: CanvasStore;
  readonly threadStore: ThreadStore;
  readonly contextStore: ContextStore;
  readonly llmRouter: LlmRouter;
  readonly localCliAdapter: LocalCliAdapter;
  readonly qbotAdapter: QbotAdapter;
  readonly acpAdapter: AcpAdapter;
  readonly mcpHandler: McpServerHandler;
  readonly settingsStore: SettingsStore;
  readonly templateStore: TemplateStore;

  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<ClientSession>();
  private readonly pendingClientRequests = new Map<string, PendingClientRequest>();
  private activityCounter = 0;
  /**
   * Human annotation ids with a CHAT_SEND in flight in this process (ref-counted).
   * Any other card persisted as `sending` is stale and reset to `draft`.
   */
  private readonly activeAnnotationRequests = new Map<string, number>();
  private mcpConnected = false;
  private listeningPort?: number;
  private stopped = false;

  constructor(options: BridgeServerOptions = {}) {
    const env = options.env ?? process.env;
    this.config = loadBridgeConfig(env, options.config);
    this.store =
      options.store ??
      new CanvasStore({
        filePath: this.config.filePath,
        ...options.storeOptions,
      });
    const useDiskThreads =
      options.threadStoreOptions !== undefined ||
      Boolean(this.config.filePath) ||
      Boolean(env.QBOTDRAW_DATA_DIR) ||
      this.config.port !== 0;
    this.threadStore =
      options.threadStore ??
      new ThreadStore(
        options.threadStoreOptions ??
          (useDiskThreads
            ? {
                filePath: resolveDefaultThreadStorePath(this.config.filePath, env),
                persist: true,
              }
            : { persist: false }),
      );
    this.contextStore =
      options.contextStore ??
      new ContextStore(
        options.contextStoreOptions ??
          (useDiskThreads
            ? {
                filePath: resolveDefaultContextStorePath(this.config.filePath, env),
                persist: true,
              }
            : { persist: false }),
      );
    this.llmRouter = options.llmRouter ?? new LlmRouter({ env, ...options.llmOptions });
    this.localCliAdapter =
      options.localCliAdapter ?? new LocalCliAdapter({ env, ...options.localCliOptions });
    this.qbotAdapter = options.qbotAdapter ?? new QbotAdapter(options.qbotOptions, env);
    this.acpAdapter = options.acpAdapter ?? new AcpAdapter(options.acpOptions, env);
    this.settingsStore =
      options.settingsStore ??
      new SettingsStore({
        configFilePath: this.config.filePath,
        ...options.settingsStoreOptions,
      });
    this.templateStore =
      options.templateStore ??
      new TemplateStore({
        env,
        ...options.templateStoreOptions,
      });

    this.mcpHandler = new McpServerHandler({
      store: this.store,
      contextStore: this.contextStore,
      threadStore: this.threadStore,
      bearerToken: this.config.mcpBearerToken,
      hooks: {
        onHighlightCells: (params) => {
          this.broadcastNotification(RPC_METHODS.CANVAS_HIGHLIGHT, params);
        },
        onExportImage: (pageId, format) => this.exportPageViaFrontend(pageId, format),
        onClientActivity: () => {
          if (!this.mcpConnected) {
            this.mcpConnected = true;
            this.broadcastStatus();
          }
        },
        getSecrets: () => this.getAllSecrets(),
      },
    });

    this.store.on('patch', (outcome) => {
      this.broadcastNotification(RPC_METHODS.CANVAS_APPLY_PATCH, {
        patch: outcome.patch,
        resultingXml: outcome.result.xml,
        revision: outcome.revision,
        highlightCreated: outcome.highlightCreated,
      });
    });

    this.store.on('restore', (outcome) => {
      this.broadcastNotification(RPC_METHODS.CANVAS_SYNC, {
        xml: outcome.xml,
        activePageId: this.store.getActivePageId(),
        selectedIds: this.store.getSelectedIds(),
        revision: outcome.revision,
      });
    });

    this.store.on('file_reload', (evt) => {
      this.broadcastNotification(RPC_METHODS.CANVAS_SYNC, {
        xml: evt.xml,
        activePageId: this.store.getActivePageId(),
        selectedIds: this.store.getSelectedIds(),
        revision: evt.revision,
      });
      // After the sync so clients receive the reset as a patch on top of the reloaded file.
      this.recoverStaleSendingAnnotations();
    });

    this.store.on('layer_visibility', (evt) => {
      this.broadcastNotification(RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY, {
        layerId: evt.layerId,
        visible: evt.visible,
        pageId: evt.pageId,
      });
    });

    this.server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(err instanceof HttpRequestError ? err.status : 500, {
            'content-type': 'application/json',
          });
          res.end(
            JSON.stringify({
              error: sanitizeErrorMessage(err, this.getAllSecrets()),
            }),
          );
        }
      });
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://${this.config.host}`);
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      if (!isLoopbackOrigin(req.headers.origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.onWsConnection(ws, req, url);
      });
    });

    // A card persisted as `sending` (e.g. the Bridge stopped mid-request) has no
    // request in flight any more: give it back to the human as a draft.
    this.recoverStaleSendingAnnotations();
  }

  /**
   * Resets every human annotation in state `sending` that this process is not
   * currently answering to `draft` (one direct patch per page). Returns the reset
   * ids; creates no patch (and keeps the revision) when there is nothing to reset.
   * Not run on ordinary client syncs: a client syncs a card as `sending` right
   * before its CHAT_SEND arrives.
   */
  recoverStaleSendingAnnotations(): string[] {
    const snapshot = this.store.getSnapshot();
    const reset: string[] = [];
    for (const page of snapshot.pages) {
      const stale = listHumanAnnotationInfos(snapshot, {
        pageId: page.id,
        states: ['sending'],
        includeEmpty: true,
      }).filter((info) => !this.activeAnnotationRequests.has(info.id));
      if (stale.length === 0) continue;
      try {
        const outcome = this.store.applyPatch(
          {
            schemaVersion: '1.0',
            patchId: `ann-recover-${crypto.randomUUID().slice(0, 8)}`,
            author: 'qbotdraw-bridge',
            summary: 'Reset stale sending human annotations',
            mode: 'direct',
            ops: stale.map((info) => ({
              op: 'set_human_annotation_state' as const,
              pageId: page.id,
              id: info.id,
              state: 'draft' as const,
            })),
          },
          { highlightCreated: false },
        );
        if (outcome.result.appliedOps > 0) reset.push(...stale.map((info) => info.id));
      } catch {
        // Recovery is best-effort; never block startup or a file reload.
      }
    }
    return reset;
  }

  private trackAnnotationRequest(ids: string[], delta: 1 | -1): void {
    for (const id of ids) {
      const next = (this.activeAnnotationRequests.get(id) ?? 0) + delta;
      if (next > 0) this.activeAnnotationRequests.set(id, next);
      else this.activeAnnotationRequests.delete(id);
    }
  }

  getAllSecrets(): string[] {
    const secrets = [
      ...this.llmRouter.getSecrets(),
      ...this.qbotAdapter.getSecrets(),
    ];
    if (this.config.bridgeToken) secrets.push(this.config.bridgeToken);
    if (this.config.mcpBearerToken) secrets.push(this.config.mcpBearerToken);
    return secrets;
  }

  getProviders(): ProviderInfo[] {
    const cliProviders = this.localCliAdapter.listProviders();
    const otherProviders = [
      this.qbotAdapter.getProviderInfo(),
      this.acpAdapter.getProviderInfo(),
      ...this.llmRouter.listProviders(),
    ];
    return [
      ...cliProviders.filter((p) => p.available),
      ...otherProviders.filter((p) => p.available),
      ...cliProviders.filter((p) => !p.available),
      ...otherProviders.filter((p) => !p.available),
    ];
  }

  getAddress(): { host: string; port: number; url: string; wsUrl: string; mcpUrl: string } {
    const port = this.listeningPort ?? this.config.port;
    const host = this.config.host;
    return {
      host,
      port,
      url: `http://${host}:${port}`,
      wsUrl: `ws://${host}:${port}/ws`,
      mcpUrl: `http://${host}:${port}/mcp`,
    };
  }

  private probeLocalCliModelsInBackground(): void {
    const adapter = this.localCliAdapter as Partial<LocalCliAdapter>;
    if (
      this.stopped ||
      typeof adapter.probeAvailableModels !== 'function' ||
      adapter.isDynamicModelProbeDisabled?.()
    ) {
      return;
    }
    void adapter
      .probeAvailableModels()
      .then((changed) => {
        if (changed && !this.stopped) {
          this.broadcastStatus();
        }
      })
      .catch(() => {
        // Best-effort background probe
      });
  }

  async start(): Promise<{ host: string; port: number; url: string; wsUrl: string; mcpUrl: string }> {
    this.stopped = false;
    this.store.startWatching();
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.config.port, this.config.host, () => {
        this.server.off('error', reject);
        const addr = this.server.address();
        if (addr && typeof addr === 'object') {
          this.listeningPort = addr.port;
        }
        resolve();
      });
    });
    this.settingsStore.on('updated', this.broadcastSettings);
    this.contextStore.on('updated', this.broadcastDesignContext);
    this.probeLocalCliModelsInBackground();
    return this.getAddress();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.settingsStore.off('updated', this.broadcastSettings);
    this.contextStore.off('updated', this.broadcastDesignContext);
    this.store.stopWatching();
    this.mcpHandler.close();
    this.rejectPendingClientRequests(() => true, 'the Bridge is shutting down');
    for (const client of this.clients) {
      try {
        client.ws.close(1001, 'Bridge shutting down');
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.server.close(() => resolve());
      });
    });
  }

  private readonly broadcastSettings = (settings: QbotdrawSettings): void => {
    this.broadcastNotification(RPC_METHODS.SETTINGS_UPDATED, { settings } satisfies SettingsUpdatedEvent);
  };

  private readonly broadcastDesignContext = (context: ReturnType<ContextStore['getContext']>): void => {
    this.broadcastNotification(RPC_METHODS.DESIGN_CONTEXT_UPDATED, {
      context,
    } satisfies DesignContextUpdatedEvent);
  };

  private formatDesignContextForPage(pageId?: string): string {
    const snapshot = this.store.getSnapshot();
    const targetPageId = pageId ?? snapshot.activePageId;
    const pageName = snapshot.pages.find((p) => p.id === targetPageId)?.name;
    return this.contextStore.formatForLlm({ pageId: targetPageId, pageName });
  }

  private formatRecentThreadSummary(maxMessages = 6): string {
    const latest = this.threadStore.getLatestThread();
    if (!latest || latest.messages.length === 0) return '';
    const recent = latest.messages.slice(-maxMessages);
    const lines = recent.map((item) => {
      const speaker = item.role === 'user' ? 'User' : item.agent ?? 'Assistant';
      return `- ${speaker}: ${item.text.replace(/\s+/g, ' ').trim().slice(0, 400)}`;
    });
    return `## Recent In-App Discussion\n${lines.join('\n')}`;
  }

  private readJsonBody(
    req: http.IncomingMessage,
    maxBytes = 64 * 1024,
    required = false,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const invalid = (error: HttpRequestError) => required ? reject(error) : resolve({});
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (total > maxBytes) {
          return invalid(new HttpRequestError(413, 'Request body is too large'));
        }
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && (!required || !Array.isArray(parsed))) {
            return resolve(parsed as Record<string, unknown>);
          }
        } catch {
          // Invalid JSON is handled below.
        }
        invalid(new HttpRequestError(400, 'Expected a JSON object'));
      });
      req.on('error', () => invalid(new HttpRequestError(400, 'Could not read the request body')));
    });
  }

  private isHttpAuthorized(req: http.IncomingMessage, url: URL, res: http.ServerResponse): boolean {
    if (req.headers.origin && !isLoopbackOrigin(req.headers.origin)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return false;
    }
    if (!this.config.bridgeToken) return true;
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : undefined;
    const queryToken = url.searchParams.get('token') ?? undefined;
    const supplied = bearer ?? queryToken;
    if (!supplied || !constantTimeEqual(supplied, this.config.bridgeToken)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return false;
    }
    return true;
  }

  private applyLoopbackCors(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && isLoopbackOrigin(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader(
        'access-control-allow-headers',
        'Content-Type, Authorization, Mcp-Session-Id',
      );
    }
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${this.config.host}`);
    const method = (req.method ?? 'GET').toUpperCase();

    this.applyLoopbackCors(req, res);

    // Read-only public HITL shape library. `embed.diagrams.net` fetches custom
    // library URLs cross-origin WITHOUT a Bearer token, so this route is served to
    // any origin. It only contains generic HITL shape definitions and custom preset
    // styles — never canvas data, file paths, tokens, or any other secret.
    if (url.pathname === '/api/libraries/hitl.xml') {
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
      res.setHeader('access-control-allow-headers', 'Content-Type, Authorization');
      res.setHeader('access-control-max-age', '3600');
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'GET') {
        const xml = this.settingsStore.buildHitlLibraryXml();
        res.writeHead(200, {
          'content-type': 'application/xml; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(xml);
        return;
      }
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    if (method === 'OPTIONS') {
      if (req.headers.origin && !isLoopbackOrigin(req.headers.origin)) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/healthz' && method === 'GET') {
      const providers = this.getProviders();
      const agentsSummary = Object.fromEntries(
        providers.map((p) => [p.vendor ?? p.id, p.available]),
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: BRIDGE_VERSION,
          clients: this.clients.size,
          connectedClients: this.clients.size,
          hasCanvas: this.store.hasCanvas(),
          revision: this.store.getRevision(),
          agents: agentsSummary,
        }),
      );
      return;
    }

    if (url.pathname === '/api/config' && method === 'GET') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      const nativeDrawioAvailable = Boolean(this.config.drawioWebDir);
      const settings = this.settingsStore.getSettings();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          nativeDrawioAvailable,
          drawioEmbedUrl: nativeDrawioAvailable
            ? '/drawio/index.html?embed=1&proto=json&spin=1&ui=min&libraries=1&configure=1&lang=zh&stealth=1&splash=0&plugins=1'
            : 'https://embed.diagrams.net/?embed=1&proto=json&spin=1&ui=min&libraries=1&configure=1&lang=zh',
          activeTheme: settings.diagramTheme,
          hitlLibraryUrl: '/api/libraries/hitl.xml',
          customLibraries: settings.customLibraries,
        }),
      );
      return;
    }

    if (url.pathname === '/api/settings' && method === 'GET') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ settings: this.settingsStore.getSettings() }));
      return;
    }

    if (url.pathname === '/api/settings' && method === 'PUT') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      const body = await this.readJsonBody(req, undefined, true);
      // Accept both `{ settings: {...} }` and a bare partial/full settings object.
      const payload = Object.hasOwn(body, 'settings') ? body.settings : body;
      let settings: QbotdrawSettings;
      try {
        settings = this.settingsStore.updateSettings(payload);
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `Invalid settings: ${sanitizeErrorMessage(err, this.getAllSecrets())}`,
          }),
        );
        return;
      }
      // `settingsStore` emits `updated`, which broadcasts SETTINGS_UPDATED to
      // every authenticated WebSocket client.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ settings }));
      return;
    }

    if (url.pathname === '/api/context' && method === 'GET') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ context: this.contextStore.getContext() }));
      return;
    }

    if (url.pathname === '/api/context' && method === 'PUT') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      const body = await this.readJsonBody(req, undefined, true);
      try {
        if (
          Object.hasOwn(body, 'entry') ||
          Object.hasOwn(body, 'pageNote') ||
          Object.hasOwn(body, 'replaceEntries')
        ) {
          const parsed = z
            .object({
              source: z.string().min(1).optional(),
              updatedBy: z.string().min(1).optional(),
              documentBrief: z.string().max(12000).optional(),
              pageId: z.string().optional(),
              pageNote: z.string().max(8000).optional(),
              entry: z
                .object({
                  kind: DesignContextEntryKindSchema.optional(),
                  scope: DesignContextScopeSchema.optional(),
                  title: z.string().max(200).optional(),
                  content: z.string().min(1).max(8000),
                })
                .optional(),
              replaceEntries: z.boolean().optional(),
            })
            .parse(body);
          const targetPageId =
            parsed.pageId ??
            (parsed.pageNote !== undefined || parsed.entry?.scope === 'page'
              ? this.store.getActivePageId()
              : undefined);
          const { context } = this.contextStore.syncFromAgent({
            ...parsed,
            source: parsed.source ?? parsed.updatedBy ?? 'user',
            pageId: targetPageId,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ context }));
          return;
        }

        const parsed = z
          .object({
            documentBrief: z.string().max(12000).optional(),
            pageNotes: z.record(z.string(), z.string().max(8000)).optional(),
            entries: z.array(DesignContextEntrySchema).max(100).optional(),
            updatedBy: z.string().optional(),
          })
          .parse(body);
        const context = this.contextStore.updateContext(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ context }));
        return;
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `Invalid design context: ${sanitizeErrorMessage(err, this.getAllSecrets())}`,
          }),
        );
        return;
      }
    }

    if (url.pathname === '/api/context' && method === 'DELETE') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      const context = this.contextStore.clearContext();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, context }));
      return;
    }

    if (url.pathname.startsWith('/api/context/entries/') && method === 'DELETE') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      let entryId: string;
      try {
        entryId = decodeURIComponent(url.pathname.slice('/api/context/entries/'.length)).trim();
      } catch {
        throw new HttpRequestError(400, 'Invalid context entry id');
      }
      if (!entryId) throw new HttpRequestError(400, 'Missing context entry id');
      const deleted = this.contextStore.deleteEntry(entryId);
      if (!deleted) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Context entry not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, context: this.contextStore.getContext() }));
      return;
    }

    if (url.pathname === '/api/templates' && method === 'GET') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ templates: this.templateStore.listTemplates() }));
      return;
    }

    if (url.pathname === '/api/templates' && method === 'POST') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      const body = await this.readJsonBody(req, 1024 * 1024, true);
      // Accept both `{ template: {...} }` and a bare template object.
      const payload = Object.hasOwn(body, 'template') ? body.template : body;
      let template;
      try {
        template = this.templateStore.saveTemplate(payload);
      } catch (err) {
        if (!(err instanceof BuiltInTemplateError || err instanceof InvalidTemplateError)) {
          throw new HttpRequestError(500, 'Could not save the template');
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: sanitizeErrorMessage(err, this.getAllSecrets()),
          code: err.code,
        }));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ template }));
      return;
    }

    if (url.pathname.startsWith('/api/templates/') && method === 'DELETE') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      let templateId: string;
      try {
        templateId = decodeURIComponent(url.pathname.slice('/api/templates/'.length));
      } catch {
        throw new HttpRequestError(400, 'Invalid template id');
      }
      if (!templateId) throw new HttpRequestError(400, 'Missing template id');
      let deleted: boolean;
      try {
        deleted = this.templateStore.deleteTemplate(templateId);
      } catch (err) {
        if (!(err instanceof BuiltInTemplateError)) {
          throw new HttpRequestError(500, 'Could not delete the template');
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: sanitizeErrorMessage(err, this.getAllSecrets()),
          code: err.code,
        }));
        return;
      }
      if (!deleted) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Template not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, templates: this.templateStore.listTemplates() }));
      return;
    }

    if (url.pathname === '/api/agents' && method === 'GET') {
      this.localCliAdapter.refresh();
      this.probeLocalCliModelsInBackground();
      const providers = this.getProviders();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          agents: providers,
          providers,
        }),
      );
      return;
    }

    if (url.pathname === '/api/threads' && method === 'GET') {
      const threads = this.threadStore.listSummaries();
      const activeThread = this.threadStore.getLatestThread() ?? null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ threads, activeThread }));
      return;
    }

    if (url.pathname === '/api/threads' && method === 'POST') {
      const body = await this.readJsonBody(req);
      const title = typeof body.title === 'string' ? body.title : undefined;
      const thread = this.threadStore.createThread(title);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ thread, threads: this.threadStore.listSummaries() }));
      return;
    }

    if (url.pathname.startsWith('/api/threads/')) {
      const threadId = decodeURIComponent(url.pathname.slice('/api/threads/'.length)).trim();
      if (!threadId) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing thread id' }));
        return;
      }
      if (method === 'GET') {
        const thread = this.threadStore.getThread(threadId);
        if (!thread) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Thread not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ thread }));
        return;
      }
      if (method === 'DELETE') {
        const deleted = this.threadStore.deleteThread(threadId);
        const threads = this.threadStore.listSummaries();
        const activeThread = this.threadStore.getLatestThread() ?? null;
        res.writeHead(deleted ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: deleted, threads, activeThread }));
        return;
      }
    }

    if (url.pathname === '/api/file' && method === 'GET') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      const storeState = this.store.getState();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          filePath: this.store.getFilePath() ?? null,
          docTitle: storeState.docTitle ?? '未命名.drawio',
          suggestedSaveAsPath: suggestSaveAsPath(this.store.getFilePath(), storeState.docTitle),
        }),
      );
      return;
    }

    if (url.pathname === '/api/file/save-as' && method === 'POST') {
      if (!this.isHttpAuthorized(req, url, res)) return;
      const body = await this.readJsonBody(req, 8 * 1024 * 1024);
      const targetPath = typeof body.path === 'string' ? body.path : '';
      const switchTarget = body.switchTarget === undefined ? true : Boolean(body.switchTarget);
      const overwrite = Boolean(body.overwrite);
      const xml = typeof body.xml === 'string' ? body.xml : undefined;
      const result = this.store.saveAs(targetPath, { switchTarget, overwrite, xml });
      if (!result.ok) {
        res.writeHead(result.exists ? 409 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      const nextState = this.store.getState();
      if (result.switched) {
        this.broadcastNotification(RPC_METHODS.CANVAS_SYNC, {
          ...(nextState.docId ? { docId: nextState.docId } : {}),
          ...(nextState.docTitle ? { docTitle: nextState.docTitle } : {}),
          ...(nextState.filePath ? { filePath: nextState.filePath } : {}),
          xml: nextState.xml,
          activePageId: nextState.activePageId,
          selectedIds: nextState.selectedIds,
          revision: nextState.revision,
        });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...result,
          suggestedSaveAsPath: suggestSaveAsPath(this.store.getFilePath(), nextState.docTitle),
        }),
      );
      return;
    }

    if (url.pathname === '/mcp') {
      await this.mcpHandler.handleHttpRequest(req, res);
      return;
    }

    if (
      method === 'GET' &&
      (url.pathname === '/plugin/qbotdraw-plugin.js' ||
        url.pathname === '/plugin/qbotdraw-plugin.js.map')
    ) {
      const fileName = path.basename(url.pathname);
      const pluginFile = path.resolve(this.config.pluginDistDir, fileName);
      if (fs.existsSync(pluginFile) && fs.statSync(pluginFile).isFile()) {
        const ext = path.extname(pluginFile);
        res.writeHead(200, {
          'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'cache-control': 'no-cache',
        });
        fs.createReadStream(pluginFile).pipe(res);
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `${fileName} not built yet` }));
      }
      return;
    }

    if (method === 'GET' && this.config.drawioWebDir && url.pathname.startsWith('/drawio/')) {
      const rel = url.pathname.slice('/drawio/'.length) || 'index.html';
      const drawioCsp =
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self' ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*; img-src 'self' data: blob: https:;";
      if (rel === 'js/PreConfig.js' || rel === 'js/PostConfig.js') {
        const targetFile = path.resolve(this.config.drawioWebDir, rel);
        const orig =
          fs.existsSync(targetFile) && fs.statSync(targetFile).isFile()
            ? fs.readFileSync(targetFile, 'utf8')
            : '';
        const injected =
          rel === 'js/PreConfig.js'
            ? `${orig}\nwindow.ALLOW_CUSTOM_PLUGINS = true;\nwindow.PLUGINS_BASE_PATH = '';\nwindow.DRAWIO_CONFIG = Object.assign(window.DRAWIO_CONFIG || {}, { compressXml: false });\ntry {\n  var __qcRaw = localStorage.getItem('.drawio-config');\n  var __qc = __qcRaw ? JSON.parse(__qcRaw) : {};\n  var __qp = Array.isArray(__qc.plugins) ? __qc.plugins : [];\n  if (__qp.indexOf('/plugin/qbotdraw-plugin.js') === -1) {\n    __qp.push('/plugin/qbotdraw-plugin.js');\n    __qc.plugins = __qp;\n    localStorage.setItem('.drawio-config', JSON.stringify(__qc));\n  }\n} catch (e) {}\n`
            : `${orig}\n(function(){if(window.__qbotdrawPluginInjected)return;if(window.App&&App.pluginsLoaded&&App.pluginsLoaded['/plugin/qbotdraw-plugin.js'])return;window.__qbotdrawPluginInjected=true;var s=document.createElement('script');s.src='/plugin/qbotdraw-plugin.js';document.head.appendChild(s);})();\n`;
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'content-security-policy': drawioCsp,
        });
        res.end(injected);
        return;
      }
      const served = this.serveStaticFile(this.config.drawioWebDir, rel, res, {
        'content-security-policy': drawioCsp,
      });
      if (served) return;
    }

    if (method === 'GET') {
      const workbenchDir = path.resolve(this.config.pluginDistDir, 'workbench');
      const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      if (this.serveStaticFile(workbenchDir, relPath, res)) {
        return;
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const addr = this.getAddress();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderWorkbenchPlaceholderHtml(addr.host, addr.port));
        return;
      }
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private serveStaticFile(
    rootDir: string,
    relativePath: string,
    res: http.ServerResponse,
    extraHeaders: Record<string, string> = {},
  ): boolean {
    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(resolvedRoot, relativePath);
    if (
      resolvedTarget !== resolvedRoot &&
      !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      return false;
    }
    if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
      return false;
    }
    const ext = path.extname(resolvedTarget).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      ...extraHeaders,
    });
    fs.createReadStream(resolvedTarget).pipe(res);
    return true;
  }

  private onWsConnection(ws: WebSocket, req: http.IncomingMessage, url: URL): void {
    const tokenFromQuery = url.searchParams.get('token') ?? undefined;
    const authHeader = req.headers.authorization;
    const tokenFromHeader = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : undefined;
    const suppliedToken = tokenFromHeader ?? tokenFromQuery;

    const authenticated =
      !this.config.bridgeToken ||
      (suppliedToken !== undefined &&
        constantTimeEqual(suppliedToken, this.config.bridgeToken));

    const session: ClientSession = {
      id: crypto.randomUUID(),
      ws,
      authenticated,
      lastActiveAt: Date.now(),
      activitySeq: ++this.activityCounter,
    };
    this.clients.add(session);
    this.broadcastStatus();

    ws.on('message', (data) => {
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      this.handleWsMessage(session, raw).catch((err) => {
        this.sendToClient(
          session,
          makeRpcNotification(RPC_METHODS.CHAT_ERROR, {
            requestId: 'internal',
            code: 'internal_error',
            message: sanitizeErrorMessage(err, this.getAllSecrets()),
          } satisfies ChatErrorEvent),
        );
      });
    });

    ws.on('close', () => {
      this.clients.delete(session);
      this.rejectPendingClientRequests(
        (pending) => pending.session === session,
        'the Draw.io frontend disconnected before answering',
      );
      this.broadcastStatus();
    });
  }

  /**
   * Sends a JSON-RPC request to ONE client and resolves with its `result`. Rejects on a
   * JSON-RPC error reply, on timeout, or when that client disconnects first. Only the
   * client that was asked can settle the request.
   */
  private requestClient(
    session: ClientSession,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (session.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('the Draw.io frontend is not connected'));
        return;
      }
      const id = `bridge-${crypto.randomUUID()}`;
      const timer = setTimeout(() => {
        this.pendingClientRequests.delete(id);
        reject(new Error(`the Draw.io frontend did not answer within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingClientRequests.set(id, { session, method, resolve, reject, timer });
      try {
        session.ws.send(JSON.stringify(makeRpcRequest(id, method, params)));
      } catch (err) {
        clearTimeout(timer);
        this.pendingClientRequests.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private settleClientResponse(session: ClientSession, msg: RpcResponseEnvelope): void {
    if (typeof msg.id !== 'string') return;
    const pending = this.pendingClientRequests.get(msg.id);
    if (!pending || pending.session !== session) return;
    this.pendingClientRequests.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      pending.reject(new Error(msg.error.message));
    } else {
      pending.resolve(msg.result);
    }
  }

  private rejectPendingClientRequests(
    match: (pending: PendingClientRequest) => boolean,
    reason: string,
  ): void {
    for (const [id, pending] of this.pendingClientRequests) {
      if (!match(pending)) continue;
      this.pendingClientRequests.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
  }

  /**
   * Live export for the `export_canvas_image` MCP tool: asks connected Draw.io frontends
   * (most recently active first) to render `pageId` and returns the image, or
   * `{ unavailable }` so the tool falls back to the Bridge-rendered preview. The whole
   * attempt shares one `exportTimeoutMs` budget, and a reply is only accepted when the
   * frontend confirms it rendered exactly the requested page and format.
   */
  async exportPageViaFrontend(
    pageId: string | undefined,
    format: CanvasExportFormat,
  ): Promise<McpExportImageOutcome> {
    if (!pageId) return { unavailable: 'no page was specified' };
    const candidates = [...this.clients]
      .filter(
        (client) =>
          client.authenticated &&
          client.frontendMode !== undefined &&
          EXPORT_CAPABLE_FRONTENDS.has(client.frontendMode) &&
          client.ws.readyState === WebSocket.OPEN,
      )
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.activitySeq - a.activitySeq);
    if (candidates.length === 0) {
      return { unavailable: 'no Draw.io frontend is connected to the Bridge' };
    }

    const timeoutMs = this.config.exportTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    let reason = `the Draw.io frontend did not answer within ${timeoutMs}ms`;
    for (const client of candidates) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const params: CanvasExportParams = { pageId, format };
        const raw = await this.requestClient(client, RPC_METHODS.CANVAS_EXPORT, params, remaining);
        const parsed = CanvasExportResultSchema.safeParse(raw);
        if (!parsed.success) {
          reason = 'the Draw.io frontend returned an invalid export result';
          continue;
        }
        if (parsed.data.pageId !== pageId || parsed.data.format !== format) {
          reason = 'the Draw.io frontend rendered a different page or format than requested';
          continue;
        }
        return { mimeType: parsed.data.mimeType, data: parsed.data.data };
      } catch (err) {
        const message = sanitizeErrorMessage(err, this.getAllSecrets());
        // A timeout reports the whole budget, not the slice left for the last client.
        reason = /did not answer within/.test(message)
          ? `the Draw.io frontend did not answer within ${timeoutMs}ms`
          : clipReason(message);
      }
    }
    return { unavailable: reason };
  }

  private sendToClient(session: ClientSession, payload: unknown): void {
    if (session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify(payload));
    }
  }

  broadcastNotification(method: string, params?: unknown, exclude?: ClientSession): void {
    const frame = JSON.stringify(makeRpcNotification(method, params));
    for (const client of this.clients) {
      if (exclude && client === exclude) continue;
      if (!client.authenticated) continue;
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(frame);
      }
    }
  }

  private broadcastStatus(): void {
    const event: BridgeStatusEvent = {
      connectedClients: this.clients.size,
      activeRevision: this.store.getRevision(),
      providers: this.getProviders(),
      mcpConnected: this.mcpConnected,
    };
    this.broadcastNotification(RPC_METHODS.BRIDGE_STATUS, event);
  }

  private async handleWsMessage(session: ClientSession, raw: string): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }

    const validated = WsMessageSchema.safeParse(parsedJson);
    if (!validated.success) {
      const maybeId =
        parsedJson && typeof parsedJson === 'object' && 'id' in parsedJson
          ? (parsedJson as { id?: RpcId }).id
          : undefined;
      if (maybeId !== undefined) {
        this.sendToClient(session, makeRpcError(maybeId, -32600, 'Invalid RPC message'));
      }
      return;
    }

    const msg = validated.data;
    if (!('method' in msg)) {
      // Response from plugin to a Bridge->Plugin request (e.g. `canvas.export`)
      this.settleClientResponse(session, msg);
      return;
    }

    session.lastActiveAt = Date.now();
    session.activitySeq = ++this.activityCounter;

    const isRequest = 'id' in msg;
    const reqId = isRequest ? (msg as RpcRequestEnvelope).id : undefined;

    const replyResult = (result: unknown) => {
      if (reqId !== undefined) {
        this.sendToClient(session, makeRpcResult(reqId, result));
      }
    };
    const replyError = (code: number, message: string, data?: unknown) => {
      if (reqId !== undefined) {
        this.sendToClient(
          session,
          makeRpcError(reqId, code, sanitizeErrorMessage(message, this.getAllSecrets()), data),
        );
      }
    };

    // Auth check for everything except session.hello (which can carry token)
    if (!session.authenticated && msg.method !== RPC_METHODS.HELLO) {
      replyError(-32001, 'Unauthorized: valid bridge token required');
      return;
    }

    try {
      switch (msg.method) {
        case RPC_METHODS.HELLO: {
          const params = HelloParamsSchema.parse(msg.params ?? {});
          if (this.config.bridgeToken && !session.authenticated) {
            if (
              !params.token ||
              !constantTimeEqual(params.token, this.config.bridgeToken)
            ) {
              replyError(-32001, 'Unauthorized: invalid bridge token');
              return;
            }
            session.authenticated = true;
          }
          session.clientId = params.clientId;
          session.frontendMode = params.frontendMode;

          const addr = this.getAddress();
          const storeState = this.store.getState();
          const latestThread = this.threadStore.getLatestThread();
          const welcome: WelcomeResult = {
            protocolVersion: PROTOCOL_VERSION,
            bridgeVersion: BRIDGE_VERSION,
            sessionId: session.id,
            providers: this.getProviders(),
            mcpEndpoint: addr.mcpUrl,
            activeCanvas: {
              ...(storeState.docId ? { docId: storeState.docId } : {}),
              ...(storeState.docTitle ? { docTitle: storeState.docTitle } : {}),
              ...(storeState.filePath ? { filePath: storeState.filePath } : {}),
              xml: storeState.xml,
              activePageId: storeState.activePageId,
              selectedIds: storeState.selectedIds,
              revision: storeState.revision,
              hasContent: this.store.hasContent(),
            },
            threads: this.threadStore.listSummaries(),
            ...(latestThread ? { activeThread: latestThread } : {}),
            designContext: this.contextStore.getContext(),
          };
          replyResult(welcome);
          this.broadcastStatus();
          return;
        }

        case RPC_METHODS.PROVIDERS_LIST: {
          this.probeLocalCliModelsInBackground();
          replyResult(this.getProviders());
          return;
        }

        case RPC_METHODS.CANVAS_GET_SNAPSHOT: {
          const state = this.store.getState();
          replyResult({
            xml: state.xml,
            activePageId: state.activePageId,
            selectedIds: state.selectedIds,
            revision: state.revision,
            snapshot: state.snapshot,
          });
          return;
        }

        case RPC_METHODS.CANVAS_SYNC: {
          const params = CanvasSyncParamsSchema.parse(msg.params);
          const synced = this.store.syncFromClient(params);
          if (!synced.accepted) {
            const state = this.store.getState();
            if (synced.emptyOverwrite) {
              this.sendToClient(
                session,
                makeRpcNotification(RPC_METHODS.CANVAS_SYNC, {
                  ...(state.docId ? { docId: state.docId } : {}),
                  ...(state.docTitle ? { docTitle: state.docTitle } : {}),
                  xml: state.xml,
                  activePageId: state.activePageId,
                  selectedIds: state.selectedIds,
                  revision: synced.revision,
                }),
              );
            } else {
              this.sendToClient(
                session,
                makeRpcNotification(RPC_METHODS.CANVAS_CONFLICT, {
                  serverRevision: synced.revision,
                  clientBaseRevision: params.baseRevision ?? params.revision,
                  serverXml: state.xml,
                  ...(state.docId ? { docId: state.docId } : {}),
                  ...(state.docTitle ? { docTitle: state.docTitle } : {}),
                  activePageId: state.activePageId,
                  selectedIds: state.selectedIds,
                  reason: '共享画布已更新，你的本地修改尚未覆盖远端。',
                }),
              );
            }
            replyResult({
              accepted: false,
              stale: true,
              conflict: synced.conflict,
              revision: synced.revision,
              xml: state.xml,
              snapshot: synced.snapshot,
              canUndo: this.store.canUndo(),
              canRedo: this.store.canRedo(),
            });
            return;
          }
          if (synced.changed) {
            const state = this.store.getState();
            this.broadcastNotification(
              RPC_METHODS.CANVAS_SYNC,
              {
                ...(state.docId ? { docId: state.docId } : {}),
                ...(state.docTitle ? { docTitle: state.docTitle } : {}),
                xml: state.xml,
                activePageId: state.activePageId,
                selectedIds: state.selectedIds,
                revision: synced.revision,
              },
              session,
            );
          }
          replyResult({
            accepted: true,
            stale: false,
            conflict: false,
            revision: synced.revision,
            snapshot: synced.snapshot,
            canUndo: this.store.canUndo(),
            canRedo: this.store.canRedo(),
          });
          return;
        }

        case RPC_METHODS.CANVAS_SELECTION_CHANGED: {
          const params = CanvasSelectionChangedParamsSchema.parse(msg.params);
          const selectionContext = this.store.updateSelection(params);
          this.broadcastNotification(
            RPC_METHODS.CANVAS_SELECTION_CHANGED,
            {
              pageId: this.store.getActivePageId(),
              selectedIds: this.store.getSelectedIds(),
              revision: this.store.getRevision(),
            },
            session,
          );
          replyResult({ ok: true, selectionContext });
          return;
        }

        case RPC_METHODS.CANVAS_APPLY_PATCH: {
          const params = CanvasApplyPatchParamsSchema.parse(msg.params);
          const outcome = this.store.applyPatch(params.patch, {
            highlightCreated: params.highlightCreated,
          });
          replyResult({
            revision: outcome.revision,
            appliedOps: outcome.result.appliedOps,
            createdIds: outcome.result.createdIds,
            deletedIds: outcome.result.deletedIds,
            warnings: outcome.result.warnings,
            xml: outcome.result.xml,
          });
          return;
        }

        case 'canvas.undo': {
          const outcome = this.store.undo();
          replyResult({
            ok: outcome.ok,
            revision: outcome.revision,
            xml: outcome.xml,
            canUndo: outcome.canUndo,
            canRedo: outcome.canRedo,
          });
          return;
        }

        case 'canvas.redo': {
          const outcome = this.store.redo();
          replyResult({
            ok: outcome.ok,
            revision: outcome.revision,
            xml: outcome.xml,
            canUndo: outcome.canUndo,
            canRedo: outcome.canRedo,
          });
          return;
        }

        case RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY: {
          const params = CanvasSetLayerVisibilityParamsSchema.parse(msg.params);
          const res = this.store.setLayerVisibility(
            params.layerId,
            params.visible,
            params.pageId,
          );
          replyResult(res);
          return;
        }

        case RPC_METHODS.PROPOSAL_ACCEPT: {
          const params = ProposalDecisionParamsSchema.parse(msg.params ?? {});
          const patch = GraphPatchSchema.parse({
            schemaVersion: '1.0',
            patchId: `accept-${crypto.randomUUID().slice(0, 8)}`,
            summary: 'Accept draft proposal',
            mode: 'direct',
            ops: [
              {
                op: 'accept_proposal',
                pageId: params.pageId,
                proposalId: params.proposalId,
                ids: params.ids,
                targetLayerId: params.targetLayerId,
              },
            ],
          });
          const outcome = this.store.applyPatch(patch, { highlightCreated: false });
          replyResult({
            revision: outcome.revision,
            appliedOps: outcome.result.appliedOps,
            warnings: outcome.result.warnings,
            xml: outcome.result.xml,
          });
          return;
        }

        case RPC_METHODS.PROPOSAL_REJECT: {
          const params = ProposalDecisionParamsSchema.parse(msg.params ?? {});
          const patch = GraphPatchSchema.parse({
            schemaVersion: '1.0',
            patchId: `reject-${crypto.randomUUID().slice(0, 8)}`,
            summary: 'Reject draft proposal',
            mode: 'direct',
            ops: [
              {
                op: 'reject_proposal',
                pageId: params.pageId,
                proposalId: params.proposalId,
                ids: params.ids,
              },
            ],
          });
          const outcome = this.store.applyPatch(patch, { highlightCreated: false });
          replyResult({
            revision: outcome.revision,
            appliedOps: outcome.result.appliedOps,
            deletedIds: outcome.result.deletedIds,
            warnings: outcome.result.warnings,
            xml: outcome.result.xml,
          });
          return;
        }

        case RPC_METHODS.CHAT_SEND: {
          const params = ChatSendParamsSchema.parse(msg.params);
          const annotationIds = collectAnnotationIds(params);
          this.trackAnnotationRequest(annotationIds, 1);
          try {
            if (params.xml) {
              this.store.syncFromClient({
                xml: params.xml,
                activePageId: params.pageId,
                selectedIds: params.selectedIds ?? this.store.getSelectedIds(),
                revision: this.store.getRevision() + 1,
                baseRevision: this.store.getRevision(),
              });
            }
            const result = await this.executeChatTurn(params);
            replyResult({ ok: true, requestId: params.requestId, ...result });
          } finally {
            this.trackAnnotationRequest(annotationIds, -1);
          }
          return;
        }

        case RPC_METHODS.REVIEW_RUN_MULTI: {
          const params = ReviewRunMultiParamsSchema.parse(msg.params);
          const snapshot = this.store.getSnapshot();
          const targetPageId = params.pageId ?? snapshot.activePageId;
          const targetPageName = snapshot.pages.find((p) => p.id === targetPageId)?.name;
          const designContextText = this.formatDesignContextForPage(targetPageId);
          const recentChatSummary = this.formatRecentThreadSummary(6);
          const results = await this.llmRouter.runParallelReview({
            requestId: params.requestId,
            targets: params.targets,
            snapshot,
            contextMode: params.contextMode,
            focusPrompt: params.focusPrompt,
            pageId: params.pageId,
            selectedIds: params.selectedIds,
            settings: this.settingsStore.getSettings(),
            designContextText,
            recentChatSummary,
            onProgress: (event: ReviewProgressEvent) => {
              this.broadcastNotification(RPC_METHODS.REVIEW_PROGRESS, event);
            },
            onResult: (item) => {
              if (item.status === 'done' && item.patch) {
                this.applyAgentPatch(item.patch, { highlightCreated: false });
              }
            },
            runExternalTarget: (target, focus, contextText) =>
              this.runExternalTargetText(
                target,
                `## Live Diagram Context\n${contextText}\n\n## Review Focus\n${focus}`,
              ),
          });

          const doneItems = results.filter((r) => r.status === 'done');
          if (doneItems.length > 0) {
            const summaryText = doneItems
              .map(
                (r) =>
                  `${r.agent} (${r.noteCount}条): ${(r.summary ?? '已完成评审').replace(/\s+/g, ' ').trim()}`,
              )
              .join(' | ');
            this.contextStore.upsertReviewSummary({
              pageId: targetPageId,
              pageName: targetPageName,
              summary: summaryText,
              source: '多Agent评审',
            });
          }

          replyResult({
            requestId: params.requestId,
            results: results.map((r) => ({
              agent: r.agent,
              status: r.status,
              layerId: r.layerId,
              noteCount: r.noteCount,
              summary: r.summary,
              error: r.error,
            })),
          });
          return;
        }

        case RPC_METHODS.DRYRUN_START: {
          const params = DryRunStartParamsSchema.parse(msg.params);
          const prompt = params.entryNodeId
            ? `Start from entry node "${params.entryNodeId}". Scenario: ${params.scenarioPrompt}`
            : params.scenarioPrompt;
          const result = await this.executeChatTurn({
            requestId: params.requestId,
            prompt,
            target: params.target,
            contextMode: 'page',
            mode: 'dry_run',
            pageId: params.pageId,
          });
          const firstStep = result.dryRunSteps?.[0];
          if (firstStep) {
            const hl: CanvasHighlightParams = {
              stepIndex: firstStep.stepIndex,
              totalSteps: firstStep.totalSteps,
              nodeIds: firstStep.nodeIds,
              edgeIds: firstStep.edgeIds,
              pageId: firstStep.pageId ?? params.pageId ?? this.store.getActivePageId(),
              title: firstStep.title,
              explanation: firstStep.explanation,
              color: firstStep.color ?? '#f59e0b',
              clearPrevious: true,
            };
            this.broadcastNotification(RPC_METHODS.CANVAS_HIGHLIGHT, hl);
          }
          replyResult({
            requestId: params.requestId,
            steps: result.dryRunSteps ?? [],
            summary: result.text,
          });
          return;
        }

        case RPC_METHODS.DRYRUN_STOP: {
          this.broadcastNotification(RPC_METHODS.CANVAS_HIGHLIGHT, {
            nodeIds: [],
            edgeIds: [],
            pageId: this.store.getActivePageId(),
            color: '#f59e0b',
            clearPrevious: true,
          } satisfies CanvasHighlightParams);
          replyResult({ ok: true });
          return;
        }

        case RPC_METHODS.PAGES_COMPARE: {
          const params = PagesCompareParamsSchema.parse(msg.params);
          const agentLabel =
            params.target.label ?? params.target.vendor ?? params.target.botId ?? params.target.provider;
          const onDelta = (delta: string) => {
            this.broadcastNotification(RPC_METHODS.CHAT_DELTA, {
              requestId: params.requestId,
              delta,
              agent: agentLabel,
            } satisfies ChatDeltaEvent);
          };

          const designContextText = this.formatDesignContextForPage();
          let text: string;
          if (params.target.provider === 'llm') {
            const res = await this.llmRouter.comparePages({
              target: params.target,
              snapshot: this.store.getSnapshot(),
              pageIdA: params.pageIdA,
              pageIdB: params.pageIdB,
              criteria: params.criteria,
              designContextText,
              onDelta,
            });
            text = res.text;
          } else {
            const summaryA = this.store.getSummaryForLlm({ pageId: params.pageIdA });
            const summaryB = this.store.getSummaryForLlm({ pageId: params.pageIdB });
            const designSection = designContextText ? `${designContextText}\n\n` : '';
            text = await this.runExternalTargetText(
              params.target,
              `Compare Option A and Option B.\n\n${designSection}## Option A\n${summaryA}\n\n## Option B\n${summaryB}\n\n## Criteria\n${params.criteria ?? 'Latency, failure isolation, complexity'}`,
              onDelta,
            );
          }

          this.broadcastNotification(RPC_METHODS.CHAT_COMPLETE, {
            requestId: params.requestId,
            text,
            agent: agentLabel,
          } satisfies ChatCompleteEvent);
          replyResult({ requestId: params.requestId, text, agent: agentLabel });
          return;
        }

        case RPC_METHODS.QBOT_APPROVAL_DECIDE: {
          const params = QbotApprovalDecisionParamsSchema.parse(msg.params);
          const response =
            params.decision === 'approve'
              ? await this.qbotAdapter.approveToolCall(params.toolCallId, params.remember)
              : await this.qbotAdapter.denyToolCall(params.toolCallId, params.reason);
          replyResult({ ok: true, toolCallId: params.toolCallId, response });
          return;
        }

        default: {
          replyError(-32601, `Method not found: ${msg.method}`);
        }
      }
    } catch (err) {
      const cleanMsg = sanitizeErrorMessage(err, this.getAllSecrets());
      if (msg.method === RPC_METHODS.CHAT_SEND && msg.params && typeof msg.params === 'object') {
        const chatObj = msg.params as {
          requestId?: unknown;
          annotationId?: unknown;
          annotationIds?: unknown;
          pageId?: unknown;
        };
        const reqIdVal = typeof chatObj.requestId === 'string' ? chatObj.requestId : 'unknown';
        const annotationIds = collectAnnotationIds(chatObj);
        if (annotationIds.length > 0) {
          this.applyAnnotationOutcome(annotationIds, {
            state: 'feedback',
            reply: `处理失败：${cleanMsg.slice(0, 180)}`,
            pageId: typeof chatObj.pageId === 'string' ? chatObj.pageId : undefined,
          });
        }
        this.broadcastNotification(RPC_METHODS.CHAT_ERROR, {
          requestId: reqIdVal,
          ...(typeof chatObj.annotationId === 'string' ? { annotationId: chatObj.annotationId } : {}),
          ...(Array.isArray(chatObj.annotationIds) && annotationIds.length > 0 ? { annotationIds } : {}),
          code: 'chat_error',
          message: cleanMsg,
        } satisfies ChatErrorEvent);
      }
      // Report the revision pair after running the normal chat failure handling.
      if (err instanceof RevisionConflictError) {
        replyError(
          -32009,
          'Revision conflict: the shared canvas changed after this patch was authored. Rebase onto the server revision and retry.',
          { serverRevision: err.serverRevision, baseRevision: err.baseRevision },
        );
        return;
      }
      replyError(-32603, cleanMsg);
    }
  }

  /**
   * Applies a patch authored by an agent (chat turn, review run, external CLI).
   * Human-only ops (`add_human_annotation`, `set_human_annotation_state`) are
   * stripped first: an agent must never be able to plant a card that later
   * reads as the human's own instruction, nor flip a card's state by hand.
   * The Bridge sets card state itself via `applyAnnotationOutcome`.
   * Returns undefined when nothing is left to apply.
   */
  private applyAgentPatch(
    patch: GraphPatch,
    options: { enforceDraft?: boolean; highlightCreated?: boolean } = {},
  ): ApplyPatchOutcome | undefined {
    const ops = patch.ops.filter((op) => !MCP_AGENT_FORBIDDEN_PATCH_OPS.includes(op.op));
    if (ops.length === 0) return undefined;
    const safePatch = ops.length === patch.ops.length ? patch : { ...patch, ops };
    return this.store.applyPatch(safePatch, options);
  }

  /**
   * Maps the result of an agent turn to the state its human annotation card(s)
   * should take: nothing applied -> feedback with the reply; a draft proposal
   * left on the canvas (draft elements grouped under the patchId, as `enforceDraft`
   * turns produce) -> proposed (resolved/reopened by accept/reject); a direct
   * change -> resolved. A patch of only review notes is a comment, so
   * feedback.
   */
  private annotationOutcomeForTurn(input: {
    applied?: ApplyPatchOutcome;
    text: string;
    agent?: string;
    pageId?: string;
  }): AnnotationTurnOutcome {
    const { applied } = input;
    const base = { agent: input.agent, pageId: input.pageId };
    if (!applied || applied.result.appliedOps === 0) {
      return { ...base, state: 'feedback', reply: input.text || '已回复意见' };
    }
    const patch = applied.patch;
    const summary = patch.summary || input.text;
    if (patch.ops.every((op) => op.op === 'add_review_note')) {
      return { ...base, state: 'feedback', reply: input.text || patch.summary || '已添加评审意见' };
    }
    // Drafts are grouped by patchId unless an op set its own proposalId: find the
    // pending group(s) that hold elements this patch created.
    const created = new Set(applied.result.createdIds);
    const pendingIds = applied.result.affectedPageIds.flatMap((pageId) =>
      this.store
        .getProposals(pageId)
        .filter(
          (group) =>
            group.proposalId === patch.patchId ||
            [...group.nodeIds, ...group.edgeIds].some((id) => created.has(id)),
        )
        .map((group) => group.proposalId),
    );
    const proposalId = pendingIds.includes(patch.patchId) ? patch.patchId : pendingIds[0];
    // enforceDraft only turns add ops into drafts; a draft turn whose ops were all
    // updates changed the canvas directly, so only pending draft elements mean "proposed".
    if (proposalId) {
      return {
        ...base,
        state: 'proposed',
        reply: summary || '已生成草稿，等待确认',
        proposalId,
      };
    }
    return { ...base, state: 'resolved', reply: summary || '已根据标注调整画布' };
  }

  /**
   * Sets the state of every listed human annotation card, wherever it lives:
   * the hinted page first, then the active page, then any other page. One
   * `set_human_annotation_state` patch per page. A `proposed` outcome whose draft
   * is not on the card's page cannot auto-settle there, so that card gets
   * `feedback` instead.
   */
  private applyAnnotationOutcome(annotationIds: string[], outcome: AnnotationTurnOutcome): void {
    if (annotationIds.length === 0) return;
    const snapshot = this.store.getSnapshot();
    const order = [
      ...(outcome.pageId ? [outcome.pageId] : []),
      snapshot.activePageId,
      ...snapshot.pages.map((p) => p.id),
    ];
    const pageOrder = Array.from(new Set(order))
      .map((id) => snapshot.pages.find((p) => p.id === id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));

    const byPage = new Map<string, string[]>();
    for (const id of annotationIds) {
      const page = pageOrder.find((p) => p.nodes.some((n) => n.id === id && n.isHumanAnnotation));
      if (!page) continue; // deleted meanwhile
      byPage.set(page.id, [...(byPage.get(page.id) ?? []), id]);
    }

    for (const [pageId, ids] of byPage) {
      let state: AnnotationTurnState = outcome.state;
      let proposalId = outcome.proposalId;
      if (
        state === 'proposed' &&
        !(proposalId && this.store.getProposals(pageId).some((g) => g.proposalId === proposalId))
      ) {
        state = 'feedback';
        proposalId = undefined;
      }
      try {
        this.store.applyPatch(
          {
            schemaVersion: '1.0',
            patchId: `ann-outcome-${crypto.randomUUID().slice(0, 8)}`,
            author: 'qbotdraw-bridge',
            summary: 'Update human annotation state',
            mode: 'direct',
            ops: ids.map((id) => ({
              op: 'set_human_annotation_state' as const,
              pageId,
              id,
              state,
              agentReply: outcome.reply,
              ...(outcome.agent ? { agent: outcome.agent } : {}),
              ...(proposalId ? { proposalId } : {}),
            })),
          },
          { highlightCreated: false },
        );
      } catch {
        // Non-fatal if the annotation was concurrently deleted
      }
    }
  }

  private async runExternalTargetText(
    target: AgentTarget,
    content: string,
    onDelta?: (delta: string) => void,
  ): Promise<string> {
    if (target.provider === 'cli') {
      const cliId = target.cliId ?? target.vendor ?? 'claude';
      const res = await this.localCliAdapter.runPrompt({ cliId, prompt: content, onDelta });
      return res.text;
    }

    if (target.provider === 'qbot') {
      const turn = await this.qbotAdapter.runTurn({
        botId: target.botId,
        conversationId: target.conversationId,
        title: this.store.getSnapshot().docTitle ?? 'qbotdraw Whiteboard',
        content,
        onDelta,
        onApproval: (evt: QbotApprovalRequestEvent) => {
          this.broadcastNotification(RPC_METHODS.QBOT_APPROVAL_REQUESTED, evt);
        },
      });
      return turn.text;
    }

    if (target.provider === 'acp') {
      const res = await this.acpAdapter.runPrompt({ prompt: content, onDelta });
      return res.text;
    }

    throw new Error(`Unsupported target provider "${target.provider}"`);
  }

  private async executeChatTurn(params: {
    requestId: string;
    prompt: string;
    target: AgentTarget;
    contextMode: ContextMode;
    mode: ChatActionMode;
    pageId?: string;
    selectedIds?: string[];
    threadId?: string;
    annotationId?: string;
    /** Every annotation card this turn answers (includes `annotationId`). */
    annotationIds?: string[];
    history?: ChatHistoryItem[];
  }): Promise<{
    text: string;
    agent: string;
    threadId?: string;
    model?: string;
    detectedAction?: DetectedAction;
    patch?: GraphPatch;
    dryRunSteps?: ReturnType<typeof parseDryRunSteps>['steps'];
    conversationId?: string;
  }> {
    const agentLabel =
      params.target.label ??
      params.target.cliId ??
      params.target.vendor ??
      params.target.botId ??
      params.target.agentId ??
      params.target.provider;

    const annotationIds = collectAnnotationIds(params);
    // Echo the list form only when the request used it.
    const annotationEcho = {
      ...(params.annotationId ? { annotationId: params.annotationId } : {}),
      ...(params.annotationIds && params.annotationIds.length > 0 ? { annotationIds } : {}),
    };
    const persistThreadTurn = params.mode !== 'dry_run';
    let resolvedThreadId = params.threadId;
    if (persistThreadTurn) {
      const updatedThread = this.threadStore.appendMessage(resolvedThreadId, {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        requestId: params.requestId,
        role: 'user',
        text: params.prompt,
        timestamp: Date.now(),
      });
      resolvedThreadId = updatedThread.id;
    }

    const onDelta = (delta: string) => {
      this.broadcastNotification(RPC_METHODS.CHAT_DELTA, {
        requestId: params.requestId,
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        delta,
        agent: agentLabel,
      } satisfies ChatDeltaEvent);
    };

    const settings = this.settingsStore.getSettings();
    const targetPageId = params.pageId ?? this.store.getActivePageId();
    const designContextText = this.formatDesignContextForPage(targetPageId);
    if (params.mode === 'auto') {
      const snapshot = this.store.getSnapshot();
      const { promptText, activePageId, selectionContext } = buildUnifiedTurnPrompt({
        snapshot,
        pageId: params.pageId,
        selectedIds: params.selectedIds,
        contextMode: params.contextMode,
        prompt: params.prompt,
        history: params.history,
        agentLabel,
        settings,
        designContextText,
      });

      let rawText: string;
      let resolvedAgent = agentLabel;
      let resolvedModel: string | undefined = params.target.model;
      let conversationId: string | undefined;

      if (params.target.provider === 'cli') {
        const cliId = params.target.cliId ?? params.target.vendor ?? 'claude';
        const res = await this.localCliAdapter.runPrompt({
          cliId,
          prompt: promptText,
          model: params.target.model,
          onDelta,
        });
        rawText = res.text;
        resolvedAgent = params.target.label ?? res.agent;
        resolvedModel = res.model ?? resolvedModel;
      } else if (params.target.provider === 'llm') {
        const res = await this.llmRouter.completeRawPrompt(
          params.target,
          promptText,
          onDelta,
        );
        rawText = res.text;
        resolvedAgent = params.target.label ?? res.agent;
        resolvedModel = res.model ?? resolvedModel;
      } else if (params.target.provider === 'qbot') {
        const turn = await this.qbotAdapter.runTurn({
          botId: params.target.botId,
          conversationId: params.target.conversationId,
          title: snapshot.docTitle ?? 'qbotdraw Whiteboard',
          content: promptText,
          attachments: selectionContext
            ? [
                {
                  name: 'selection.json',
                  media_type: 'application/json',
                  text: JSON.stringify(selectionContext),
                },
              ]
            : undefined,
          onDelta,
          onApproval: (evt) => {
            this.broadcastNotification(RPC_METHODS.QBOT_APPROVAL_REQUESTED, evt);
          },
        });
        rawText = turn.text;
        conversationId = turn.conversationId;
      } else if (params.target.provider === 'acp') {
        const res = await this.acpAdapter.runPrompt({ prompt: promptText, onDelta });
        rawText = res.text;
      } else {
        throw new Error(`Unsupported target provider "${params.target.provider}"`);
      }

      const fallbackTargetId = selectionContext?.selectedNodeIds[0];
      const parsed = parseUnifiedActionResponse(
        rawText,
        resolvedAgent,
        activePageId,
        fallbackTargetId,
        settings,
      );

      const enforceDraft = parsed.detectedAction === 'propose_patch';
      const applied = parsed.patch
        ? this.applyAgentPatch(parsed.patch, {
            enforceDraft,
            highlightCreated: enforceDraft,
          })
        : undefined;

      this.applyAnnotationOutcome(
        annotationIds,
        this.annotationOutcomeForTurn({
          applied,
          text: parsed.text,
          agent: resolvedAgent,
          pageId: activePageId,
        }),
      );

      if (persistThreadTurn && resolvedThreadId) {
        this.threadStore.appendMessage(resolvedThreadId, {
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          requestId: params.requestId,
          role: 'assistant',
          agent: resolvedAgent,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          detectedAction: parsed.detectedAction,
          text: parsed.text,
          timestamp: Date.now(),
        });
      }

      this.broadcastNotification(RPC_METHODS.CHAT_COMPLETE, {
        requestId: params.requestId,
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        ...annotationEcho,
        text: parsed.text,
        agent: resolvedAgent,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        detectedAction: parsed.detectedAction,
        patch: parsed.patch,
        dryRunSteps: parsed.dryRunSteps,
        conversationId,
        selectionContext,
      } satisfies ChatCompleteEvent);

      return {
        text: parsed.text,
        agent: resolvedAgent,
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        detectedAction: parsed.detectedAction,
        patch: parsed.patch,
        dryRunSteps: parsed.dryRunSteps,
        conversationId,
      };
    }

    if (params.target.provider === 'llm') {
      const res = await this.llmRouter.runChat({
        target: params.target,
        prompt: params.prompt,
        mode: params.mode,
        contextMode: params.contextMode,
        snapshot: this.store.getSnapshot(),
        pageId: params.pageId,
        selectedIds: params.selectedIds,
        settings,
        designContextText,
        onDelta,
      });

      const enforceDraft = params.mode === 'propose';
      const applied = res.patch
        ? this.applyAgentPatch(res.patch, {
            enforceDraft,
            highlightCreated: true,
          })
        : undefined;

      this.applyAnnotationOutcome(
        annotationIds,
        this.annotationOutcomeForTurn({
          applied,
          text: res.text,
          agent: res.agent,
          pageId: params.pageId,
        }),
      );

      if (persistThreadTurn && resolvedThreadId) {
        this.threadStore.appendMessage(resolvedThreadId, {
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          requestId: params.requestId,
          role: 'assistant',
          agent: res.agent,
          ...(res.model ? { model: res.model } : {}),
          text: res.text,
          timestamp: Date.now(),
        });
      }

      this.broadcastNotification(RPC_METHODS.CHAT_COMPLETE, {
        requestId: params.requestId,
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        ...annotationEcho,
        text: res.text,
        agent: res.agent,
        ...(res.model ? { model: res.model } : {}),
        patch: res.patch,
        dryRunSteps: res.dryRunSteps,
        selectionContext: res.selectionContext,
      } satisfies ChatCompleteEvent);

      return {
        text: res.text,
        agent: res.agent,
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        ...(res.model ? { model: res.model } : {}),
        patch: res.patch,
        dryRunSteps: res.dryRunSteps,
      };
    }

    // cli, qbot, or ACP target in explicit mode
    const activePageId = params.pageId ?? this.store.getActivePageId();
    const selectionContext = this.store.getSelectionContext(params.selectedIds, {
      pageId: activePageId,
    });
    const contextText =
      params.contextMode === 'selection' && selectionContext.primaryNodes.length > 0
        ? selectionContext.summary
        : this.store.getSummaryForLlm({
            pageId: activePageId,
            allPages: params.contextMode === 'full',
          });
    const fullPrompt = [
      buildSettingsPromptAddendum(settings),
      designContextText,
      `## Live Diagram Context\n${contextText}`,
      `## User Request (${params.mode})\n${params.prompt}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    let text: string;
    let conversationId: string | undefined;
    let resolvedModel: string | undefined = params.target.model;

    if (params.target.provider === 'cli') {
      const cliId = params.target.cliId ?? params.target.vendor ?? 'claude';
      const res = await this.localCliAdapter.runPrompt({
        cliId,
        prompt: fullPrompt,
        model: params.target.model,
        onDelta,
      });
      text = res.text;
      resolvedModel = res.model ?? resolvedModel;
    } else if (params.target.provider === 'qbot') {
      const turn = await this.qbotAdapter.runTurn({
        botId: params.target.botId,
        conversationId: params.target.conversationId,
        title: this.store.getSnapshot().docTitle ?? 'qbotdraw Whiteboard',
        content: fullPrompt,
        attachments: [
          {
            name: 'selection.json',
            media_type: 'application/json',
            text: JSON.stringify(selectionContext),
          },
        ],
        onDelta,
        onApproval: (evt) => {
          this.broadcastNotification(RPC_METHODS.QBOT_APPROVAL_REQUESTED, evt);
        },
      });
      text = turn.text;
      conversationId = turn.conversationId;
    } else if (params.target.provider === 'acp') {
      const res = await this.acpAdapter.runPrompt({ prompt: fullPrompt, onDelta });
      text = res.text;
    } else {
      throw new Error(`Unsupported target provider "${params.target.provider}"`);
    }

    let patch: GraphPatch | undefined;
    let applied: ApplyPatchOutcome | undefined;
    let dryRunSteps: ReturnType<typeof parseDryRunSteps>['steps'] | undefined;

    if (params.mode === 'propose') {
      const parsed = parsePatchOrFallback(
        text,
        agentLabel,
        activePageId,
        selectionContext.selectedNodeIds[0],
        settings,
      );
      patch = parsed.patch;
      applied = this.applyAgentPatch(patch, { enforceDraft: true, highlightCreated: true });
    } else if (params.mode === 'review') {
      const parsed = parseReviewOrFallback(
        text,
        agentLabel,
        activePageId,
        selectionContext.selectedNodeIds[0],
      );
      patch = parsed.patch;
      applied = this.applyAgentPatch(patch, { highlightCreated: false });
    } else if (params.mode === 'dry_run') {
      const parsed = parseDryRunSteps(text, activePageId);
      dryRunSteps = parsed.steps;
    }

    this.applyAnnotationOutcome(
      annotationIds,
      this.annotationOutcomeForTurn({
        applied,
        text,
        agent: agentLabel,
        pageId: activePageId,
      }),
    );

    if (persistThreadTurn && resolvedThreadId) {
      this.threadStore.appendMessage(resolvedThreadId, {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        requestId: params.requestId,
        role: 'assistant',
        agent: agentLabel,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        text,
        timestamp: Date.now(),
      });
    }

    this.broadcastNotification(RPC_METHODS.CHAT_COMPLETE, {
      requestId: params.requestId,
      ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
      ...annotationEcho,
      text,
      agent: agentLabel,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      patch,
      dryRunSteps,
      conversationId,
      selectionContext,
    } satisfies ChatCompleteEvent);

    return {
      text,
      agent: agentLabel,
      ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      patch,
      dryRunSteps,
      conversationId,
    };
  }
}

export function createBridgeServer(options: BridgeServerOptions = {}): BridgeServer {
  return new BridgeServer(options);
}
