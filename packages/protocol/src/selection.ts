import {
  CanvasSnapshot,
  GraphEdge,
  GraphNode,
  GraphPage,
  HUMAN_ANNOTATION_PLACEHOLDER,
  HUMAN_OPINION_TAG,
  HUMAN_PENDING_PROPOSAL_ATTR,
  HUMAN_REPLY_AGENT_ATTR,
  HumanAnnotationState,
  SelectionContext,
  SelectionContextSchema,
} from './ir.js';


export interface SelectionExtractOptions {
  pageId?: string;
  /** Number of graph hops to include around selected nodes (default 1). */
  hops?: number;
  /** Whether to include review notes on review layers when connected to selected nodes (default true). */
  includeReviewNotes?: boolean;
}

function formatMetadataInline(node: {
  metadata: GraphNode['metadata'];
  isProposal?: boolean;
  isHumanAnnotation?: boolean;
}): string {
  const parts: string[] = [];
  if (node.isProposal) parts.push('DRAFT');
  if (node.isHumanAnnotation) parts.push('HUMAN_OPINION');
  if (node.metadata.status) parts.push(`status=${node.metadata.status}`);
  if (node.metadata.target_id) parts.push(`target=${node.metadata.target_id}`);
  if (node.metadata.code_ref) parts.push(`code_ref=${node.metadata.code_ref}`);
  if (node.metadata.owner) parts.push(`owner=${node.metadata.owner}`);
  if (node.metadata.agent) parts.push(`agent=${node.metadata.agent}`);
  if (node.metadata.actor_role) parts.push(`actor_role=${node.metadata.actor_role}`);
  if (node.metadata.hitl_policy) parts.push(`hitl_policy=${node.metadata.hitl_policy}`);
  if (node.metadata.sla) parts.push(`sla="${node.metadata.sla}"`);
  if (node.metadata.spec) parts.push(`spec="${node.metadata.spec}"`);
  if (node.metadata.tags && node.metadata.tags.length > 0) {
    parts.push(`tags=[${node.metadata.tags.join(',')}]`);
  }
  return parts.length > 0 ? ` {${parts.join(', ')}}` : '';
}

export function cleanHumanAnnotationLabel(raw: string): string {
  if (!raw) return '';
  const stripped = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:div|p|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  const cleaned = stripped
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^💬\s*(?:\[用户意见\])?\s*/i, '')
    .trim();
  return cleaned === HUMAN_ANNOTATION_PLACEHOLDER ? '' : cleaned;
}

/**
 * Converts a Draw.io label (which may be HTML: `<b>`, `<br/>`, `<font>`, entities)
 * into compact plain text for LLM markdown summaries. Line breaks (`<br>` variants,
 * block-closing tags, and plain `\n`) become ` / `; other tags are stripped,
 * entities decoded and whitespace collapsed. The IR keeps the raw label untouched.
 */
export function labelToPlainText(raw: string | undefined): string {
  if (!raw) return '';
  const BREAK = '\u0000';
  const text = raw
    .replace(/<br\s*\/?>/gi, BREAK)
    .replace(/<\/(?:div|p|li|h[1-6])\s*>/gi, BREAK)
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/gi, '&')
    .replace(/\r\n|\r|\n/g, BREAK);
  return text
    .split(BREAK)
    .map((part) => part.replace(/[\s\u00a0]+/g, ' ').trim())
    .filter((part) => part.length > 0)
    .join(' / ');
}

function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/**
 * Human annotation states an agent should act on. `sending` is already being
 * handled by an agent, `proposed` is waiting for the human to accept/reject a
 * draft, and `resolved` is done — those are listed for context only.
 */
export const HUMAN_ANNOTATION_OPEN_STATES: readonly HumanAnnotationState[] = ['draft', 'feedback'];

export interface HumanAnnotationInfo {
  id: string;
  pageId: string;
  /** Cleaned plain text; `''` for an empty / placeholder card. */
  text: string;
  isEmpty: boolean;
  /** `draft` when the card has no `human_state` attribute. */
  state: HumanAnnotationState;
  targetId?: string;
  targetLabel?: string;
  agentReply?: string;
  /** Wrapper attr `reply_agent` (IR: `metadata.extra.reply_agent`). */
  replyAgent?: string;
  /** Wrapper attr `pending_proposal` (IR: `metadata.extra.pending_proposal`). */
  pendingProposalId?: string;
  owner: string;
  tags: string[];
}

