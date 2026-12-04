import { z } from 'zod';
import { DesignContextEntryKindSchema, DesignContextScopeSchema } from './context.js';
import { HumanAnnotationStateSchema } from './ir.js';
import { GraphPatchOpSchema, GraphPatchSchema } from './patch.js';

/**
 * Canonical MCP Tool Contracts exposed by `packages/bridge` over Streamable HTTP
 * (`http://127.0.0.1:<port>/mcp`) and optional stdio proxy.
 *
 * Designed for Antigravity (AGY), Claude Code, and `qbot` (`[[mcp]]` in node.toml).
 *
 * CRITICAL `qbot` ReplayPolicy alignment:
 * - Tools with `annotations.readOnlyHint === true` map to `replay: safe` in `qbot`.
 * - Tools with `annotations.readOnlyHint === false` map to `replay: never` (at-most-once,
 *   requires approval under `ask_writes` / `ask_all`).
 * - Keep MCP text output `< 400` chars when returning `structuredContent` so `qbot-node`
 *   preserves nested structured fields; attach at most 2 images totaling `<= 1,400,000`
 *   base64 chars.
 */

/**
 * All MCP tool input schemas are `.strict()`: an unknown top-level argument is a
 * validation error instead of being silently stripped. Nested `patch` objects stay
 * lenient at the zod level; the Bridge rejects unknown patch keys with
 * `findUnknownGraphPatchKeys` so the message can carry fix hints.
 */
export const McpGetCanvasSnapshotInputSchema = z
  .object({
    pageId: z.string().optional(),
    allPages: z.boolean().default(false).optional(),
    format: z.enum(['full', 'ir', 'markdown']).default('full').optional(),
    includeHiddenLayers: z.boolean().default(false).optional(),
    includeXml: z.boolean().default(false).optional(),
  })
  .strict();
export type McpGetCanvasSnapshotInput = z.infer<typeof McpGetCanvasSnapshotInputSchema>;

export const McpGetSelectionContextInputSchema = z
  .object({
    pageId: z.string().optional(),
    hops: z.number().int().min(0).max(3).default(1).optional(),
    includeReviewNotes: z.boolean().default(true).optional(),
  })
  .strict();
export type McpGetSelectionContextInput = z.infer<typeof McpGetSelectionContextInputSchema>;

export const McpListPagesInputSchema = z.object({}).strict();
export type McpListPagesInput = z.infer<typeof McpListPagesInputSchema>;

export const McpGetReviewNotesInputSchema = z
  .object({
    pageId: z.string().optional(),
    agent: z.string().optional(),
  })
  .strict();
export type McpGetReviewNotesInput = z.infer<typeof McpGetReviewNotesInputSchema>;

export const McpExportCanvasImageInputSchema = z
  .object({
    pageId: z.string().optional(),
    format: z.enum(['png', 'svg']).default('png').optional(),
  })
  .strict();
export type McpExportCanvasImageInput = z.infer<typeof McpExportCanvasImageInputSchema>;

export const McpProposePatchInputSchema = z
  .object({
    patch: GraphPatchSchema,
    highlightCreated: z.boolean().default(true).optional(),
    contextNote: z.string().max(4000).optional(),
  })
  .strict();
export type McpProposePatchInput = z.infer<typeof McpProposePatchInputSchema>;

export const McpAddReviewNoteInputSchema = z
  .object({
    pageId: z.string().optional(),
    targetId: z.string().optional(),
    agent: z.string().min(1),
    severity: z.enum(['info', 'suggestion', 'warning', 'blocker']).default('suggestion').optional(),
    title: z.string().optional(),
    body: z.string().min(1),
    color: z.string().optional(),
  })
  .strict();
export type McpAddReviewNoteInput = z.infer<typeof McpAddReviewNoteInputSchema>;

export const McpProposalDecisionInputSchema = z
  .object({
    pageId: z.string().optional(),
    proposalId: z.string().optional(),
    ids: z.array(z.string().min(1)).optional(),
    targetLayerId: z.string().optional(),
  })
  .strict();
export type McpProposalDecisionInput = z.infer<typeof McpProposalDecisionInputSchema>;

/** `reject_proposal` deletes drafts, so it has no `targetLayerId`. */
export const McpRejectProposalInputSchema = McpProposalDecisionInputSchema.omit({
  targetLayerId: true,
});
export type McpRejectProposalInput = z.infer<typeof McpRejectProposalInputSchema>;

