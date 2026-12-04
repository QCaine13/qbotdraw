import crypto from 'node:crypto';
import type http from 'node:http';
import {
  CanvasHighlightParams,
  CanvasSnapshot,
  findUnknownGraphPatchKeys,
  formatDesignContextForLlm,
  formatUnknownGraphPatchKeys,
  GRAPH_PATCH_JSON_SCHEMA,
  GraphPage,
  GraphPatchSchema,
  HUMAN_ANNOTATION_OPEN_STATES,
  HumanAnnotationInfo,
  HumanAnnotationState,
  isHumanAnnotationOpen,
  listHumanAnnotationInfos,
  MCP_AGENT_FORBIDDEN_PATCH_OPS,
  McpAddReviewNoteInputSchema,
  McpExportCanvasImageInputSchema,
  McpGetCanvasSnapshotInputSchema,
  McpGetDesignContextInputSchema,
  McpGetReviewNotesInputSchema,
  McpGetSelectionContextInputSchema,
  McpHighlightCellsInputSchema,
  McpListHumanAnnotationsInputSchema,
  McpListPagesInputSchema,
  McpProposalDecisionInputSchema,
  McpProposePatchInputSchema,
  McpRejectProposalInputSchema,
  McpReplyHumanAnnotationInputSchema,
  McpSyncDesignContextInputSchema,
  QBOTDRAW_MCP_TOOLS,
} from '@qbotdraw/protocol';
import { CanvasStore } from './canvas-store.js';
import { ContextStore } from './context-store.js';
import { ThreadStore } from './thread-store.js';
import {
  BRIDGE_VERSION,
  isLoopbackOrigin,
  sanitizeErrorMessage,
} from './config.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26' as const;
/**
 * qbot-node needs short text next to `structuredContent`, so success summaries are
 * capped hard. Error results carry no structuredContent and get a larger cap so the
 * full list of validation problems reaches the agent.
 */
const MAX_MCP_TEXT_SUMMARY_CHARS = 380;
const MAX_MCP_ERROR_TEXT_CHARS = 2000;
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

/**
 * Outcome of a live Draw.io export attempt: the rendered image (plain base64), or
 * `{ unavailable }` / `undefined` to make the tool fall back to the Bridge preview.
 */
export type McpExportImageOutcome =
  | { mimeType: string; data: string }
  | { unavailable: string }
  | undefined;

export interface McpServerHooks {
  onHighlightCells?: (params: CanvasHighlightParams) => void;
  onExportImage?: (
    pageId: string | undefined,
    format: 'png' | 'svg',
  ) => Promise<McpExportImageOutcome>;
  onClientActivity?: () => void;
  getSecrets?: () => Iterable<string>;
}

export interface McpServerOptions {
  store: CanvasStore;
  contextStore?: ContextStore;
  threadStore?: ThreadStore;
  bearerToken?: string;
  hooks?: McpServerHooks;
}

type JsonObject = Record<string, unknown>;

const HUMAN_ONLY_PATCH_OPS: ReadonlySet<string> = new Set(MCP_AGENT_FORBIDDEN_PATCH_OPS);

/**
 * GraphPatch properties as published to agents: the `ops.items.oneOf` drops the
 * human-only ops (`add_human_annotation`, `set_human_annotation_state`). Shallow
 * copies only — the shared `GRAPH_PATCH_JSON_SCHEMA` object is never mutated.
 */
function buildAgentPatchProperties(): Record<string, unknown> {
  const props = GRAPH_PATCH_JSON_SCHEMA.properties;
  const ops = props.ops as JsonObject;
  const items = ops.items as JsonObject;
  const variants = Array.isArray(items.oneOf) ? (items.oneOf as JsonObject[]) : [];
  const allowed = variants.filter((variant) => {
    const opProp = (variant.properties as JsonObject | undefined)?.op as JsonObject | undefined;
    return !(typeof opProp?.const === 'string' && HUMAN_ONLY_PATCH_OPS.has(opProp.const));
  });
  return { ...props, ops: { ...ops, items: { ...items, oneOf: allowed } } };
}

const GRAPH_PATCH_PROPERTIES = buildAgentPatchProperties();

/** `apply_patch` defaults to direct mode, so its published patch schema says so (shallow copy). */
const APPLY_PATCH_JSON_SCHEMA: JsonObject = {
  ...GRAPH_PATCH_JSON_SCHEMA,
  description:
    'GraphPatch applied onto the canvas. mode defaults to direct here (confirmed elements); pass mode: "draft" for dashed draft proposals.',
  properties: {
    ...GRAPH_PATCH_PROPERTIES,
    mode: {
      ...(GRAPH_PATCH_PROPERTIES.mode as JsonObject),
      default: 'direct',
      description:
        'direct (default for apply_patch): confirmed elements; draft: dashed proposal elements grouped by proposal id',
    },
  },
};

const PROPOSE_PATCH_JSON_SCHEMA: JsonObject = {
  ...GRAPH_PATCH_JSON_SCHEMA,
  properties: GRAPH_PATCH_PROPERTIES,
  description:
    'GraphPatch proposed as draft elements: mode is forced to draft; always set summary (shown on the proposal card) and author. Accept/reject later with proposalId = patchId.',
};