export interface ListHumanAnnotationOptions {
  /** Defaults to `snapshot.activePageId`. */
  pageId?: string;
  /** Only return cards in these states. */
  states?: readonly HumanAnnotationState[];
  /** Include empty / placeholder cards (default false). */
  includeEmpty?: boolean;
  /** Include cards on hidden layers (default true). */
  includeHiddenLayers?: boolean;
}

export function isHumanAnnotationOpen(state: HumanAnnotationState | undefined): boolean {
  return HUMAN_ANNOTATION_OPEN_STATES.includes(state ?? 'draft');
}

function toHumanAnnotationInfo(
  ann: GraphNode,
  pageId: string,
  nodeById: Map<string, GraphNode>,
): HumanAnnotationInfo {
  const text = cleanHumanAnnotationLabel(ann.label);
  const targetId = ann.metadata.target_id;
  const targetNode = targetId ? nodeById.get(targetId) : undefined;
  const extra = ann.metadata.extra ?? {};
  const tags =
    ann.metadata.tags && ann.metadata.tags.length > 0 ? ann.metadata.tags : [HUMAN_OPINION_TAG];
  const info: HumanAnnotationInfo = {
    id: ann.id,
    pageId,
    text,
    isEmpty: text.length === 0,
    state: ann.metadata.human_state ?? 'draft',
    owner: ann.metadata.owner ?? 'user',
    tags,
  };
  if (targetId) info.targetId = targetId;
  if (targetNode) info.targetLabel = labelToPlainText(targetNode.label);
  if (ann.metadata.agent_reply) info.agentReply = ann.metadata.agent_reply;
  if (extra[HUMAN_REPLY_AGENT_ATTR]) info.replyAgent = extra[HUMAN_REPLY_AGENT_ATTR];
  if (extra[HUMAN_PENDING_PROPOSAL_ATTR]) {
    info.pendingProposalId = extra[HUMAN_PENDING_PROPOSAL_ATTR];
  }
  return info;
}

function sortOpenFirst<T extends { state: HumanAnnotationState }>(items: T[]): T[] {
  const open = items.filter((i) => isHumanAnnotationOpen(i.state));
  const closed = items.filter((i) => !isHumanAnnotationOpen(i.state));
  return [...open, ...closed];
}

/**
 * Lists the human annotation cards on one page (default: the active page) as
 * compact records, in document order. Empty / placeholder cards are skipped
 * unless `includeEmpty`.
 */
export function listHumanAnnotationInfos(
  snapshot: CanvasSnapshot,
  options: ListHumanAnnotationOptions = {},
): HumanAnnotationInfo[] {
  const pageId = options.pageId ?? snapshot.activePageId;
  const page = snapshot.pages.find((p) => p.id === pageId);
  if (!page) return [];
  const hiddenLayers = new Set(page.layers.filter((l) => !l.visible).map((l) => l.id));
  const nodeById = new Map(page.nodes.map((n) => [n.id, n]));
  const states = options.states ? new Set(options.states) : undefined;
  return page.nodes
    .filter((n) => n.isHumanAnnotation)
    .filter((n) => options.includeHiddenLayers !== false || !hiddenLayers.has(n.layerId))
    .map((n) => toHumanAnnotationInfo(n, page.id, nodeById))
    .filter((info) => options.includeEmpty || !info.isEmpty)
    .filter((info) => !states || states.has(info.state));
}

