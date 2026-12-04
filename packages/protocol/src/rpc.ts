import { z } from 'zod';
import { DesignContextDocumentSchema } from './context.js';
import { CanvasSnapshotSchema, SelectionContextSchema } from './ir.js';
import { GraphPatchSchema } from './patch.js';
import { ChatActionModeSchema, QbotdrawSettingsSchema } from './settings.js';

export { ChatActionModeSchema, type ChatActionMode } from './settings.js';

/**
 * WebSocket JSON-RPC 2.0 + Event Protocol between Draw.io Frontend (`packages/plugin`)
 * and Local Bridge Daemon (`packages/bridge`).
 *
 * Transport: ws://127.0.0.1:<port>/ws
 * Auth: Bearer / session token via `hello` handshake or query/header (never logged).
 */

export const PROTOCOL_VERSION = '1.0' as const;

export const RpcIdSchema = z.union([z.string(), z.number().int()]);
export type RpcId = z.infer<typeof RpcIdSchema>;

export const RpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type RpcError = z.infer<typeof RpcErrorSchema>;

export const RpcRequestEnvelopeSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: RpcIdSchema,
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcRequestEnvelope = z.infer<typeof RpcRequestEnvelopeSchema>;

export const RpcNotificationEnvelopeSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type RpcNotificationEnvelope = z.infer<typeof RpcNotificationEnvelopeSchema>;

export const RpcResponseEnvelopeSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: RpcIdSchema,
  result: z.unknown().optional(),
  error: RpcErrorSchema.optional(),
});
export type RpcResponseEnvelope = z.infer<typeof RpcResponseEnvelopeSchema>;

export const WsMessageSchema = z.union([
  RpcRequestEnvelopeSchema,
  RpcResponseEnvelopeSchema,
  RpcNotificationEnvelopeSchema,
]);
export type WsMessage = z.infer<typeof WsMessageSchema>;

// ---------------------------------------------------------------------------
// Shared Target & Mode Schemas
// ---------------------------------------------------------------------------

export const ProviderKindSchema = z.enum(['cli', 'llm', 'qbot', 'acp', 'mcp']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const AgentTargetSchema = z.object({
  provider: ProviderKindSchema,
  /** Local CLI id when provider === 'cli' (e.g. `claude`, `agy`, `bailian`, `codex`, `kimi`, `gemini`, `opencode`, `grok`, `pi`). */
  cliId: z.string().optional(),
  /** LLM vendor/profile id (e.g. `openai`, `anthropic`, `glm`, `deepseek`, `kimi`). */
  vendor: z.string().optional(),
  /** Model identifier (e.g. `claude-sonnet-4-5`, `gpt-4.1`, `deepseek-reasoner`, `glm-4.5`, `kimi-k2`). */
  model: z.string().optional(),
  /** qbot bot id when provider === 'qbot'. */
  botId: z.string().optional(),
  /** qbot conversation id for continuing a multi-turn thread. */
  conversationId: z.string().optional(),
  /** ACP agent profile id when provider === 'acp'. */
  agentId: z.string().optional(),
  /** Human-readable display label (used for review layer names, e.g. "Claude", "DeepSeek"). */
  label: z.string().optional(),
});
export type AgentTarget = z.infer<typeof AgentTargetSchema>;

export const ContextModeSchema = z.enum(['selection', 'page', 'full']);
export type ContextMode = z.infer<typeof ContextModeSchema>;

export const ChatHistoryItemSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
});
export type ChatHistoryItem = z.infer<typeof ChatHistoryItemSchema>;

export const DetectedActionSchema = z.enum([
  'answer',
  'propose_patch',
  'review_notes',
  'compare_pages',
  'dry_run',
]);
export type DetectedAction = z.infer<typeof DetectedActionSchema>;

export const FrontendModeSchema = z.enum([
  'embed-workbench',
  'self-hosted-plugin',
  'cli-companion',
]);
export type FrontendMode = z.infer<typeof FrontendModeSchema>;

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

