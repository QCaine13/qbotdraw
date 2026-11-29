import { z } from 'zod';
import { HumanAnnotationStateSchema } from './ir.js';
import { GraphPatchSchema } from './patch.js';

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

export const McpGetCanvasSnapshotInputSchema = z.object({
  pageId: z.string().optional(),
  includeHiddenLayers: z.boolean().default(false).optional(),
  includeXml: z.boolean().default(false).optional(),
});
export type McpGetCanvasSnapshotInput = z.infer<typeof McpGetCanvasSnapshotInputSchema>;

export const McpGetSelectionContextInputSchema = z.object({
  pageId: z.string().optional(),
  hops: z.number().int().min(0).max(3).default(1).optional(),
  includeReviewNotes: z.boolean().default(true).optional(),
});
export type McpGetSelectionContextInput = z.infer<typeof McpGetSelectionContextInputSchema>;

export const McpListPagesInputSchema = z.object({});
export type McpListPagesInput = z.infer<typeof McpListPagesInputSchema>;

export const McpGetReviewNotesInputSchema = z.object({
  pageId: z.string().optional(),
  agent: z.string().optional(),
});
export type McpGetReviewNotesInput = z.infer<typeof McpGetReviewNotesInputSchema>;

export const McpExportCanvasImageInputSchema = z.object({
  pageId: z.string().optional(),
  format: z.enum(['png', 'svg']).default('png').optional(),
});
export type McpExportCanvasImageInput = z.infer<typeof McpExportCanvasImageInputSchema>;

export const McpProposePatchInputSchema = z.object({
  patch: GraphPatchSchema,
  highlightCreated: z.boolean().default(true).optional(),
});
export type McpProposePatchInput = z.infer<typeof McpProposePatchInputSchema>;

export const McpAddReviewNoteInputSchema = z.object({
  pageId: z.string().optional(),
  targetId: z.string().optional(),
  agent: z.string().min(1),
  severity: z.enum(['info', 'suggestion', 'warning', 'blocker']).default('suggestion').optional(),
  title: z.string().optional(),
  body: z.string().min(1),
  color: z.string().optional(),
});
export type McpAddReviewNoteInput = z.infer<typeof McpAddReviewNoteInputSchema>;

export const McpProposalDecisionInputSchema = z.object({
  pageId: z.string().optional(),
  proposalId: z.string().optional(),
  ids: z.array(z.string().min(1)).optional(),
  targetLayerId: z.string().optional(),
});
export type McpProposalDecisionInput = z.infer<typeof McpProposalDecisionInputSchema>;

export const McpHighlightCellsInputSchema = z.object({
  pageId: z.string().optional(),
  nodeIds: z.array(z.string()).default([]),
  edgeIds: z.array(z.string()).default([]),
  title: z.string().optional(),
  explanation: z.string().optional(),
  stepIndex: z.number().int().nonnegative().optional(),
  totalSteps: z.number().int().positive().optional(),
  color: z.string().optional(),
});
export type McpHighlightCellsInput = z.infer<typeof McpHighlightCellsInputSchema>;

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
      'Read the live Draw.io canvas Semantic Graph IR (pages, layers, nodes, edges, <object> metadata) and compact markdown summary.',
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
    title: 'Export canvas preview',
    description: 'Export the active Draw.io page as a compact PNG/SVG image for visual inspection.',
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'propose_patch',
    title: 'Propose draft graph patch',
    description:
      'Apply a non-destructive GraphPatch in draft mode (dashed proposal nodes/edges) without overwriting existing user coordinates or layers.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'apply_patch',
    title: 'Apply direct graph patch',
    description:
      'Apply a deterministic GraphPatch directly onto the live Draw.io canvas (supports add/update/delete node/edge and add_page).',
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
    description: 'Promote dashed draft proposal nodes/edges into confirmed solid diagram elements.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'reject_proposal',
    title: 'Reject draft proposal',
    description: 'Remove rejected draft proposal nodes/edges without touching confirmed elements.',
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'highlight_cells',
    title: 'Highlight dry-run step',
    description: 'Highlight specific nodes and edges on the live canvas for a Dry-Run walkthrough step.',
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
