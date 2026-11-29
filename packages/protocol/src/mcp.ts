import { z } from 'zod';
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

/** Every GraphPatch op name, derived from the zod discriminated union. */
export const GRAPH_PATCH_OP_NAMES: readonly string[] = GraphPatchOpSchema.options.map(
  (option) => option.shape.op.value,
);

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
      'Propose a non-destructive GraphPatch as draft elements (dashed nodes/edges, status=draft); mode is forced to draft and existing coordinates/layers are untouched. Required: patch.patchId and patch.ops; always set patch.summary and patch.author. Optional patch.pageId targets a page for ops without their own pageId (default: active page). Drafts are grouped by patchId (unless an op sets proposalId); the user or agent accepts/rejects them via accept_proposal / reject_proposal with proposalId = patchId. Unknown keys are rejected.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'apply_patch',
    title: 'Apply direct graph patch',
    description:
      `Apply a GraphPatch directly as confirmed elements: mode defaults to direct here (pass mode: draft for dashed drafts). Required: patch.patchId and patch.ops (each op has an op field: ${GRAPH_PATCH_OP_NAMES.join(', ')}). Optional patch.pageId targets a page for ops without their own pageId (default: active page). Unknown keys are rejected.`,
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
    name: 'highlight_cells',
    title: 'Highlight dry-run step',
    description:
      'Highlight existing nodes and edges on the live canvas for a Dry-Run walkthrough step (replaces the previous highlight). Ids that do not exist on the page are reported in missingIds and skipped; stepIndex is 0-based and should be < totalSteps. Call with no nodeIds/edgeIds to clear the current highlight.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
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