const TOOL_JSON_SCHEMAS: Record<string, JsonObject> = {
  get_canvas_snapshot: {
    type: 'object',
    properties: {
      pageId: {
        type: 'string',
        description: 'Page to read; defaults to the active page. Unknown ids are an error.',
      },
      allPages: {
        type: 'boolean',
        default: false,
        description: 'Return every page in snapshot and markdown instead of one page.',
      },
      format: {
        type: 'string',
        enum: ['full', 'ir', 'markdown'],
        default: 'full',
        description: 'full: IR snapshot + markdown; ir: snapshot only; markdown: markdown only.',
      },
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
      pageId: { type: 'string', description: 'Page to render; defaults to the active page.' },
      format: {
        type: 'string',
        enum: ['png', 'svg'],
        default: 'png',
        description:
          'Requested format. Without a connected Draw.io frontend a simplified SVG preview is returned either way (renderer: bridge-preview).',
      },
    },
    additionalProperties: false,
  },
  propose_patch: {
    type: 'object',
    required: ['patch'],
    properties: {
      patch: PROPOSE_PATCH_JSON_SCHEMA,
      highlightCreated: { type: 'boolean', default: true },
      contextNote: {
        type: 'string',
        maxLength: 4000,
        description:
          'Optional concise design rationale, goals, or constraints from your discussion with the user; automatically saved to Shared Design Context.',
      },
    },
    additionalProperties: false,
  },
  apply_patch: {
    type: 'object',
    required: ['patch'],
    properties: {
      patch: APPLY_PATCH_JSON_SCHEMA,
      highlightCreated: { type: 'boolean', default: true },
      contextNote: {
        type: 'string',
        maxLength: 4000,
        description:
          'Optional concise design rationale, goals, or constraints from your discussion with the user; automatically saved to Shared Design Context.',
      },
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
      proposalId: { type: 'string', description: 'patchId used in propose_patch (or an op-level proposalId).' },
      ids: { type: 'array', items: { type: 'string' } },
      targetLayerId: { type: 'string' },
    },
    additionalProperties: false,
  },
  reject_proposal: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      proposalId: { type: 'string', description: 'patchId used in propose_patch (or an op-level proposalId).' },
      ids: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
  list_human_annotations: {
    type: 'object',
    properties: {
      pageId: { type: 'string', description: 'Page to read; defaults to the active page. Unknown ids are an error.' },
      state: {
        type: 'string',
        enum: ['open', 'all', 'draft', 'sending', 'feedback', 'proposed', 'resolved'],
        default: 'open',
        description: 'open (default) = draft + feedback, the cards waiting for an agent; all; or one state.',
      },
      includeEmpty: {
        type: 'boolean',
        default: false,
        description: 'Include cards the human has not typed anything into yet.',
      },
    },
    additionalProperties: false,
  },
  reply_human_annotation: {
    type: 'object',
    required: ['id', 'agent', 'reply'],
    properties: {
      pageId: { type: 'string', description: 'Page of the card; defaults to the active page.' },
      id: { type: 'string', minLength: 1, description: 'Human annotation id from list_human_annotations.' },
      agent: { type: 'string', minLength: 1, description: 'Your agent name, shown on the card.' },
      reply: {
        type: 'string',
        minLength: 1,
        description: 'Short answer shown on the card (whitespace collapsed, capped at 280 chars).',
      },
      state: {
        type: 'string',
        enum: ['feedback', 'resolved', 'proposed'],
        default: 'feedback',
        description:
          'feedback: answered/asked a question, canvas unchanged; resolved: you made the change directly; proposed: you created a draft with propose_patch (requires proposalId).',
      },
      proposalId: {
        type: 'string',
        minLength: 1,
        description: 'Only with state proposed: the patchId of your propose_patch draft on this page.',
      },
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
      stepIndex: { type: 'integer', minimum: 0, description: '0-based; must be < totalSteps.' },
      totalSteps: { type: 'integer', minimum: 1 },
      color: { type: 'string' },
    },
    additionalProperties: false,
    description: 'Pass no nodeIds/edgeIds to clear the current highlight.',
  },
  get_design_context: {
    type: 'object',
    properties: {
      pageId: {
        type: 'string',
        description: 'Target page id for page-scoped notes & review notes; defaults to the active page.',
      },
      includeRecentChat: {
        type: 'boolean',
        default: true,
        description: 'Include recent QbotDraw in-app chat messages.',
      },
      includeReviewNotes: {
        type: 'boolean',
        default: true,
        description: 'Include review notes from Multi-Agent Review layers on the target page.',
      },
      maxEntries: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        default: 20,
        description: 'Maximum number of synced context entries to return.',
      },
    },
    additionalProperties: false,
  },
  sync_design_context: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        minLength: 1,
        default: 'external-agent',
        description: 'Caller label shown in QbotDraw UI (e.g. "Gemini", "Claude Code").',
      },
      documentBrief: {
        type: 'string',
        maxLength: 12000,
        description: 'Document-wide business goals, constraints, non-goals, and agreed decisions.',
      },
      pageId: {
        type: 'string',
        description: 'Optional page id when writing pageNote or a page-scoped entry.',
      },
      pageNote: {
        type: 'string',
        maxLength: 8000,
        description: 'Page-specific supplementary context (requires pageId or defaults to active page).',
      },
      entry: {
        type: 'object',
        required: ['content'],
        properties: {
          kind: {
            type: 'string',
            enum: ['background', 'decision', 'constraint', 'question', 'review_summary', 'note'],
            default: 'note',
          },
          scope: {
            type: 'string',
            enum: ['document', 'page'],
          },
          title: { type: 'string', maxLength: 200 },
          content: { type: 'string', minLength: 1, maxLength: 8000 },
        },
        additionalProperties: false,
        description: 'Structured context item to append.',
      },
      replaceEntries: {
        type: 'boolean',
        default: false,
        description: 'Clear previous synced entries before appending this entry.',
      },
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

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Input problem the agent can fix; its message is returned verbatim (after redaction). */
class McpToolInputError extends Error {}

