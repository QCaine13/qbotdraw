import { z } from 'zod';
import { NodeMetadataSchema } from './ir.js';

/**
 * Deterministic GraphPatch DSL.
 *
 * Agents and models NEVER author raw mxGraph XML directly. Instead, they emit
 * validated `GraphPatch` operations that are deterministically and
 * non-destructively applied onto the live Draw.io XML.
 */

export const PlacementDirectionSchema = z.enum(['right', 'down', 'left', 'up']);
export type PlacementDirection = z.infer<typeof PlacementDirectionSchema>;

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
  nearNodeId: z.string().min(1).optional(),
  direction: PlacementDirectionSchema.optional(),
  position: PointSchema.optional(),
  size: SizeSchema.optional(),
  style: z.string().optional(),
  stylePatch: StylePatchSchema.optional(),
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
  source: z.string().min(1),
  target: z.string().min(1),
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
  source: z.string().min(1).optional(),
  target: z.string().min(1).optional(),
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
  AcceptProposalOpSchema,
  RejectProposalOpSchema,
  AddPageOpSchema,
]);
export type GraphPatchOp = z.infer<typeof GraphPatchOpSchema>;

export const GraphPatchSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  patchId: z.string().min(1),
  author: z.string().optional(),
  summary: z.string().optional(),
  baseRevision: z.number().int().nonnegative().optional(),
  /**
   * `draft` (default): new nodes/edges render with dashed proposal styling and
   * `status="draft"` unless explicitly overridden on the op.
   * `direct`: new nodes/edges are added directly as confirmed elements.
   */
  mode: z.enum(['draft', 'direct']).default('draft'),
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