function quoteInline(text: string): string {
  return text.replace(/"/g, "'");
}

/** One markdown line for a human annotation, including its state and agent reply. */
export function formatHumanOpinionLine(info: HumanAnnotationInfo): string {
  const text = info.isEmpty ? '(empty)' : info.text;
  const targetDesc = info.targetId
    ? `points to [${info.targetId}]${info.targetLabel !== undefined ? ` "${info.targetLabel}"` : ''}`
    : 'free-pointing on canvas';
  const parts = [
    'HUMAN_OPINION',
    `state=${info.state}`,
    `owner=${info.owner}`,
    `tags=[${info.tags.join(',')}]`,
  ];
  if (info.replyAgent) parts.push(`reply_agent=${info.replyAgent}`);
  if (info.pendingProposalId) parts.push(`pending_proposal=${info.pendingProposalId}`);
  if (info.agentReply) parts.push(`agent_reply="${quoteInline(info.agentReply)}"`);
  return `- [${info.id}] (${targetDesc}) "${text}" {${parts.join(', ')}}`;
}

export const HUMAN_OPINIONS_LEGEND =
  'Only state=draft and state=feedback items are waiting for an agent; resolved/proposed/sending items are listed for context only.';

/**
 * Formats a list of human annotations as a markdown section: header with
 * total/open counts, a one-line legend, then open items first.
 */
export function formatHumanOpinionSection(
  infos: HumanAnnotationInfo[],
  heading = '### Human Opinions / User Annotations',
): string[] {
  if (infos.length === 0) return [];
  const openCount = infos.filter((i) => isHumanAnnotationOpen(i.state)).length;
  return [
    `${heading} (${infos.length} total, ${openCount} open)`,
    HUMAN_OPINIONS_LEGEND,
    ...sortOpenFirst(infos).map(formatHumanOpinionLine),
  ];
}

/**
 * Markdown lines (open items first) for every human annotation on a page —
 * empty cards included as `"(empty)"` — so other packages need not duplicate
 * the format. Defaults: active page, visible layers only.
 */
export function formatHumanOpinionLines(
  snapshot: CanvasSnapshot,
  options: ListHumanAnnotationOptions = {},
): string[] {
  const infos = listHumanAnnotationInfos(snapshot, {
    includeEmpty: true,
    includeHiddenLayers: false,
    ...options,
  });
  return sortOpenFirst(infos).map(formatHumanOpinionLine);
}

function formatNodeLine(node: GraphNode): string {
  const cleanLabel = labelToPlainText(node.label) || '(unlabeled)';
  return `- [${node.id}] (${node.kind}, layer=${node.layerId}) "${cleanLabel}"${formatMetadataInline(node)}`;
}

function formatEdgeLine(edge: GraphEdge): string {
  const plainLabel = labelToPlainText(edge.label);
  const label = plainLabel ? ` "${plainLabel}"` : '';
  const kind = edge.edgeKind ? ` (edgeKind=${edge.edgeKind})` : '';
  return `- [${edge.id}] ${edge.source} -> ${edge.target}${kind}${label}${formatMetadataInline(edge)}`;
}

/**
 * Extracts a Selection-as-Context semantic subgraph (primary selected cells +
 * 1-hop connected neighbors + `<object>` metadata) along with a compact
 * Markdown summary ready for LLM / MCP / qbot prompt injection.
 */
export function extractSelectionContext(
  snapshot: CanvasSnapshot,
  selectedIds?: string[],
  options: SelectionExtractOptions = {},
): SelectionContext {
  const pageId = options.pageId ?? snapshot.activePageId;
  const page: GraphPage =
    snapshot.pages.find((p) => p.id === pageId) ?? snapshot.pages[0]!;
  const hops = Math.max(0, options.hops ?? 1);
  const includeReviewNotes = options.includeReviewNotes ?? true;

  const ids = new Set(selectedIds ?? snapshot.selectedIds ?? []);
  const nodeById = new Map(page.nodes.map((n) => [n.id, n]));
  const edgeById = new Map(page.edges.map((e) => [e.id, e]));

  const primaryNodeIds = new Set<string>();
  const primaryEdgeIds = new Set<string>();

  for (const id of ids) {
    if (nodeById.has(id)) {
      primaryNodeIds.add(id);
    } else if (edgeById.has(id)) {
      primaryEdgeIds.add(id);
      const e = edgeById.get(id)!;
      if (nodeById.has(e.source)) primaryNodeIds.add(e.source);
      if (nodeById.has(e.target)) primaryNodeIds.add(e.target);
    }
  }

  // Also include edges whose both endpoints are selected
  for (const edge of page.edges) {
    if (primaryNodeIds.has(edge.source) && primaryNodeIds.has(edge.target)) {
      primaryEdgeIds.add(edge.id);
    }
  }

  // Expand N hops (default 1-hop neighbors)
  const visitedNodeIds = new Set(primaryNodeIds);
  let frontier = new Set(primaryNodeIds);
  const connectingEdgeIds = new Set<string>();

  for (let step = 0; step < hops; step++) {
    const nextFrontier = new Set<string>();
    for (const edge of page.edges) {
      if (!includeReviewNotes && edge.isReviewConnector) continue;
      const sourceIn = frontier.has(edge.source);
      const targetIn = frontier.has(edge.target);
      if (sourceIn || targetIn) {
        if (!primaryEdgeIds.has(edge.id)) {
          connectingEdgeIds.add(edge.id);
        }
        if (sourceIn && !visitedNodeIds.has(edge.target) && nodeById.has(edge.target)) {
          const targetNode = nodeById.get(edge.target)!;
          if (includeReviewNotes || !targetNode.isReviewNote) {
            visitedNodeIds.add(edge.target);
            nextFrontier.add(edge.target);
          }
        }
        if (targetIn && !visitedNodeIds.has(edge.source) && nodeById.has(edge.source)) {
          const sourceNode = nodeById.get(edge.source)!;
          if (includeReviewNotes || !sourceNode.isReviewNote) {
            visitedNodeIds.add(edge.source);
            nextFrontier.add(edge.source);
          }
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }

  const primaryNodes = page.nodes.filter((n) => primaryNodeIds.has(n.id));
  const primaryEdges = page.edges.filter((e) => primaryEdgeIds.has(e.id));
  const neighborNodes = page.nodes.filter(
    (n) => visitedNodeIds.has(n.id) && !primaryNodeIds.has(n.id),
  );
  const connectingEdges = page.edges.filter((e) => connectingEdgeIds.has(e.id));

  const lines: string[] = [
    `### Page: ${page.name} (${page.id})`,
    `Layers: ${page.layers.map((l) => `${l.id}:"${l.name}"(${l.kind}${l.visible ? '' : ',hidden'})`).join(', ')}`,
  ];

  if (primaryNodes.length === 0 && primaryEdges.length === 0) {
    lines.push('Selection: (none)');
  } else {
    lines.push('', '#### Selected Nodes');
    for (const n of primaryNodes) lines.push(formatNodeLine(n));
    if (primaryEdges.length > 0) {
      lines.push('', '#### Selected / Internal Edges');
      for (const e of primaryEdges) lines.push(formatEdgeLine(e));
    }
    if (neighborNodes.length > 0) {
      lines.push('', '#### 1-Hop Neighbor Nodes');
      for (const n of neighborNodes) lines.push(formatNodeLine(n));
    }
    if (connectingEdges.length > 0) {
      lines.push('', '#### Connecting Edges');
      for (const e of connectingEdges) lines.push(formatEdgeLine(e));
    }
    const pinnedOpinions = page.nodes.filter(
      (n) =>
        n.isHumanAnnotation &&
        n.metadata.target_id &&
        primaryNodeIds.has(n.metadata.target_id),
    );
    if (pinnedOpinions.length > 0) {
      const infos = pinnedOpinions.map((ann) => toHumanAnnotationInfo(ann, page.id, nodeById));
      lines.push('', ...formatHumanOpinionSection(infos, '#### Human Opinions on Selected Nodes'));
    }
  }

  return SelectionContextSchema.parse({
    pageId: page.id,
    pageName: page.name,
    selectedNodeIds: Array.from(primaryNodeIds),
    selectedEdgeIds: Array.from(primaryEdgeIds),
    primaryNodes,
    primaryEdges,
    neighborNodes,
    connectingEdges,
    layers: page.layers,
    summary: lines.join('\n'),
  });
}

/**
 * Formats an entire page (or all pages) of a `CanvasSnapshot` into a compact,
 * token-efficient Markdown summary for LLM / MCP / qbot context.
 */
export function formatSnapshotForLlm(
  snapshot: CanvasSnapshot,
  options: { pageId?: string; allPages?: boolean; includeHiddenLayers?: boolean } = {},
): string {
  const pages = options.allPages
    ? snapshot.pages
    : [snapshot.pages.find((p) => p.id === (options.pageId ?? snapshot.activePageId)) ?? snapshot.pages[0]!];

  const sections: string[] = [];
  if (snapshot.docTitle) {
    sections.push(`# Document: ${snapshot.docTitle}`);
  }

  for (const page of pages) {
    const visibleLayers = new Set(
      page.layers
        .filter((l) => options.includeHiddenLayers || l.visible)
        .map((l) => l.id),
    );
    const allVisibleNodes = page.nodes.filter((n) => visibleLayers.has(n.layerId));
    const humanAnnotations = allVisibleNodes.filter((n) => n.isHumanAnnotation);
    const nodes = allVisibleNodes.filter((n) => !n.isHumanAnnotation);
    const edges = page.edges.filter(
      (e) => visibleLayers.has(e.layerId) && !(humanAnnotations.length > 0 && e.isHumanConnector),
    );
    const nodeById = new Map(page.nodes.map((n) => [n.id, n]));

    const lines: string[] = [
      `## Page: ${page.name} (${page.id})`,
      `Layers: ${page.layers.map((l) => `${l.id}:"${l.name}"(${l.kind}${l.visible ? '' : ',hidden'})`).join(', ')}`,
      '',
      `### Nodes (${nodes.length})`,
      ...nodes.map(formatNodeLine),
      '',
      `### Edges (${edges.length})`,
      ...edges.map(formatEdgeLine),
    ];
    if (humanAnnotations.length > 0) {
      const infos = humanAnnotations.map((ann) => toHumanAnnotationInfo(ann, page.id, nodeById));
      lines.push('', ...formatHumanOpinionSection(infos));
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}
