import {
  CanvasSnapshot,
  GraphEdge,
  GraphNode,
  GraphPage,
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
  return stripped
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^💬\s*(?:\[用户意见\])?\s*/i, '')
    .trim();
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

function formatHumanOpinionLine(ann: GraphNode, nodeById: Map<string, GraphNode>): string {
  const cleanText = cleanHumanAnnotationLabel(ann.label) || '(empty)';
  const targetId = ann.metadata.target_id;
  const targetNode = targetId ? nodeById.get(targetId) : undefined;
  const targetDesc = targetId
    ? `points to [${targetId}]${targetNode ? ` "${labelToPlainText(targetNode.label)}"` : ''}`
    : 'free-pointing on canvas';
  const tags =
    ann.metadata.tags && ann.metadata.tags.length > 0 ? ann.metadata.tags : ['human_opinion'];
  const owner = ann.metadata.owner ?? 'user';
  return `- [${ann.id}] (${targetDesc}) "${cleanText}" {HUMAN_OPINION, owner=${owner}, tags=[${tags.join(',')}]}`;
}

function formatNodeLine(node: GraphNode): string {
  const cleanLabel = labelToPlainText(node.label) || '(unlabeled)';
  return `- [${node.id}] (${node.kind}, layer=${node.layerId}) "${cleanLabel}"${formatMetadataInline(node)}`;
}

function formatEdgeLine(edge: GraphEdge): string {
  const plainLabel = labelToPlainText(edge.label);
  const label = plainLabel ? ` "${plainLabel}"` : '';
  return `- [${edge.id}] ${edge.source} -> ${edge.target}${label}${formatMetadataInline(edge)}`;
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
      lines.push('', '#### Human Opinions on Selected Nodes');
      for (const ann of pinnedOpinions) {
        lines.push(formatHumanOpinionLine(ann, nodeById));
      }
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
      lines.push('', `### Human Opinions / User Annotations (${humanAnnotations.length})`);
      for (const ann of humanAnnotations) {
        lines.push(formatHumanOpinionLine(ann, nodeById));
      }
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}
