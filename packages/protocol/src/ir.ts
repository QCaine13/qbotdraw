import { z } from 'zod';

/**
 * Semantic Graph IR (Intermediate Representation) for qbotdraw.
 *
 * Bridges raw Draw.io mxGraph XML with compact, LLM-friendly semantic models
 * including `<object>` custom metadata (`code_ref`, `status`, `spec`),
 * review layers, draft proposals, and Selection-as-Context subgraphs.
 */

export const HUMAN_OPINION_TAG = 'human_opinion' as const;
export const HUMAN_ANNOTATION_KIND = 'human_annotation' as const;
export const HUMAN_LAYER_ID = 'layer-human-notes' as const;
export const HUMAN_LAYER_NAME = '人类标注 (User Notes)' as const;
/** Label written into an empty human annotation card; never an actual opinion. */
export const HUMAN_ANNOTATION_PLACEHOLDER = '双击输入意见…' as const;
/** Maximum characters stored in a human annotation's `agent_reply` attribute. */
export const HUMAN_ANNOTATION_REPLY_MAX_CHARS = 280;
/**
 * Non-standard `<object>` wrapper attribute on a human annotation card naming
 * the agent that last answered it. Surfaced in the IR as
 * `metadata.extra.reply_agent`.
 */
export const HUMAN_REPLY_AGENT_ATTR = 'reply_agent' as const;
/**
 * Non-standard `<object>` wrapper attribute on a `proposed` human annotation
 * card holding the draft proposal id that answers it. Surfaced in the IR as
 * `metadata.extra.pending_proposal`. Cleared when the proposal is accepted or
 * rejected (or the card leaves the `proposed` state).
 */
export const HUMAN_PENDING_PROPOSAL_ATTR = 'pending_proposal' as const;

export const NodeStatusSchema = z.enum(['confirmed', 'draft', 'review', 'deprecated']);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const ActorRoleSchema = z.enum(['human', 'ai', 'hybrid', 'system']);
export const HitlPolicySchema = z.enum(['auto', 'confirm', 'approve_required', 'escalate']);

export const DiagramThemeIdSchema = z.enum(['product-flow', 'blueprint', 'high-contrast']);
export type DiagramThemeId = z.infer<typeof DiagramThemeIdSchema>;

/**
 * Lifecycle of a human annotation card:
 * - `draft`: written by the human, not yet sent to an agent.
 * - `sending`: an agent is currently handling it.
 * - `feedback`: the agent answered without resolving it (question, error, rejected draft).
 * - `proposed`: the agent answered with a draft proposal awaiting the human's accept/reject.
 * - `resolved`: handled (direct change applied or the answering proposal was accepted).
 */
export const HumanAnnotationStateSchema = z.enum([
  'draft',
  'sending',
  'feedback',
  'proposed',
  'resolved',
]);
export type HumanAnnotationState = z.infer<typeof HumanAnnotationStateSchema>;

export const NodeMetadataSchema = z.object({
  code_ref: z.string().optional(),
  status: NodeStatusSchema.optional(),
  human_state: HumanAnnotationStateSchema.optional(),
  agent_reply: z.string().optional(),
  spec: z.string().optional(),
  owner: z.string().optional(),
  agent: z.string().optional(),
  proposal_id: z.string().optional(),
  proposal_summary: z.string().optional(),
  severity: z.enum(['info', 'suggestion', 'warning', 'blocker']).optional(),
  target_id: z.string().optional(),
  tags: z.array(z.string()).optional(),
  actor_role: ActorRoleSchema.optional(),
  hitl_policy: HitlPolicySchema.optional(),
  trigger_type: z.string().optional(),
  fallback_action: z.string().optional(),
  sla: z.string().optional(),
  /** Arbitrary non-standard `<object>` attributes preserved verbatim across round-trips. */
  extra: z.record(z.string(), z.string()).optional(),
});
export type NodeMetadata = z.infer<typeof NodeMetadataSchema>;

export const GeometrySchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type Geometry = z.infer<typeof GeometrySchema>;

export const LayerKindSchema = z.enum(['base', 'review', 'proposal', 'human', 'custom']);
export type LayerKind = z.infer<typeof LayerKindSchema>;

export const GraphLayerSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  visible: z.boolean().default(true),
  locked: z.boolean().optional(),
  kind: LayerKindSchema.default('base'),
  agent: z.string().optional(),
  color: z.string().optional(),
});
export type GraphLayer = z.infer<typeof GraphLayerSchema>;

export const GraphNodeSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  kind: z.string().default('generic'),
  layerId: z.string().min(1).default('1'),
  parentId: z.string().min(1).default('1'),
  geometry: GeometrySchema.optional(),
  style: z.string().optional(),
  isProposal: z.boolean().optional(),
  isReviewNote: z.boolean().optional(),
  isHumanAnnotation: z.boolean().optional(),
  metadata: NodeMetadataSchema.default({}),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  source: z.string(),
  target: z.string(),
  edgeKind: z.string().optional(),
  waypoints: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
  layerId: z.string().min(1).default('1'),
  parentId: z.string().min(1).default('1'),
  style: z.string().optional(),
  isProposal: z.boolean().optional(),
  isReviewConnector: z.boolean().optional(),
  isHumanConnector: z.boolean().optional(),
  metadata: NodeMetadataSchema.default({}),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const GraphPageSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  layers: z.array(GraphLayerSchema),
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
  pageMeta: z.record(z.string(), z.string()).optional(),
});
export type GraphPage = z.infer<typeof GraphPageSchema>;

export const CanvasSnapshotSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  docId: z.string().optional(),
  docTitle: z.string().optional(),
  activePageId: z.string().min(1),
  pages: z.array(GraphPageSchema).min(1),
  selectedIds: z.array(z.string()).default([]),
  capturedAt: z.string().optional(),
  revision: z.number().int().nonnegative().optional(),
});
export type CanvasSnapshot = z.infer<typeof CanvasSnapshotSchema>;

export const SelectionContextSchema = z.object({
  pageId: z.string().min(1),
  pageName: z.string(),
  selectedNodeIds: z.array(z.string()),
  selectedEdgeIds: z.array(z.string()),
  primaryNodes: z.array(GraphNodeSchema),
  primaryEdges: z.array(GraphEdgeSchema),
  neighborNodes: z.array(GraphNodeSchema),
  connectingEdges: z.array(GraphEdgeSchema),
  layers: z.array(GraphLayerSchema),
  summary: z.string(),
});
export type SelectionContext = z.infer<typeof SelectionContextSchema>;