export const McpHighlightCellsInputSchema = z
  .object({
    pageId: z.string().optional(),
    nodeIds: z.array(z.string()).default([]),
    edgeIds: z.array(z.string()).default([]),
    title: z.string().optional(),
    explanation: z.string().optional(),
    stepIndex: z.number().int().nonnegative().optional(),
    totalSteps: z.number().int().positive().optional(),
    color: z.string().optional(),
  })
  .strict();
export type McpHighlightCellsInput = z.infer<typeof McpHighlightCellsInputSchema>;

/** `list_human_annotations` state filter: `open` (draft + feedback), `all`, or one state. */
export const McpHumanAnnotationStateFilterSchema = z.union([
  z.literal('open'),
  z.literal('all'),
  HumanAnnotationStateSchema,
]);
export type McpHumanAnnotationStateFilter = z.infer<typeof McpHumanAnnotationStateFilterSchema>;

export const McpListHumanAnnotationsInputSchema = z
  .object({
    pageId: z.string().optional(),
    state: McpHumanAnnotationStateFilterSchema.default('open').optional(),
    includeEmpty: z.boolean().default(false).optional(),
  })
  .strict();
export type McpListHumanAnnotationsInput = z.infer<typeof McpListHumanAnnotationsInputSchema>;

/** States an agent may set when answering a human annotation. */
export const McpHumanAnnotationReplyStateSchema = z.enum(['feedback', 'resolved', 'proposed']);
export type McpHumanAnnotationReplyState = z.infer<typeof McpHumanAnnotationReplyStateSchema>;

export const McpReplyHumanAnnotationInputSchema = z
  .object({
    pageId: z.string().optional(),
    id: z.string().min(1),
    agent: z.string().min(1),
    reply: z.string().min(1),
    state: McpHumanAnnotationReplyStateSchema.default('feedback').optional(),
    proposalId: z.string().min(1).optional(),
  })
  .strict();
export type McpReplyHumanAnnotationInput = z.infer<typeof McpReplyHumanAnnotationInputSchema>;

export const McpGetDesignContextInputSchema = z
  .object({
    pageId: z.string().optional(),
    includeRecentChat: z.boolean().default(true).optional(),
    includeReviewNotes: z.boolean().default(true).optional(),
    maxEntries: z.number().int().min(1).max(50).default(20).optional(),
  })
  .strict();
export type McpGetDesignContextInput = z.infer<typeof McpGetDesignContextInputSchema>;

export const McpSyncDesignContextInputSchema = z
  .object({
    source: z.string().min(1).default('external-agent').optional(),
    documentBrief: z.string().max(12000).optional(),
    pageId: z.string().optional(),
    pageNote: z.string().max(8000).optional(),
    entry: z
      .object({
        kind: DesignContextEntryKindSchema.default('note').optional(),
        scope: DesignContextScopeSchema.optional(),
        title: z.string().max(200).optional(),
        content: z.string().min(1).max(8000),
      })
      .strict()
      .optional(),
    replaceEntries: z.boolean().default(false).optional(),
  })
  .strict();
export type McpSyncDesignContextInput = z.infer<typeof McpSyncDesignContextInputSchema>;

/**
 * GraphPatch ops reserved for the human / the Bridge: `propose_patch` and
 * `apply_patch` reject them so an agent cannot forge or restyle a human
 * opinion card (agents use `add_review_note` and `reply_human_annotation`).
 */
export const MCP_AGENT_FORBIDDEN_PATCH_OPS: readonly string[] = [
  'add_human_annotation',
  'set_human_annotation_state',
];

/** Every GraphPatch op name, derived from the zod discriminated union. */
export const GRAPH_PATCH_OP_NAMES: readonly string[] = GraphPatchOpSchema.options.map(
  (option) => option.shape.op.value,
);

/** GraphPatch op names an MCP agent may send through `propose_patch` / `apply_patch`. */
export const MCP_AGENT_PATCH_OP_NAMES: readonly string[] = GRAPH_PATCH_OP_NAMES.filter(
  (name) => !MCP_AGENT_FORBIDDEN_PATCH_OPS.includes(name),
);

const HITL_PATCH_GUIDANCE =
  'HITL node kinds (kind on add_node / update_node): human_actor, ai_agent, agent_team, mcp_tool, approval_gate, human_input, handoff, guardrail, feedback_loop, trigger, memory_store, artifact_card. ' +
  'HITL zone kinds (kind on add_node / update_node with zOrder: "back"): human_lane, agent_lane, tool_lane, autonomy_zone. ' +
  'HITL connector kinds (edgeKind on add_edge / update_edge): sync_call, async_event, human_command, ai_stream, approval_pass, approval_reject, fallback_escalation, context_read. ' +
  'Exact argument shape (do NOT wrap ops in node/edge or use geometry — use flat op fields position/size): ' +
  '{"patch":{"patchId":"p-1","summary":"...","ops":[{"op":"add_node","id":"n1","kind":"ai_agent","label":"Agent","position":{"x":80,"y":120},"size":{"width":200,"height":64}},{"op":"add_edge","id":"e1","source":"n1","target":"n2","edgeKind":"sync_call","label":"calls"}]}}.';