export const HelloParamsSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION).default(PROTOCOL_VERSION),
  clientId: z.string().min(1),
  frontendMode: FrontendModeSchema,
  token: z.string().optional(),
  docId: z.string().optional(),
  docTitle: z.string().optional(),
});
export type HelloParams = z.infer<typeof HelloParamsSchema>;

export const ProviderInfoSchema = z.object({
  id: z.string(),
  provider: ProviderKindSchema,
  label: z.string(),
  vendor: z.string().optional(),
  defaultModel: z.string().optional(),
  models: z.array(z.string()).default([]),
  available: z.boolean(),
  reason: z.string().optional(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  source: z.string().optional(),
});
export type ProviderInfo = z.infer<typeof ProviderInfoSchema>;

export const WelcomeCanvasStateSchema = z.object({
  docId: z.string().optional(),
  docTitle: z.string().optional(),
  filePath: z.string().optional(),
  xml: z.string().min(1),
  activePageId: z.string().optional(),
  selectedIds: z.array(z.string()).default([]),
  revision: z.number().int().nonnegative(),
  hasContent: z.boolean().optional(),
});
export type WelcomeCanvasState = z.infer<typeof WelcomeCanvasStateSchema>;

export const PersistedChatMessageSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().optional(),
  role: z.enum(['user', 'assistant', 'system', 'error']),
  agent: z.string().optional(),
  model: z.string().optional(),
  detectedAction: DetectedActionSchema.optional(),
  text: z.string(),
  timestamp: z.number().int().nonnegative(),
});
export type PersistedChatMessage = z.infer<typeof PersistedChatMessageSchema>;

export const ChatThreadSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  messageCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ChatThreadSummary = z.infer<typeof ChatThreadSummarySchema>;

export const ChatThreadSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  messages: z.array(PersistedChatMessageSchema).default([]),
});
export type ChatThread = z.infer<typeof ChatThreadSchema>;

export const WelcomeResultSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  bridgeVersion: z.string(),
  sessionId: z.string(),
  providers: z.array(ProviderInfoSchema),
  mcpEndpoint: z.string().optional(),
  activeCanvas: WelcomeCanvasStateSchema.optional(),
  threads: z.array(ChatThreadSummarySchema).optional(),
  activeThread: ChatThreadSchema.optional(),
  designContext: DesignContextDocumentSchema.optional(),
});
export type WelcomeResult = z.infer<typeof WelcomeResultSchema>;

// ---------------------------------------------------------------------------
// Plugin -> Bridge Payloads
// ---------------------------------------------------------------------------

export const CanvasSyncParamsSchema = z.object({
  docId: z.string().optional(),
  docTitle: z.string().optional(),
  filePath: z.string().optional(),
  xml: z.string().min(1),
  activePageId: z.string().optional(),
  selectedIds: z.array(z.string()).default([]),
  revision: z.number().int().nonnegative(),
  baseRevision: z.number().int().nonnegative().optional(),
  force: z.boolean().optional(),
});
export type CanvasSyncParams = z.infer<typeof CanvasSyncParamsSchema>;

export const CanvasConflictEventSchema = z.object({
  serverRevision: z.number().int().nonnegative(),
  clientBaseRevision: z.number().int().nonnegative().optional(),
  serverXml: z.string().min(1),
  docId: z.string().optional(),
  docTitle: z.string().optional(),
  activePageId: z.string().optional(),
  selectedIds: z.array(z.string()).default([]),
  reason: z.string().optional(),
});
export type CanvasConflictEvent = z.infer<typeof CanvasConflictEventSchema>;

export const CanvasSelectionChangedParamsSchema = z.object({
  pageId: z.string().min(1),
  selectedIds: z.array(z.string()),
  revision: z.number().int().nonnegative().optional(),
});
export type CanvasSelectionChangedParams = z.infer<typeof CanvasSelectionChangedParamsSchema>;

