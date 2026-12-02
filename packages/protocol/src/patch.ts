import { z } from 'zod';
import { DiagramThemeIdSchema, HumanAnnotationStateSchema, NodeMetadataSchema } from './ir.js';

/**
 * Deterministic GraphPatch DSL.
 *
 * Agents and models NEVER author raw mxGraph XML directly. Instead, they emit
 * validated `GraphPatch` operations that are deterministically and
 * non-destructively applied onto the live Draw.io XML.
 */

export const PlacementDirectionSchema = z.enum(['right', 'down', 'left', 'up']);
export type PlacementDirection = z.infer<typeof PlacementDirectionSchema>;

export const NodeZOrderSchema = z.enum(['back', 'front']);
export type NodeZOrder = z.infer<typeof NodeZOrderSchema>;

export const PointSchema = z.object({
  x: z.number(),
  y: z.number(),
});

export const SizeSchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
});

export const StylePatchSchema = z.record(z.string(), z.string().nullable());
export type StylePatch = z.infer<typeof StylePatchSchema>;

export const AddNodeOpSchema = z.object({
  op: z.literal('add_node'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  label: z.string(),
  kind: z.string().optional(),
  layerId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
  nearNodeId: z
    .string()
    .min(1)
    .optional()
    .describe('existing node id to auto-place next to (used when position is omitted)'),
  direction: PlacementDirectionSchema.optional().describe(
    'side of nearNodeId to place the node on; defaults to right',
  ),
  position: PointSchema.optional().describe(
    'top-left corner {x,y} in page coordinates; omit to auto-place',
  ),
  size: SizeSchema.optional().describe('{width,height}; defaults to the preset for kind'),
  style: z.string().optional(),
  stylePatch: StylePatchSchema.optional(),
  zOrder: NodeZOrderSchema.optional().describe(
    'stacking order among siblings: "back" sends behind sibling elements (for zone/backdrop blocks), "front" brings to top; omitted keeps default order (auto-placed behind overlapped non-group nodes only for group/container)',
  ),
  proposal: z.boolean().optional(),
  proposalId: z.string().min(1).optional(),
  agent: z.string().optional(),
  metadata: NodeMetadataSchema.optional(),
});
export type AddNodeOp = z.infer<typeof AddNodeOpSchema>;

export const UpdateNodeOpSchema = z.object({
  op: z.literal('update_node'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1),
  label: z.string().optional(),
  kind: z.string().optional(),
  layerId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
  position: PointSchema.optional(),
  size: SizeSchema.optional(),
  style: z.string().optional(),
  stylePatch: StylePatchSchema.optional(),
  zOrder: NodeZOrderSchema.optional().describe(
    'stacking order among siblings: "back" sends behind sibling elements (for zone/backdrop blocks), "front" brings to top; omitted leaves order unchanged',
  ),
  metadata: NodeMetadataSchema.optional(),
});
export type UpdateNodeOp = z.infer<typeof UpdateNodeOpSchema>;

export const DeleteNodeOpSchema = z.object({
  op: z.literal('delete_node'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1),
  cascadeEdges: z.boolean().default(true).optional(),
});
export type DeleteNodeOp = z.infer<typeof DeleteNodeOpSchema>;

export const AddEdgeOpSchema = z.object({
  op: z.literal('add_edge'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  source: z.string().min(1).describe('node ids on the same page'),
  target: z.string().min(1).describe('node ids on the same page'),
  edgeKind: z.string().optional(),
  waypoints: z.array(PointSchema).optional(),
  label: z.string().optional(),
  layerId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
  style: z.string().optional(),
  stylePatch: StylePatchSchema.optional(),
  proposal: z.boolean().optional(),
  proposalId: z.string().min(1).optional(),
  agent: z.string().optional(),
  metadata: NodeMetadataSchema.optional(),
});
export type AddEdgeOp = z.infer<typeof AddEdgeOpSchema>;

export const UpdateEdgeOpSchema = z.object({
  op: z.literal('update_edge'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1),
  label: z.string().optional(),
  source: z.string().min(1).optional().describe('node ids on the same page'),
  target: z.string().min(1).optional().describe('node ids on the same page'),
  edgeKind: z.string().optional(),
  waypoints: z.array(PointSchema).optional(),
  layerId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
  style: z.string().optional(),
  stylePatch: StylePatchSchema.optional(),
  metadata: NodeMetadataSchema.optional(),
});
export type UpdateEdgeOp = z.infer<typeof UpdateEdgeOpSchema>;

export const DeleteEdgeOpSchema = z.object({
  op: z.literal('delete_edge'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1),
});
export type DeleteEdgeOp = z.infer<typeof DeleteEdgeOpSchema>;

export const ReviewSeveritySchema = z.enum(['info', 'suggestion', 'warning', 'blocker']);
export type ReviewSeverity = z.infer<typeof ReviewSeveritySchema>;

export const AddReviewNoteOpSchema = z.object({
  op: z.literal('add_review_note'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  targetId: z.string().min(1).optional(),
  agent: z.string().min(1),
  color: z.string().optional(),
  severity: ReviewSeveritySchema.default('suggestion').optional(),
  title: z.string().optional(),
  body: z.string().min(1),
  position: PointSchema.optional(),
  layerName: z.string().optional(),
});
export type AddReviewNoteOp = z.infer<typeof AddReviewNoteOpSchema>;

export const AddHumanAnnotationOpSchema = z.object({
  op: z.literal('add_human_annotation'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  targetId: z.string().min(1).optional(),
  text: z.string().default(''),
  tag: z.string().min(1).default('human_opinion').optional(),
  author: z.string().min(1).default('user').optional(),
  position: PointSchema.optional(),
  targetPoint: PointSchema.optional(),
  layerName: z.string().optional(),
});
export type AddHumanAnnotationOp = z.infer<typeof AddHumanAnnotationOpSchema>;

export const SetHumanAnnotationStateOpSchema = z.object({
  op: z.literal('set_human_annotation_state'),
  pageId: z.string().min(1).optional(),
  id: z.string().min(1).describe('id of the human annotation card (qbotdraw_kind=human_annotation)'),
  state: HumanAnnotationStateSchema.describe(
    'new card state: draft | sending | feedback | proposed (answered by a draft proposal awaiting accept/reject) | resolved',
  ),
  agentReply: z
    .string()
    .optional()
    .describe(
      'short answer shown on the card; whitespace collapsed and capped at 280 chars. Omitted with state draft/sending clears the old reply',
    ),
  agent: z.string().optional().describe('agent that answered the card (stored as reply_agent)'),
  proposalId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'draft proposal answering the card (stored as pending_proposal); with state proposed, accepting/rejecting it resolves/reopens the card',
    ),
});
export type SetHumanAnnotationStateOp = z.infer<typeof SetHumanAnnotationStateOpSchema>;

export const AcceptProposalOpSchema = z.object({
  op: z.literal('accept_proposal'),
  pageId: z.string().min(1).optional(),
  proposalId: z.string().min(1).optional(),
  ids: z.array(z.string().min(1)).optional(),
  targetLayerId: z.string().min(1).optional(),
});
export type AcceptProposalOp = z.infer<typeof AcceptProposalOpSchema>;

export const RejectProposalOpSchema = z.object({
  op: z.literal('reject_proposal'),
  pageId: z.string().min(1).optional(),
  proposalId: z.string().min(1).optional(),
  ids: z.array(z.string().min(1)).optional(),
});
export type RejectProposalOp = z.infer<typeof RejectProposalOpSchema>;

export const AddPageOpSchema = z.object({
  op: z.literal('add_page'),
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  cloneFromPageId: z.string().min(1).optional(),
});
export type AddPageOp = z.infer<typeof AddPageOpSchema>;

export const GraphPatchOpSchema = z.discriminatedUnion('op', [
  AddNodeOpSchema,
  UpdateNodeOpSchema,
  DeleteNodeOpSchema,
  AddEdgeOpSchema,
  UpdateEdgeOpSchema,
  DeleteEdgeOpSchema,
  AddReviewNoteOpSchema,
  AddHumanAnnotationOpSchema,
  SetHumanAnnotationStateOpSchema,
  AcceptProposalOpSchema,
  RejectProposalOpSchema,
  AddPageOpSchema,
]);
export type GraphPatchOp = z.infer<typeof GraphPatchOpSchema>;

export const GraphPatchSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  patchId: z.string().min(1).describe('unique id; also the default proposal id for accept/reject'),
  /**
   * Default page for ops without their own `pageId`. Falls back to the active
   * page. `add_page` ops are unaffected.
   */
  pageId: z
    .string()
    .min(1)
    .optional()
    .describe('default page for ops without their own pageId; defaults to the active page'),
  author: z.string().optional(),
  summary: z.string().optional(),
  themeId: DiagramThemeIdSchema.optional(),
  baseRevision: z.number().int().nonnegative().optional(),
  /**
   * `draft` (default): new nodes/edges render with dashed proposal styling and
   * `status="draft"` unless explicitly overridden on the op.
   * Confirmed nodes and edges are protected from deletion in draft mode.
   * `direct`: new nodes/edges are added directly as confirmed elements.
   */
  mode: z
    .enum(['draft', 'direct'])
    .default('draft')
    .describe(
      'In draft (default), dashed proposals are grouped by proposal id and confirmed cells are protected from deletion. In direct mode, new elements are confirmed.',
    ),
  ops: z.array(GraphPatchOpSchema).min(1),
});
export type GraphPatch = z.infer<typeof GraphPatchSchema>;

export interface PatchApplyResult {
  xml: string;
  appliedOps: number;
  createdIds: string[];
  deletedIds: string[];
  affectedPageIds: string[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Unknown-key detection (zod strips unknown keys silently; this reports them)
// ---------------------------------------------------------------------------

export interface UnknownGraphPatchKey {
  /** Full path of the offending key, e.g. `patch.ops[0].geometry`. */
  path: string;
  key: string;
  /** Keys allowed on the object that contains `key`. */
  allowed: string[];
  /** The op name when the key sits on (or under) an op object. */
  op?: string;
}

type AnyZodObject = z.ZodObject<z.ZodRawShape>;

function unwrapToObject(schema: z.ZodTypeAny): AnyZodObject | undefined {
  let curr: z.ZodTypeAny = schema;
  for (;;) {
    if (curr instanceof z.ZodOptional || curr instanceof z.ZodNullable) {
      curr = curr.unwrap() as z.ZodTypeAny;
    } else if (curr instanceof z.ZodDefault) {
      curr = curr.removeDefault() as z.ZodTypeAny;
    } else {
      break;
    }
  }
  return curr instanceof z.ZodObject ? (curr as AnyZodObject) : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Nested object fields we do not descend into (free-form / record-heavy). */
const UNKNOWN_KEY_SKIP_FIELDS = new Set(['metadata']);

function collectUnknownKeys(
  raw: Record<string, unknown>,
  schema: AnyZodObject,
  path: string,
  out: UnknownGraphPatchKey[],
  op?: string,
): void {
  const shape = schema.shape;
  const allowed = Object.keys(shape);
  for (const [key, value] of Object.entries(raw)) {
    const fieldSchema = shape[key];
    if (!fieldSchema) {
      out.push({ path: `${path}.${key}`, key, allowed, ...(op ? { op } : {}) });
      continue;
    }
    if (UNKNOWN_KEY_SKIP_FIELDS.has(key) || !isPlainObject(value)) continue;
    const nested = unwrapToObject(fieldSchema as z.ZodTypeAny);
    if (nested) collectUnknownKeys(value, nested, `${path}.${key}`, out, op);
  }
}

/**
 * Walks a RAW (unparsed) GraphPatch-like object and reports keys that the
 * schema does not define: at the patch top level, on each op (using that op's
 * own schema, chosen by `op`), and on nested plain-object fields such as
 * `position` / `size`. Free-form fields (`metadata`, `stylePatch`) are not
 * inspected. Ops with a missing/unknown `op` are skipped (zod reports those).
 *
 * `GraphPatchSchema` itself stays lenient; callers decide whether to reject.
 */
export function findUnknownGraphPatchKeys(raw: unknown): UnknownGraphPatchKey[] {
  const out: UnknownGraphPatchKey[] = [];
  if (!isPlainObject(raw)) return out;
  const topShape = GraphPatchSchema.shape;
  const topAllowed = Object.keys(topShape);
  for (const key of Object.keys(raw)) {
    if (!(key in topShape)) out.push({ path: `patch.${key}`, key, allowed: topAllowed });
  }
  const ops = raw.ops;
  if (!Array.isArray(ops)) return out;
  ops.forEach((rawOp, idx) => {
    if (!isPlainObject(rawOp) || typeof rawOp.op !== 'string') return;
    const opSchema = GraphPatchOpSchema.optionsMap.get(rawOp.op) as AnyZodObject | undefined;
    if (!opSchema) return;
    collectUnknownKeys(rawOp, opSchema, `patch.ops[${idx}]`, out, rawOp.op);
  });
  return out;
}

const NODE_GEOMETRY_KEYS = new Set(['geometry', 'x', 'y', 'width', 'height', 'w', 'h', 'bounds']);
const NODE_GEOMETRY_OPS = new Set(['add_node', 'update_node']);

function hintForUnknownKey(entry: UnknownGraphPatchKey): string | undefined {
  const onOpObject = /^patch\.ops\[\d+\]\.[^.]+$/.test(entry.path);
  if (
    onOpObject &&
    entry.op &&
    NODE_GEOMETRY_OPS.has(entry.op) &&
    NODE_GEOMETRY_KEYS.has(entry.key)
  ) {
    return 'use position {x,y} and size {width,height}';
  }
  if (
    onOpObject &&
    entry.op &&
    NODE_GEOMETRY_OPS.has(entry.op) &&
    /^(z_?order|z_?index|to_?back|send_?to_?back|bring_?to_?front|layer_?order)$/i.test(entry.key)
  ) {
    return 'use zOrder ("back" | "front")';
  }
  if (
    entry.key !== 'pageId' &&
    entry.allowed.includes('pageId') &&
    /^(page|page_id|pageid|targetpageid|targetpage|pagename)$/i.test(entry.key)
  ) {
    return 'use pageId';
  }
  return undefined;
}

/**
 * Formats `findUnknownGraphPatchKeys` output as one readable sentence per
 * unknown key, listing the allowed keys and a fix hint for common mistakes.
 */
export function formatUnknownGraphPatchKeys(entries: UnknownGraphPatchKey[]): string[] {
  return entries.map((entry) => {
    const container = entry.path.slice(0, entry.path.length - entry.key.length - 1);
    const where = entry.op ? `${container} (${entry.op})` : container;
    const hint = hintForUnknownKey(entry);
    return (
      `Unknown key "${entry.key}" at ${entry.path}; allowed keys on ${where}: ${entry.allowed.join(', ')}.` +
      (hint ? ` Hint: ${hint}.` : '')
    );
  });
}