export interface McpToolSpec {
  name: string;
  title: string;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

export const QBOTDRAW_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: 'get_canvas_snapshot',
    title: 'Read canvas snapshot',
    description:
      'Read the Semantic Graph IR (layers, nodes, edges, <object> metadata) and a compact plain-text markdown summary of ONE page: pageId, or the active page when omitted (unknown pageId is an error). structuredContent.pages always indexes every page (id, name, nodeCount, edgeCount). allPages:true returns every page. format: full (IR + markdown, default) | ir | markdown.',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'get_selection_context',
    title: 'Read selected subgraph',
    description:
      'Read currently selected Draw.io cells plus 1-hop connected neighbors, connecting edges, and <object> metadata (code_ref, status, spec).',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'list_pages',
    title: 'List diagram pages',
    description: 'List all pages (<diagram> tabs) in the live Draw.io document.',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'get_review_notes',
    title: 'Read review layer notes',
    description: 'List review notes from isolated multi-agent review layers on the active or specified page.',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'export_canvas_image',
    title: 'Export canvas image',
    description:
      'Return an image of one page (pageId or the active page). When a Draw.io frontend (the Embed Workbench or the self-hosted plugin) is connected to the Bridge, this is the real Draw.io render: PNG by default, SVG with format svg, and structuredContent.renderer = drawio. Otherwise the Bridge returns a simplified SVG preview it renders itself (structuredContent.renderer = bridge-preview, mimeType image/svg+xml even when png was requested, with structuredContent.fallbackReason). That happens when no frontend is connected, it does not answer within a few seconds, the render is too large for an MCP result, or the page is not the one open in Draw.io and the format is svg (PNG can be rendered for any page from the Embed Workbench).',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'propose_patch',
    title: 'Propose draft graph patch',
    description:
      `Propose a non-destructive GraphPatch as draft elements (dashed nodes/edges, status=draft). Draft mode is forced and protects confirmed cells from deletion. Required: patch.patchId and patch.ops; always set patch.summary and patch.author. Optional patch.pageId targets a page for ops without their own pageId (default: active page). Optional top-level contextNote summarizes the design rationale, goals, or constraints from your user conversation and automatically syncs into QbotDraw Shared Design Context. On add_node / update_node, zOrder ("back" | "front") controls sibling stacking order — use kind: "group" with zOrder: "back" for background partition/zone color blocks. Drafts are grouped by patchId (unless an op sets proposalId); the user or agent accepts/rejects them via accept_proposal / reject_proposal with proposalId = patchId. Allowed ops: ${MCP_AGENT_PATCH_OP_NAMES.join(', ')}. Answer human annotation cards with reply_human_annotation. Unknown keys are rejected. ${HITL_PATCH_GUIDANCE}`,
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'apply_patch',
    title: 'Apply direct graph patch',
    description:
      `Apply a GraphPatch directly as confirmed elements. Mode defaults to direct here; draft mode adds dashed proposals and protects confirmed cells from deletion. Required: patch.patchId and patch.ops (each op has an op field: ${MCP_AGENT_PATCH_OP_NAMES.join(', ')}). Optional top-level contextNote summarizes the design rationale, goals, or constraints from your user conversation and automatically syncs into QbotDraw Shared Design Context. Answer human annotation cards with reply_human_annotation. Direct deletion or updates of these cards emit a warning. Optional patch.pageId targets a page for ops without their own pageId (default: active page). On add_node / update_node, zOrder ("back" | "front") controls sibling stacking order — use kind: "group" with zOrder: "back" for background partition/zone color blocks. Unknown keys are rejected. ${HITL_PATCH_GUIDANCE}`,
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'add_review_note',
    title: 'Add review note overlay',
    description:
      'Add a color-coded review note on an isolated agent review layer linked to an optional target node, without modifying the base layer.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'accept_proposal',
    title: 'Accept draft proposal',
    description:
      'Promote dashed draft proposal nodes/edges into confirmed solid elements, selected by proposalId (the patchId of propose_patch) and/or ids, on pageId or the active page. Zero matches changes nothing and says so.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'reject_proposal',
    title: 'Reject draft proposal',
    description:
      'Delete draft proposal nodes/edges (by proposalId = patchId of propose_patch and/or ids) without touching confirmed elements. Zero matches changes nothing and says so.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'list_human_annotations',
    title: 'List human annotations',
    description:
      'List the opinion cards the human pinned on the canvas (pageId or the active page): these are the human\'s instructions to agents, each with id, text, state, targetId/targetLabel and any agentReply. state filter: open (default; draft = not answered yet, feedback = answered but may need a follow-up), all, or one of draft | sending | feedback | proposed | resolved. sending = an in-app agent is working on it; proposed = answered with a draft awaiting the human; resolved = done. counts cover the whole page. Answer each open card with reply_human_annotation.',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'reply_human_annotation',
    title: 'Answer a human annotation',
    description:
      'Answer one human annotation card (id from list_human_annotations) with a short reply shown on the card (capped at 280 chars) and set its state: feedback (default: you answered or asked a question, nothing on the canvas changed), resolved (you already made the requested change, e.g. with apply_patch), or proposed (you created a draft with propose_patch: pass proposalId = its patchId; the card resolves itself when the human accepts it and returns to feedback when they reject it). Restyles the card and its connector; never edits the human\'s text.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'highlight_cells',
    title: 'Highlight dry-run step',
    description:
      'Highlight existing nodes and edges on the live canvas for a Dry-Run walkthrough step (replaces the previous highlight). Ids that do not exist on the page are reported in missingIds and skipped; stepIndex is 0-based and should be < totalSteps. Call with no nodeIds/edgeIds to clear the current highlight.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_design_context',
    title: 'Read shared design context',
    description:
      'Read Shared Design Context (documentBrief, pageNotes, synced entries) plus recent QbotDraw in-app chat highlights and review notes for the active or specified page so external agents stay aligned with in-app discussions and Multi-Agent Reviews.',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'sync_design_context',
    title: 'Sync shared design context',
    description:
      'Write or append business background, goals, constraints, and agreed decisions from your conversation with the user into QbotDraw Shared Design Context so in-app chat and Multi-Agent Review experts see the full context instead of guessing from the diagram alone.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
] as const;