export const ChatSendParamsSchema = z.object({
  requestId: z.string().min(1),
  prompt: z.string().min(1),
  target: AgentTargetSchema,
  contextMode: ContextModeSchema.default('selection'),
  mode: ChatActionModeSchema.default('auto'),
  pageId: z.string().optional(),
  selectedIds: z.array(z.string()).optional(),
  /** Optional inline XML snapshot if client hasn't synced the latest change yet. */
  xml: z.string().optional(),
  threadId: z.string().optional(),
  annotationId: z.string().optional(),
  /**
   * Several human annotation cards answered by this one chat turn (the
   * "send all open annotations" action). The Bridge applies the outcome to
   * every listed card. `annotationId` remains the single-card form.
   */
  annotationIds: z.array(z.string().min(1)).max(50).optional(),
  history: z.array(ChatHistoryItemSchema).max(20).optional(),
});
export type ChatSendParams = z.infer<typeof ChatSendParamsSchema>;

export const ReviewRunMultiParamsSchema = z.object({
  requestId: z.string().min(1),
  targets: z.array(AgentTargetSchema).min(1),
  contextMode: ContextModeSchema.default('selection'),
  focusPrompt: z.string().optional(),
  pageId: z.string().optional(),
  selectedIds: z.array(z.string()).optional(),
});
export type ReviewRunMultiParams = z.infer<typeof ReviewRunMultiParamsSchema>;

export const ProposalDecisionParamsSchema = z.object({
  pageId: z.string().optional(),
  proposalId: z.string().optional(),
  ids: z.array(z.string()).optional(),
  targetLayerId: z.string().optional(),
});
export type ProposalDecisionParams = z.infer<typeof ProposalDecisionParamsSchema>;

export const DryRunStepSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  totalSteps: z.number().int().positive(),
  title: z.string(),
  explanation: z.string(),
  nodeIds: z.array(z.string()).default([]),
  edgeIds: z.array(z.string()).default([]),
  pageId: z.string().optional(),
  color: z.string().optional(),
});
export type DryRunStep = z.infer<typeof DryRunStepSchema>;

export const DryRunStartParamsSchema = z.object({
  requestId: z.string().min(1),
  target: AgentTargetSchema,
  entryNodeId: z.string().optional(),
  scenarioPrompt: z.string().min(1),
  pageId: z.string().optional(),
});
export type DryRunStartParams = z.infer<typeof DryRunStartParamsSchema>;

export const PagesCompareParamsSchema = z.object({
  requestId: z.string().min(1),
  target: AgentTargetSchema,
  pageIdA: z.string().min(1),
  pageIdB: z.string().min(1),
  criteria: z.string().optional(),
});
export type PagesCompareParams = z.infer<typeof PagesCompareParamsSchema>;

// ---------------------------------------------------------------------------
// Bridge -> Plugin Payloads
// ---------------------------------------------------------------------------

export const CanvasGetSnapshotResultSchema = z.object({
  xml: z.string().min(1),
  activePageId: z.string().optional(),
  selectedIds: z.array(z.string()).default([]),
  revision: z.number().int().nonnegative(),
  snapshot: CanvasSnapshotSchema.optional(),
});
export type CanvasGetSnapshotResult = z.infer<typeof CanvasGetSnapshotResultSchema>;

export const CanvasApplyPatchParamsSchema = z.object({
  patch: GraphPatchSchema,
  /** Optional pre-computed XML after applying `patch` on the Bridge side. */
  resultingXml: z.string().optional(),
  revision: z.number().int().nonnegative().optional(),
  /** Highlight newly created ids on the canvas after applying the patch. */
  highlightCreated: z.boolean().default(true),
});
export type CanvasApplyPatchParams = z.infer<typeof CanvasApplyPatchParamsSchema>;

export const CanvasHighlightParamsSchema = z.object({
  stepIndex: z.number().int().nonnegative().optional(),
  totalSteps: z.number().int().positive().optional(),
  nodeIds: z.array(z.string()).default([]),
  edgeIds: z.array(z.string()).default([]),
  pageId: z.string().optional(),
  title: z.string().optional(),
  explanation: z.string().optional(),
  color: z.string().default('#f59e0b'),
  clearPrevious: z.boolean().default(true),
  durationMs: z.number().int().positive().optional(),
});
export type CanvasHighlightParams = z.infer<typeof CanvasHighlightParamsSchema>;

export const CanvasSelectParamsSchema = z.object({
  ids: z.array(z.string()),
  pageId: z.string().optional(),
  center: z.boolean().default(true),
});
export type CanvasSelectParams = z.infer<typeof CanvasSelectParamsSchema>;