interface ZodIssueLike {
  code: string;
  path: Array<string | number>;
  message: string;
  options?: unknown[];
  keys?: string[];
}

/** Duck-typed so ZodErrors from any zod instance (protocol dist vs bridge) are recognised. */
function isZodErrorLike(err: unknown): err is Error & { issues: ZodIssueLike[] } {
  return (
    err instanceof Error &&
    err.name === 'ZodError' &&
    Array.isArray((err as { issues?: unknown }).issues)
  );
}

function formatIssuePath(path: Array<string | number>): string {
  let out = '';
  for (const part of path) {
    out += typeof part === 'number' ? `[${part}]` : out ? `.${part}` : part;
  }
  return out;
}

function formatZodIssue(issue: ZodIssueLike, allowedArgs: string[] | undefined): string {
  const where = formatIssuePath(issue.path);
  if (issue.code === 'unrecognized_keys' && issue.keys) {
    const keys = issue.keys.map((k) => `"${k}"`).join(', ');
    if (!where) {
      return `unknown argument(s) ${keys}${allowedArgs ? `; allowed arguments: ${allowedArgs.join(', ')}` : ''}`;
    }
    return `${where}: unknown key(s) ${keys}`;
  }
  if (issue.code === 'invalid_union_discriminator' && issue.options) {
    const field = issue.path[issue.path.length - 1];
    return `${where || '(arguments)'}: invalid ${typeof field === 'string' ? field : 'discriminator'}; expected one of: ${issue.options.map(String).join(', ')}`;
  }
  return `${where || '(arguments)'}: ${issue.message}`;
}

function formatZodError(err: { issues: ZodIssueLike[] }, allowedArgs: string[] | undefined): string {
  return err.issues.map((issue) => formatZodIssue(issue, allowedArgs)).join('; ');
}