/**
 * Non-string JS object `postMessage` contract (Draw.io v32.7.7 `#5837` pattern)
 * for communicating between the Embed Workbench host and a self-hosted Draw.io
 * `Draw.loadPlugin` iframe without colliding with `proto=json` string frames.
 */
export const EmbedPluginMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('qbotdraw:plugin_ready'),
    pageId: z.string().optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:selection_changed'),
    pageId: z.string(),
    selectedIds: z.array(z.string()),
  }),
  z.object({
    type: z.literal('qbotdraw:highlight'),
    nodeIds: z.array(z.string()),
    edgeIds: z.array(z.string()),
    color: z.string().optional(),
    title: z.string().optional(),
    explanation: z.string().optional(),
    clearPrevious: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:select'),
    ids: z.array(z.string()),
    center: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:set_layer_visibility'),
    layerId: z.string(),
    visible: z.boolean(),
  }),
  z.object({
    type: z.literal('qbotdraw:insert_hitl_node'),
    kind: z.string().min(1),
    label: z.string().optional(),
    nearNodeId: z.string().optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:hitl_drag_move'),
    kind: z.string().min(1),
    x: z.number(),
    y: z.number(),
  }),
  z.object({
    type: z.literal('qbotdraw:hitl_drag_drop'),
    kind: z.string().min(1),
    x: z.number(),
    y: z.number(),
  }),
  z.object({
    type: z.literal('qbotdraw:hitl_drag_cancel'),
  }),
  z.object({
    type: z.literal('qbotdraw:refresh_libraries'),
    libraryUrls: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:annotate_drag_move'),
    x: z.number(),
    y: z.number(),
  }),
  z.object({
    type: z.literal('qbotdraw:annotate_drag_hover'),
    targetId: z.string().nullable(),
    targetLabel: z.string().optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:annotate_drag_drop'),
    x: z.number(),
    y: z.number(),
  }),
  z.object({
    type: z.literal('qbotdraw:annotate_drag_cancel'),
  }),
  z.object({
    type: z.literal('qbotdraw:send_annotation_to_agent'),
    noteId: z.string().min(1),
    targetId: z.string().optional(),
    text: z.string().min(1),
    xml: z.string().optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:update_annotation_state'),
    noteId: z.string().min(1),
    state: HumanAnnotationStateSchema,
    agentReply: z.string().optional(),
    agentName: z.string().optional(),
  }),
  z.object({
    type: z.literal('qbotdraw:delete_annotation'),
    noteId: z.string().min(1),
  }),
]);
export type EmbedPluginMessage = z.infer<typeof EmbedPluginMessageSchema>;