export const CanvasSetLayerVisibilityParamsSchema = z.object({
  layerId: z.string().min(1),
  visible: z.boolean(),
  pageId: z.string().optional(),
});
export type CanvasSetLayerVisibilityParams = z.infer<typeof CanvasSetLayerVisibilityParamsSchema>;

/** Image formats a Draw.io frontend can render for the Bridge (`canvas.export`). */
export const CanvasExportFormatSchema = z.enum(['png', 'svg']);
export type CanvasExportFormat = z.infer<typeof CanvasExportFormatSchema>;

export const CANVAS_EXPORT_MIME_TYPES = {
  png: 'image/png',
  svg: 'image/svg+xml',
} as const satisfies Record<CanvasExportFormat, string>;

/**
 * Bridge -> Plugin request (`canvas.export`): render one page with the real Draw.io
 * engine. Sent to a single connected frontend as a JSON-RPC request; the frontend
 * answers with `CanvasExportResultSchema`, or with a JSON-RPC error when it cannot
 * render exactly that page (editor not ready, unknown page, or the page is not the
 * active one for a format Draw.io can only render from the active page).
 */
export const CanvasExportParamsSchema = z.object({
  pageId: z.string().min(1),
  format: CanvasExportFormatSchema.default('png'),
});
export type CanvasExportParams = z.infer<typeof CanvasExportParamsSchema>;

/**
 * Reply to `canvas.export`. `pageId` is the page the frontend confirmed it rendered;
 * `data` is plain base64 (no `data:<mime>;base64,` prefix).
 */
export const CanvasExportResultSchema = z
  .object({
    pageId: z.string().min(1),
    format: CanvasExportFormatSchema,
    mimeType: z.enum(['image/png', 'image/svg+xml']),
    data: z
      .string()
      .min(1)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'data must be plain base64 without a data: URL prefix'),
  })
  .refine((value) => value.mimeType === CANVAS_EXPORT_MIME_TYPES[value.format], {
    message: 'mimeType does not match format',
    path: ['mimeType'],
  });
export type CanvasExportResult = z.infer<typeof CanvasExportResultSchema>;

export const ChatDeltaEventSchema = z.object({
  requestId: z.string().min(1),
  threadId: z.string().optional(),
  delta: z.string(),
  agent: z.string().optional(),
});
export type ChatDeltaEvent = z.infer<typeof ChatDeltaEventSchema>;

export const ChatCompleteEventSchema = z.object({
  requestId: z.string().min(1),
  threadId: z.string().optional(),
  annotationId: z.string().optional(),
  annotationIds: z.array(z.string().min(1)).max(50).optional(),
  text: z.string(),
  agent: z.string().optional(),
  model: z.string().optional(),
  detectedAction: DetectedActionSchema.optional(),
  patch: GraphPatchSchema.optional(),
  dryRunSteps: z.array(DryRunStepSchema).optional(),
  conversationId: z.string().optional(),
  selectionContext: SelectionContextSchema.optional(),
});
export type ChatCompleteEvent = z.infer<typeof ChatCompleteEventSchema>;

export const ChatErrorEventSchema = z.object({
  requestId: z.string().min(1),
  annotationId: z.string().optional(),
  annotationIds: z.array(z.string().min(1)).max(50).optional(),
  code: z.string(),
  message: z.string(),
  agent: z.string().optional(),
});
export type ChatErrorEvent = z.infer<typeof ChatErrorEventSchema>;

export const ReviewProgressEventSchema = z.object({
  requestId: z.string().min(1),
  agent: z.string(),
  status: z.enum(['queued', 'running', 'done', 'error']),
  layerId: z.string().optional(),
  noteCount: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
});
export type ReviewProgressEvent = z.infer<typeof ReviewProgressEventSchema>;

export const BridgeStatusEventSchema = z.object({
  connectedClients: z.number().int().nonnegative(),
  activeRevision: z.number().int().nonnegative(),
  providers: z.array(ProviderInfoSchema),
  mcpConnected: z.boolean().default(false),
});
export type BridgeStatusEvent = z.infer<typeof BridgeStatusEventSchema>;