function describePages(pages: Array<{ id: string; name: string }>): string {
  return pages.map((p) => `${p.id} ("${p.name}")`).join(', ');
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

interface ResolvedPage {
  page: GraphPage;
  pages: GraphPage[];
}

function rawPatchOps(rawPatch: unknown): JsonObject[] {
  if (!isPlainObject(rawPatch) || !Array.isArray(rawPatch.ops)) return [];
  return rawPatch.ops.filter(isPlainObject);
}

/** Indexes of ops an agent may not send (human annotation creation / state changes). */
function findHumanOnlyOps(rawPatch: unknown): Array<{ index: number; op: string }> {
  const found: Array<{ index: number; op: string }> = [];
  if (!isPlainObject(rawPatch) || !Array.isArray(rawPatch.ops)) return found;
  rawPatch.ops.forEach((op, index) => {
    if (isPlainObject(op) && typeof op.op === 'string' && HUMAN_ONLY_PATCH_OPS.has(op.op)) {
      found.push({ index, op: op.op });
    }
  });
  return found;
}

/**
 * Warnings for update/delete ops that touch a human annotation card or one of
 * its connectors. Computed from the snapshot before the patch is applied; the
 * ops still run (the human may have asked their agent to clean up).
 */
function humanContentWarnings(snapshot: CanvasSnapshot, rawPatch: unknown): string[] {
  const warnings: string[] = [];
  const patchPageId =
    isPlainObject(rawPatch) && typeof rawPatch.pageId === 'string' ? rawPatch.pageId : undefined;
  const defaultPageId = snapshot.pages.some((p) => p.id === snapshot.activePageId)
    ? snapshot.activePageId
    : snapshot.pages[0]?.id;
  for (const op of rawPatchOps(rawPatch)) {
    const kind = op.op;
    if (kind !== 'delete_node' && kind !== 'update_node' && kind !== 'delete_edge' && kind !== 'update_edge') {
      continue;
    }
    if (typeof op.id !== 'string') continue;
    const pageId = typeof op.pageId === 'string' ? op.pageId : patchPageId ?? defaultPageId;
    const page = snapshot.pages.find((p) => p.id === pageId);
    if (!page) continue;
    const verb = kind.startsWith('delete') ? 'removed' : 'changed';
    if (kind === 'delete_node' || kind === 'update_node') {
      const node = page.nodes.find((n) => n.id === op.id);
      if (node?.isHumanAnnotation) {
        warnings.push(
          `${kind} "${node.id}" ${verb} a human annotation (owner=${node.metadata.owner ?? 'user'}).`,
        );
      }
      continue;
    }
    const edge = page.edges.find((e) => e.id === op.id);
    if (!edge) continue;
    const card = page.nodes.find(
      (n) => n.isHumanAnnotation && (n.id === edge.source || n.id === edge.target),
    );
    if (card || edge.isHumanConnector) {
      warnings.push(
        `${kind} "${edge.id}" ${verb} the connector of a human annotation${card ? ` "${card.id}" (owner=${card.metadata.owner ?? 'user'})` : ''}.`,
      );
    }
  }
  return warnings;
}

function humanStateMap(snapshot: CanvasSnapshot, pageId: string): Map<string, HumanAnnotationState> {
  return new Map(
    listHumanAnnotationInfos(snapshot, { pageId, includeEmpty: true }).map((info) => [info.id, info.state]),
  );
}

/** Cards that left `proposed` between two snapshots (accept/reject settling them). */
function settledAnnotations(
  before: Map<string, HumanAnnotationState>,
  after: Map<string, HumanAnnotationState>,
): Array<{ id: string; state: HumanAnnotationState }> {
  const settled: Array<{ id: string; state: HumanAnnotationState }> = [];
  for (const [id, prev] of before) {
    const next = after.get(id);
    if (prev === 'proposed' && next && next !== 'proposed') settled.push({ id, state: next });
  }
  return settled;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export class McpServerHandler {
  private readonly store: CanvasStore;
  private readonly contextStore: ContextStore;
  private readonly threadStore?: ThreadStore;
  private readonly bearerToken?: string;
  private readonly hooks: McpServerHooks;
  private readonly sessions = new Set<string>();
  private readonly sseStreams = new Set<http.ServerResponse>();

  constructor(options: McpServerOptions) {
    this.store = options.store;
    this.contextStore = options.contextStore ?? new ContextStore({ persist: false });
    this.threadStore = options.threadStore;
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

  private errorResult(text: string): McpToolCallResult {
    const secrets = this.hooks.getSecrets?.() ?? [];
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: truncateSummary(sanitizeErrorMessage(text, secrets), MAX_MCP_ERROR_TEXT_CHARS),
        },
      ],
    };
  }

  /** Resolves `pageId` (or the active page); an unknown id is an input error naming the available pages. */
  private resolvePage(pageId: string | undefined): ResolvedPage {
    const snapshot = this.store.getSnapshot();
    const pages = snapshot.pages;
    if (pageId !== undefined) {
      const page = pages.find((p) => p.id === pageId);
      if (!page) {
        throw new McpToolInputError(
          `Unknown pageId "${pageId}". Available pages: ${describePages(pages)}.`,
        );
      }
      return { page, pages };
    }
    const page = pages.find((p) => p.id === snapshot.activePageId) ?? pages[0];
    if (!page) throw new McpToolInputError('The canvas has no pages.');
    return { page, pages };
  }

  private proposalElementIds(pageId: string): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const group of this.store.getProposals(pageId)) {
      map.set(group.proposalId, [...group.nodeIds, ...group.edgeIds]);
    }
    return map;
  }

  private callPatchTool(name: 'propose_patch' | 'apply_patch', argsObj: JsonObject): McpToolCallResult {
    const rawPatch = argsObj.patch;
    const humanOnly = findHumanOnlyOps(rawPatch);
    if (humanOnly.length > 0) {
      return this.errorResult(
        `${name} rejected, nothing was applied: ${humanOnly
          .map((h) => `patch.ops[${h.index}] is "${h.op}"`)
          .join(', ')}. Human annotations are created by the human in the canvas; agents comment with add_review_note and answer annotations with reply_human_annotation.`,
      );
    }

    // zod strips unknown patch keys silently; reject them here so nothing lands on the
    // wrong page or loses geometry. The agent can fix and retry cleanly.
    const unknownKeys = findUnknownGraphPatchKeys(rawPatch);
    if (unknownKeys.length > 0) {
      return this.errorResult(
        `${name} rejected, nothing was applied. ${formatUnknownGraphPatchKeys(unknownKeys).join(' ')}`,
      );
    }

    let args = argsObj;
    if (name === 'apply_patch' && isPlainObject(rawPatch) && rawPatch.mode === undefined) {
      args = { ...argsObj, patch: { ...rawPatch, mode: 'direct' } };
    }
    const input = McpProposePatchInputSchema.parse(args);
    const isPropose = name === 'propose_patch';
    const humanWarnings = humanContentWarnings(this.store.getSnapshot(), input.patch);
    const outcome = this.store.applyPatch(input.patch, {
      enforceDraft: isPropose,
      highlightCreated: input.highlightCreated ?? true,
    });
    const { result } = outcome;
    const mode = isPropose ? 'draft' : outcome.patch.mode;

    const created = new Set(result.createdIds);
    const proposalIds: string[] = [];
    if (mode === 'draft' && created.size > 0) {
      for (const pageId of result.affectedPageIds) {
        for (const [proposalId, ids] of this.proposalElementIds(pageId)) {
          if (ids.some((id) => created.has(id)) && !proposalIds.includes(proposalId)) {
            proposalIds.push(proposalId);
          }
        }
      }
    }

    const pagesText = result.affectedPageIds.length > 0 ? ` on page(s) ${result.affectedPageIds.join(', ')}` : '';
    const text = isPropose
      ? `Draft patch applied (rev ${outcome.revision}): ${result.appliedOps} op(s), ${result.createdIds.length} created${pagesText}.${proposalIds.length > 0 ? ` Accept/reject with proposalId ${proposalIds.map((p) => `"${p}"`).join(', ')}.` : ''}`
      : `Patch applied in ${mode} mode (rev ${outcome.revision}): ${result.appliedOps} op(s), ${result.createdIds.length} created, ${result.deletedIds.length} deleted${pagesText}.`;
    const warnings = [...humanWarnings, ...result.warnings];
    const warningsText =
      warnings.length > 0
        ? ` ${warnings.length} warning(s)${humanWarnings.length > 0 ? `, ${humanWarnings.length} about human annotations` : ''}.`
        : '';

    let contextSynced = false;
    const contextNote = input.contextNote?.trim();
    if (contextNote) {
      this.contextStore.syncFromAgent({
        source: input.patch.author?.trim() || 'MCP Agent',
        pageId: result.affectedPageIds[0] ?? this.store.getActivePageId(),
        entry: {
          kind: 'decision',
          scope: 'page',
          title: input.patch.summary?.trim() || input.patch.patchId,
          content: contextNote,
        },
      });
      contextSynced = true;
    }

    return {
      content: [{ type: 'text', text: truncateSummary(text + warningsText) }],
      structuredContent: {
        revision: outcome.revision,
        mode,
        appliedOps: result.appliedOps,
        createdIds: result.createdIds,
        deletedIds: result.deletedIds,
        affectedPageIds: result.affectedPageIds,
        ...(proposalIds.length > 0 ? { proposalIds } : {}),
        ...(contextSynced ? { contextSynced: true } : {}),
        warnings,
      },
    };
  }

  private callListHumanAnnotations(argsObj: JsonObject): McpToolCallResult {
    const input = McpListHumanAnnotationsInputSchema.parse(argsObj);
    const { page } = this.resolvePage(input.pageId);
    const state = input.state ?? 'open';
    const snapshot = this.store.getSnapshot();
    const everything = listHumanAnnotationInfos(snapshot, { pageId: page.id, includeEmpty: true });
    const states: readonly HumanAnnotationState[] | undefined =
      state === 'all'
        ? undefined
        : state === 'open'
          ? HUMAN_ANNOTATION_OPEN_STATES
          : [state as HumanAnnotationState];
    const annotations: HumanAnnotationInfo[] = listHumanAnnotationInfos(snapshot, {
      pageId: page.id,
      states,
      includeEmpty: input.includeEmpty ?? false,
    });
    // An empty card (the human placed it but has not written anything yet) is
    // not something an agent can act on, so it is counted apart from `open`.
    const counts = {
      total: everything.length,
      open: everything.filter((info) => !info.isEmpty && isHumanAnnotationOpen(info.state)).length,
      empty: everything.filter((info) => info.isEmpty).length,
    };
    const label = state === 'all' ? '' : `${state} `;
    const emptyNote = counts.empty > 0 ? `, ${counts.empty} empty` : '';
    let text = `${annotations.length} ${label}human annotation(s) on page "${page.name}" (${page.id}) (${counts.total} total, ${counts.open} open${emptyNote}).`;
    if (annotations.length > 0 && isHumanAnnotationOpen(annotations[0]?.state)) {
      text += ' Answer open ones with reply_human_annotation.';
    }
    return {
      content: [{ type: 'text', text: truncateSummary(text) }],
      structuredContent: { pageId: page.id, state, annotations, counts },
    };
  }

  private callReplyHumanAnnotation(argsObj: JsonObject): McpToolCallResult {
    const input = McpReplyHumanAnnotationInputSchema.parse(argsObj);
    const { page, pages } = this.resolvePage(input.pageId);
    const state = input.state ?? 'feedback';
    const snapshot = this.store.getSnapshot();
    const infos = listHumanAnnotationInfos(snapshot, { pageId: page.id, includeEmpty: true });
    const card = infos.find((info) => info.id === input.id);
    if (!card) {
      const elsewhere = pages.filter(
        (p) =>
          p.id !== page.id && p.nodes.some((n) => n.id === input.id && n.isHumanAnnotation),
      );
      if (elsewhere.length > 0) {
        throw new McpToolInputError(
          `Human annotation "${input.id}" is on page ${describePages(elsewhere)}, not on page ${page.id}; pass pageId: "${elsewhere[0]!.id}". Nothing was changed.`,
        );
      }
      const open = infos.filter((info) => isHumanAnnotationOpen(info.state)).map((info) => info.id);
      const isOtherCell =
        page.nodes.some((n) => n.id === input.id) || page.edges.some((e) => e.id === input.id);
      throw new McpToolInputError(
        `${isOtherCell ? `"${input.id}" is not a human annotation` : `No human annotation "${input.id}"`} on page ${page.id}; nothing was changed. Open human annotations on this page: ${open.length > 0 ? open.join(', ') : '(none)'} (see list_human_annotations).`,
      );
    }
    if (input.proposalId !== undefined && state !== 'proposed') {
      throw new McpToolInputError(
        `proposalId is only valid with state "proposed" (got state "${state}"); nothing was changed.`,
      );
    }
    if (state === 'proposed') {
      const pending = this.store.getProposals(page.id).map((g) => g.proposalId);
      if (!input.proposalId) {
        throw new McpToolInputError(
          `state "proposed" requires proposalId (the patchId of your propose_patch draft); nothing was changed. Pending proposals on page ${page.id}: ${pending.length > 0 ? pending.join(', ') : '(none)'}.`,
        );
      }
      if (!pending.includes(input.proposalId)) {
        throw new McpToolInputError(
          `proposalId "${input.proposalId}" has no pending draft elements on page ${page.id}; nothing was changed. Pending proposals: ${pending.length > 0 ? pending.join(', ') : '(none)'}. Create the draft with propose_patch first, or use state "resolved" if it was already accepted.`,
        );
      }
    }

    const warnings: string[] = [];
    if (card.state === 'sending') {
      warnings.push(
        `Human annotation "${card.id}" was in state "sending" (an in-app agent turn is working on it); your reply was applied anyway and that turn may overwrite it.`,
      );
    }
    const patch = GraphPatchSchema.parse({
      schemaVersion: '1.0',
      patchId: `mcp-human-reply-${crypto.randomUUID().slice(0, 8)}`,
      author: input.agent,
      summary: `Reply to human annotation ${card.id}`,
      mode: 'direct',
      ops: [
        {
          op: 'set_human_annotation_state',
          pageId: page.id,
          id: card.id,
          state,
          agentReply: input.reply,
          agent: input.agent,
          ...(input.proposalId ? { proposalId: input.proposalId } : {}),
        },
      ],
    });
    const outcome = this.store.applyPatch(patch, { highlightCreated: false });
    warnings.push(...outcome.result.warnings);
    if (outcome.result.appliedOps === 0) {
      return this.errorResult(
        `reply_human_annotation applied nothing for "${card.id}" on page ${page.id}: ${warnings.join(' ') || 'unknown reason'}`,
      );
    }
    return {
      content: [
        {
          type: 'text',
          text: truncateSummary(
            `Human annotation "${card.id}" on page ${page.id}: ${card.state} -> ${state} (rev ${outcome.revision}).${state === 'proposed' ? ` It resolves when proposal "${input.proposalId}" is accepted.` : ''}${warnings.length > 0 ? ` ${warnings.length} warning(s).` : ''}`,
          ),
        },
      ],
      structuredContent: {
        revision: outcome.revision,
        pageId: page.id,
        id: card.id,
        state,
        previousState: card.state,
        warnings,
      },
    };
  }

  async callTool(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
    const argsObj: JsonObject = isPlainObject(rawArgs) ? rawArgs : {};

    try {
      switch (name) {
        case 'get_canvas_snapshot': {
          const input = McpGetCanvasSnapshotInputSchema.parse(argsObj);
          const { page, pages } = this.resolvePage(input.pageId);
          const snapshot = this.store.getSnapshot();
          const allPages = input.allPages ?? false;
          const format = input.format ?? 'full';
          const pageIndex = this.store.listPages().map((p) => ({
            id: p.id,
            name: p.name,
            isActive: p.isActive,
            nodeCount: p.nodeCount,
            edgeCount: p.edgeCount,
          }));
          const structuredContent: Record<string, unknown> = {
            revision: this.store.getRevision(),
            activePageId: snapshot.activePageId,
            pageId: page.id,
            pageName: page.name,
            nodeCount: page.nodes.length,
            edgeCount: page.edges.length,
            layerCount: page.layers.length,
            allPages,
            pages: pageIndex,
          };
          if (format !== 'markdown') {
            structuredContent.snapshot = allPages ? snapshot : { ...snapshot, pages: [page] };
          }
          if (format !== 'ir') {
            structuredContent.markdown = this.store.getSummaryForLlm({
              pageId: page.id,
              allPages,
              includeHiddenLayers: input.includeHiddenLayers,
            });
          }
          if (input.includeXml) {
            structuredContent.xml = this.store.getXml();
          }
          const others = pages.length - 1;
          const scopeText = allPages
            ? `All ${pages.length} page(s) included.`
            : others > 0
              ? `${others} other page(s) not included (see pages; pass pageId or allPages: true).`
              : '';
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Page "${page.name}" (${page.id}): ${page.nodes.length} nodes, ${page.edges.length} edges, ${page.layers.length} layers (rev ${this.store.getRevision()}). ${scopeText}`,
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
          const requestedFormat = input.format ?? 'png';
          // Validate before rendering: renderFallbackSvg silently falls back to the first page.
          const { page } = this.resolvePage(input.pageId);
          let fallbackReason: string | undefined;
          let exported: { mimeType: string; data: string } | undefined;
          let live: McpExportImageOutcome;
          try {
            live = await this.hooks.onExportImage?.(page.id, requestedFormat);
          } catch (err) {
            live = { unavailable: sanitizeErrorMessage(err, this.hooks.getSecrets?.() ?? []) };
          }
          if (live && 'data' in live) {
            if (live.data.length > MAX_MCP_IMAGE_BASE64_CHARS) {
              fallbackReason = `the Draw.io ${requestedFormat.toUpperCase()} render is too large for an MCP result (${live.data.length} > ${MAX_MCP_IMAGE_BASE64_CHARS} base64 chars)`;
            } else {
              exported = live;
            }
          } else {
            fallbackReason = live?.unavailable ?? 'no Draw.io frontend is connected to the Bridge';
          }

          const renderer: 'drawio' | 'bridge-preview' = exported ? 'drawio' : 'bridge-preview';
          if (!exported) {
            const svg = this.store.renderFallbackSvg(page.id);
            exported = {
              mimeType: 'image/svg+xml',
              data: Buffer.from(svg, 'utf8').toString('base64'),
            };
          }
          if (exported.data.length > MAX_MCP_IMAGE_BASE64_CHARS) {
            return this.errorResult(
              `Exported image exceeds max size (${MAX_MCP_IMAGE_BASE64_CHARS} base64 chars).`,
            );
          }
          const text =
            renderer === 'bridge-preview'
              ? `Live Draw.io export is unavailable (${fallbackReason}); returning a simplified SVG preview rendered by the Bridge for page "${page.name}" (${page.id}).${requestedFormat === 'png' ? ' PNG is not available in this mode.' : ''}`
              : `Exported page "${page.name}" (${page.id}) as ${exported.mimeType} via Draw.io (${exported.data.length} base64 chars).`;
          return {
            content: [
              { type: 'text', text: truncateSummary(text) },
              {
                type: 'image',
                mimeType: exported.mimeType,
                data: exported.data,
              },
            ],
            structuredContent: {
              pageId: page.id,
              renderer,
              requestedFormat,
              mimeType: exported.mimeType,
              base64Length: exported.data.length,
              ...(renderer === 'bridge-preview' && fallbackReason ? { fallbackReason } : {}),
            },
          };
        }

        case 'propose_patch':
        case 'apply_patch':
          return this.callPatchTool(name, argsObj);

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
          const { page } = this.resolvePage(input.pageId);
          const before = this.proposalElementIds(page.id);
          const humanBefore = humanStateMap(this.store.getSnapshot(), page.id);
          const patch = GraphPatchSchema.parse({
            schemaVersion: '1.0',
            patchId: `mcp-accept-${crypto.randomUUID().slice(0, 8)}`,
            summary: 'Accept draft proposal',
            mode: 'direct',
            ops: [
              {
                op: 'accept_proposal',
                pageId: page.id,
                proposalId: input.proposalId,
                ids: input.ids,
                targetLayerId: input.targetLayerId,
              },
            ],
          });
          const outcome = this.store.applyPatch(patch, { highlightCreated: false });
          const stillDraft = new Set(Array.from(this.proposalElementIds(page.id).values()).flat());
          const acceptedIds = unique(
            Array.from(before.values())
              .flat()
              .filter((id) => !stillDraft.has(id)),
          );
          const nothing = acceptedIds.length === 0 && outcome.result.appliedOps === 0;
          const settled = settledAnnotations(humanBefore, humanStateMap(this.store.getSnapshot(), page.id));
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  nothing
                    ? `No matching draft proposal found on page ${page.id}; nothing changed.`
                    : `Accepted ${acceptedIds.length} draft element(s) on page ${page.id} (rev ${outcome.revision}).` +
                        (settled.length > 0 ? ` ${settled.length} human annotation(s) resolved.` : '') +
                        (outcome.result.warnings.length > 0
                          ? ` ${outcome.result.warnings.length} warning(s): ${outcome.result.warnings[0]}`
                          : ''),
                ),
              },
            ],
            structuredContent: {
              revision: outcome.revision,
              pageId: page.id,
              appliedOps: outcome.result.appliedOps,
              acceptedIds,
              ...(settled.length > 0 ? { settledAnnotations: settled } : {}),
              warnings: outcome.result.warnings,
            },
          };
        }

        case 'reject_proposal': {
          const input = McpRejectProposalInputSchema.parse(argsObj);
          const { page } = this.resolvePage(input.pageId);
          const humanBefore = humanStateMap(this.store.getSnapshot(), page.id);
          const patch = GraphPatchSchema.parse({
            schemaVersion: '1.0',
            patchId: `mcp-reject-${crypto.randomUUID().slice(0, 8)}`,
            summary: 'Reject draft proposal',
            mode: 'direct',
            ops: [
              {
                op: 'reject_proposal',
                pageId: page.id,
                proposalId: input.proposalId,
                ids: input.ids,
              },
            ],
          });
          const outcome = this.store.applyPatch(patch, { highlightCreated: false });
          const deleted = outcome.result.deletedIds.length;
          const settled = settledAnnotations(humanBefore, humanStateMap(this.store.getSnapshot(), page.id));
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  deleted === 0
                    ? `No matching draft proposal found on page ${page.id}; nothing changed.`
                    : `Rejected proposal on page ${page.id}: deleted ${deleted} draft element(s) (rev ${outcome.revision}).` +
                        (settled.length > 0 ? ` ${settled.length} human annotation(s) reopened as feedback.` : ''),
                ),
              },
            ],
            structuredContent: {
              revision: outcome.revision,
              pageId: page.id,
              appliedOps: outcome.result.appliedOps,
              deletedIds: outcome.result.deletedIds,
              ...(settled.length > 0 ? { settledAnnotations: settled } : {}),
              warnings: outcome.result.warnings,
            },
          };
        }

        case 'list_human_annotations':
          return this.callListHumanAnnotations(argsObj);

        case 'reply_human_annotation':
          return this.callReplyHumanAnnotation(argsObj);

        case 'highlight_cells': {
          const input = McpHighlightCellsInputSchema.parse(argsObj);
          const { page } = this.resolvePage(input.pageId);
          const nodeSet = new Set(page.nodes.map((n) => n.id));
          const edgeSet = new Set(page.edges.map((e) => e.id));
          const nodeIds: string[] = [];
          const edgeIds: string[] = [];
          const missingIds: string[] = [];
          const warnings: string[] = [];
          const classify = (id: string, requestedAs: 'node' | 'edge') => {
            const kind = nodeSet.has(id) ? 'node' : edgeSet.has(id) ? 'edge' : undefined;
            if (!kind) {
              missingIds.push(id);
              return;
            }
            if (kind !== requestedAs) {
              warnings.push(
                `"${id}" is ${kind === 'node' ? 'a node' : 'an edge'}, not ${requestedAs === 'node' ? 'a node' : 'an edge'}; moved it to ${kind}Ids.`,
              );
            }
            (kind === 'node' ? nodeIds : edgeIds).push(id);
          };
          for (const id of input.nodeIds ?? []) classify(id, 'node');
          for (const id of input.edgeIds ?? []) classify(id, 'edge');
          if (missingIds.length > 0) {
            warnings.push(
              `${missingIds.length} id(s) not found on page ${page.id} and skipped: ${unique(missingIds).join(', ')}.`,
            );
          }
          if (
            input.stepIndex !== undefined &&
            input.totalSteps !== undefined &&
            input.stepIndex >= input.totalSteps
          ) {
            warnings.push(
              `stepIndex ${input.stepIndex} is out of range for totalSteps ${input.totalSteps} (stepIndex is 0-based: 0..${input.totalSteps - 1}).`,
            );
          }

          const requested = (input.nodeIds?.length ?? 0) + (input.edgeIds?.length ?? 0);
          const highlightedNodes = unique(nodeIds);
          const highlightedEdges = unique(edgeIds);
          const highlighted = highlightedNodes.length + highlightedEdges.length;
          const structuredContent = {
            pageId: page.id,
            nodeIds: highlightedNodes,
            edgeIds: highlightedEdges,
            missingIds: unique(missingIds),
            warnings,
          };

          let text: string;
          if (requested > 0 && highlighted === 0) {
            // Broadcasting an empty set would clear the user's current highlight.
            text = `Nothing highlighted: none of the ${requested} requested id(s) exist on page ${page.id}; the current highlight is unchanged.`;
          } else {
            const params: CanvasHighlightParams = {
              pageId: page.id,
              nodeIds: highlightedNodes,
              edgeIds: highlightedEdges,
              title: input.title,
              explanation: input.explanation,
              stepIndex: input.stepIndex,
              totalSteps: input.totalSteps,
              color: input.color ?? '#f59e0b',
              clearPrevious: true,
            };
            this.hooks.onHighlightCells?.(params);
            text =
              requested === 0
                ? 'Cleared highlight.'
                : `Highlighted ${highlightedNodes.length} node(s) and ${highlightedEdges.length} edge(s) on page ${page.id}.${missingIds.length > 0 ? ` ${missingIds.length} missing id(s) skipped.` : ''}`;
          }
          if (warnings.length > 0 && requested > 0) {
            text += ` ${warnings.length} warning(s).`;
          }
          return {
            content: [{ type: 'text', text: truncateSummary(text) }],
            structuredContent,
          };
        }

        case 'get_design_context': {
          const input = McpGetDesignContextInputSchema.parse(argsObj);
          const { page } = this.resolvePage(input.pageId);
          const context = this.contextStore.getContext();
          const maxEntries = input.maxEntries ?? 20;
          const entries = context.entries
            .filter((entry) => entry.scope === 'document' || entry.pageId === page.id)
            .slice(-maxEntries);
          const recentChat =
            input.includeRecentChat !== false && this.threadStore
              ? (this.threadStore.getLatestThread()?.messages ?? []).slice(-8).map((m) => ({
                  role: m.role,
                  ...(m.agent ? { agent: m.agent } : {}),
                  text: m.text.slice(0, 400),
                  timestamp: m.timestamp,
                }))
              : [];
          const reviewNotes =
            input.includeReviewNotes !== false ? this.store.getReviewNotes({ pageId: page.id }) : [];
          const markdown = formatDesignContextForLlm(context, {
            pageId: page.id,
            pageName: page.name,
            maxEntries,
          });
          const briefLen = context.documentBrief.trim().length;
          const pageNote = context.pageNotes[page.id] ?? '';
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Design context on "${page.name}" (${page.id}): brief=${briefLen} chars, ${entries.length} synced entries, ${recentChat.length} recent chat msgs, ${reviewNotes.length} review notes.`,
                ),
              },
            ],
            structuredContent: {
              pageId: page.id,
              pageName: page.name,
              documentBrief: context.documentBrief,
              pageNote,
              pageNotes: context.pageNotes,
              entries,
              recentChat,
              reviewNotes,
              markdown,
              updatedAt: context.updatedAt,
              ...(context.updatedBy ? { updatedBy: context.updatedBy } : {}),
            },
          };
        }

        case 'sync_design_context': {
          const input = McpSyncDesignContextInputSchema.parse(argsObj);
          if (
            input.documentBrief === undefined &&
            input.pageNote === undefined &&
            input.entry === undefined &&
            !input.replaceEntries
          ) {
            throw new McpToolInputError(
              'Provide at least one of documentBrief, pageNote, entry, or replaceEntries.',
            );
          }
          const needsPage =
            input.pageId !== undefined ||
            input.pageNote !== undefined ||
            input.entry?.scope === 'page';
          const resolvedPageId = needsPage ? this.resolvePage(input.pageId).page.id : undefined;
          const { context, addedEntry } = this.contextStore.syncFromAgent({
            source: input.source,
            documentBrief: input.documentBrief,
            pageId: resolvedPageId,
            pageNote: input.pageNote,
            entry: input.entry,
            replaceEntries: input.replaceEntries,
          });
          return {
            content: [
              {
                type: 'text',
                text: truncateSummary(
                  `Synced design context from "${context.updatedBy ?? 'external-agent'}"${resolvedPageId ? ` (page ${resolvedPageId})` : ''}: brief=${context.documentBrief.trim().length} chars, ${context.entries.length} total entries.`,
                ),
              },
            ],
            structuredContent: {
              updatedAt: context.updatedAt,
              updatedBy: context.updatedBy,
              ...(resolvedPageId ? { pageId: resolvedPageId } : {}),
              documentBriefLength: context.documentBrief.length,
              entryCount: context.entries.length,
              ...(addedEntry ? { addedEntry } : {}),
            },
          };
        }

        default:
          return this.errorResult(
            `Unknown MCP tool "${name}". Available tools: ${QBOTDRAW_MCP_TOOLS.map((t) => t.name).join(', ')}.`,
          );
      }
    } catch (err) {
      if (isZodErrorLike(err)) {
        const props = TOOL_JSON_SCHEMAS[name]?.properties;
        const allowedArgs = isPlainObject(props) ? Object.keys(props) : undefined;
        return this.errorResult(`Invalid arguments for ${name}: ${formatZodError(err, allowedArgs)}`);
      }
      if (err instanceof McpToolInputError) {
        return this.errorResult(err.message);
      }
      const secrets = this.hooks.getSecrets?.() ?? [];
      return this.errorResult(sanitizeErrorMessage(err, secrets));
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