export const SettingsUpdatedEventSchema = z.object({ settings: QbotdrawSettingsSchema });
export type SettingsUpdatedEvent = z.infer<typeof SettingsUpdatedEventSchema>;

export const DesignContextUpdatedEventSchema = z.object({ context: DesignContextDocumentSchema });
export type DesignContextUpdatedEvent = z.infer<typeof DesignContextUpdatedEventSchema>;

export const QbotApprovalRequestEventSchema = z.object({
  toolCallId: z.string().min(1),
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  toolName: z.string().min(1),
  summary: z.string().optional(),
  argumentsPreview: z.unknown().optional(),
});
export type QbotApprovalRequestEvent = z.infer<typeof QbotApprovalRequestEventSchema>;

export const QbotApprovalDecisionParamsSchema = z.object({
  toolCallId: z.string().min(1),
  decision: z.enum(['approve', 'deny']),
  remember: z.boolean().optional(),
  reason: z.string().optional(),
});
export type QbotApprovalDecisionParams = z.infer<typeof QbotApprovalDecisionParamsSchema>;

/**
 * Canonical JSON-RPC method names shared by Plugin, Bridge, and tests.
 */
export const RPC_METHODS = {
  // Handshake
  HELLO: 'session.hello',
  PROVIDERS_LIST: 'providers.list',

  // Plugin -> Bridge
  CANVAS_SYNC: 'canvas.sync',
  CANVAS_SELECTION_CHANGED: 'canvas.selection_changed',
  CHAT_SEND: 'chat.send',
  REVIEW_RUN_MULTI: 'review.run_multi',
  PROPOSAL_ACCEPT: 'proposal.accept',
  PROPOSAL_REJECT: 'proposal.reject',
  DRYRUN_START: 'dryrun.start',
  DRYRUN_STOP: 'dryrun.stop',
  PAGES_COMPARE: 'pages.compare',
  QBOT_APPROVAL_DECIDE: 'qbot.approval_decide',

  // Bridge -> Plugin
  CANVAS_GET_SNAPSHOT: 'canvas.get_snapshot',
  CANVAS_APPLY_PATCH: 'canvas.apply_patch',
  CANVAS_HIGHLIGHT: 'canvas.highlight',
  CANVAS_SELECT: 'canvas.select',
  CANVAS_SET_LAYER_VISIBILITY: 'canvas.set_layer_visibility',
  /** Request answered by one frontend with a real Draw.io render of a page. */
  CANVAS_EXPORT: 'canvas.export',

  // Server -> Client Notifications
  CANVAS_CONFLICT: 'canvas.conflict',
  CHAT_DELTA: 'chat.delta',
  CHAT_COMPLETE: 'chat.complete',
  CHAT_ERROR: 'chat.error',
  REVIEW_PROGRESS: 'review.progress',
  BRIDGE_STATUS: 'bridge.status',
  SETTINGS_UPDATED: 'settings.updated',
  DESIGN_CONTEXT_UPDATED: 'context.updated',
  QBOT_APPROVAL_REQUESTED: 'qbot.approval_requested',
} as const;

export type RpcMethod = (typeof RPC_METHODS)[keyof typeof RPC_METHODS];

// ---------------------------------------------------------------------------
// Envelope Builder Helpers
// ---------------------------------------------------------------------------

export function makeRpcRequest<T>(
  id: RpcId,
  method: string,
  params?: T,
): RpcRequestEnvelope {
  return params === undefined
    ? { jsonrpc: '2.0', id, method }
    : { jsonrpc: '2.0', id, method, params };
}

export function makeRpcNotification<T>(
  method: string,
  params?: T,
): RpcNotificationEnvelope {
  return params === undefined
    ? { jsonrpc: '2.0', method }
    : { jsonrpc: '2.0', method, params };
}

export function makeRpcResult<T>(id: RpcId, result: T): RpcResponseEnvelope {
  return { jsonrpc: '2.0', id, result };
}

export function makeRpcError(
  id: RpcId,
  code: number,
  message: string,
  data?: unknown,
): RpcResponseEnvelope {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}
