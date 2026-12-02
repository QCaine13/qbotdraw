import {
  ActorRoleSchema,
  CanvasSnapshot,
  CanvasSnapshotSchema,
  DiagramThemeId,
  Geometry,
  GraphEdge,
  GraphLayer,
  GraphNode,
  GraphPage,
  HUMAN_ANNOTATION_KIND,
  HUMAN_ANNOTATION_PLACEHOLDER,
  HUMAN_ANNOTATION_REPLY_MAX_CHARS,
  HUMAN_LAYER_ID,
  HUMAN_LAYER_NAME,
  HUMAN_OPINION_TAG,
  HUMAN_PENDING_PROPOSAL_ATTR,
  HUMAN_REPLY_AGENT_ATTR,
  HitlPolicySchema,
  HumanAnnotationState,
  LayerKind,
  NodeMetadata,
  NodeStatus,
} from './ir.js';
import {
  AcceptProposalOp,
  AddEdgeOp,
  AddHumanAnnotationOp,
  AddNodeOp,
  AddPageOp,
  AddReviewNoteOp,
  DeleteEdgeOp,
  DeleteNodeOp,
  GraphPatch,
  GraphPatchSchema,
  NodeZOrder,
  PatchApplyResult,
  RejectProposalOp,
  SetHumanAnnotationStateOp,
  UpdateEdgeOp,
  UpdateNodeOp,
} from './patch.js';
import {
  applyDraftStyle,
  buildHumanAnnotationStyle,
  buildHumanConnectorStyle,
  buildReviewConnectorStyle,
  buildReviewNoteStyle,
  DEFAULT_EDGE_STYLE,
  getAgentReviewTheme,
  getEdgePreset,
  getNodePreset,
  HUMAN_ANNOTATION_THEME,
  inferEdgeKindFromStyle,
  inferNodeKindFromStyle,
  mergeStyle,
  parseStyle,
  promoteDraftStyleToConfirmed,
} from './style.js';
import {
  cloneXmlElement,
  findChildElement,
  findChildElements,
  getElementText,
  parseXml,
  serializeXml,
  XmlDocument,
  XmlElementNode,
} from './xml.js';

export class CompressedDiagramError extends Error {
  readonly pageId: string;
  readonly pageName: string;
  constructor(pageId: string, pageName: string) {
    super(
      `Diagram "${pageName}" (${pageId}) uses compressed mxGraph XML. Configure Draw.io with compressed=false or provide a decompress hook.`,
    );
    this.name = 'CompressedDiagramError';
    this.pageId = pageId;
    this.pageName = pageName;
  }
}

export interface ParseMxGraphOptions {
  selectedIds?: string[];
  activePageId?: string;
  docId?: string;
  docTitle?: string;
  revision?: number;
  capturedAt?: string;
  /** Optional decompressor for compressed `<diagram>` text payloads (e.g., zlib inflateRaw + decodeURIComponent). */
  decompress?: (encoded: string) => string;
}

const KNOWN_OBJECT_ATTRS = new Set([
  'id',
  'label',
  'code_ref',
  'status',
  'spec',
  'owner',
  'agent',
  'proposal_id',
  'proposal_summary',
  'severity',
  'target_id',
  'tags',
  'actor_role',
  'hitl_policy',
  'trigger_type',
  'fallback_action',
  'sla',
  'qbotdraw_kind',
  'qbotdraw_edge_kind',
  'qbotdraw_proposal',
  'qbotdraw_review',
  'qbotdraw_human',
  'qbotdraw_layer_kind',
  'qbotdraw_color',
  'human_state',
  'agent_reply',
]);

const VALID_STATUSES = new Set<NodeStatus>(['confirmed', 'draft', 'review', 'deprecated']);
const VALID_HUMAN_STATES = new Set<HumanAnnotationState>([
  'draft',
  'sending',
  'feedback',
  'proposed',
  'resolved',
]);
const VALID_SEVERITIES = new Set(['info', 'suggestion', 'warning', 'blocker'] as const);

function isWrapperElement(el: XmlElementNode): boolean {
  return el.name === 'object' || el.name === 'UserObject';
}

interface CellHandle {
  /** Top-level child inside `<root>` — either `<mxCell>` or `<object>`/`<UserObject>`. */
  container: XmlElementNode;
  /** The `<mxCell>` element (same as `container` when bare). */
  cell: XmlElementNode;
  /** Wrapper element if `<object>`/`<UserObject>`, else undefined. */
  wrapper?: XmlElementNode;
  id: string;
}

function getCellHandles(rootEl: XmlElementNode): CellHandle[] {
  const handles: CellHandle[] = [];
  for (const child of rootEl.children) {
    if (child.type !== 'element') continue;
    if (child.name === 'mxCell') {
      const id = child.attrs.id;
      if (id !== undefined) {
        handles.push({ container: child, cell: child, id });
      }
    } else if (isWrapperElement(child)) {
      const innerCell = findChildElement(child, 'mxCell');
      const id = child.attrs.id ?? innerCell?.attrs.id;
      if (innerCell && id !== undefined) {
        handles.push({ container: child, cell: innerCell, wrapper: child, id });
      }
    }
  }
  return handles;
}

function extractMetadata(wrapper?: XmlElementNode): NodeMetadata {
  if (!wrapper) return {};
  const attrs = wrapper.attrs;
  const meta: NodeMetadata = {};
  if (attrs.code_ref) meta.code_ref = attrs.code_ref;
  if (attrs.status && VALID_STATUSES.has(attrs.status as NodeStatus)) {
    meta.status = attrs.status as NodeStatus;
  }
  if (attrs.human_state && VALID_HUMAN_STATES.has(attrs.human_state as HumanAnnotationState)) {
    meta.human_state = attrs.human_state as HumanAnnotationState;
  }
  if (attrs.agent_reply !== undefined) meta.agent_reply = attrs.agent_reply;
  if (attrs.spec) meta.spec = attrs.spec;
  if (attrs.owner) meta.owner = attrs.owner;
  if (attrs.agent) meta.agent = attrs.agent;
  if (attrs.proposal_id) meta.proposal_id = attrs.proposal_id;
  if (attrs.proposal_summary) meta.proposal_summary = attrs.proposal_summary;
  if (
    attrs.severity &&
    (VALID_SEVERITIES as ReadonlySet<string>).has(attrs.severity)
  ) {
    meta.severity = attrs.severity as NodeMetadata['severity'];
  }
  if (attrs.target_id) meta.target_id = attrs.target_id;
  if (attrs.actor_role !== undefined) {
    const actorRole = ActorRoleSchema.safeParse(attrs.actor_role);
    if (actorRole.success) meta.actor_role = actorRole.data;
  }
  if (attrs.hitl_policy !== undefined) {
    const hitlPolicy = HitlPolicySchema.safeParse(attrs.hitl_policy);
    if (hitlPolicy.success) meta.hitl_policy = hitlPolicy.data;
  }
  if (attrs.trigger_type !== undefined) meta.trigger_type = attrs.trigger_type;
  if (attrs.fallback_action !== undefined) meta.fallback_action = attrs.fallback_action;
  if (attrs.sla !== undefined) meta.sla = attrs.sla;
  if (attrs.tags) {
    const parsedTags = attrs.tags
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parsedTags.length > 0) meta.tags = parsedTags;
  }

  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (!KNOWN_OBJECT_ATTRS.has(k)) {
      extra[k] = v;
    }
  }
  if (Object.keys(extra).length > 0) {
    meta.extra = extra;
  }
  return meta;
}

function writeMetadataToWrapper(wrapper: XmlElementNode, metadata?: NodeMetadata): void {
  if (!metadata) return;
  if (metadata.code_ref !== undefined) wrapper.attrs.code_ref = metadata.code_ref;
  if (metadata.status !== undefined) wrapper.attrs.status = metadata.status;
  if (metadata.human_state !== undefined) wrapper.attrs.human_state = metadata.human_state;
  if (metadata.agent_reply !== undefined) wrapper.attrs.agent_reply = metadata.agent_reply;
  if (metadata.spec !== undefined) wrapper.attrs.spec = metadata.spec;
  if (metadata.owner !== undefined) wrapper.attrs.owner = metadata.owner;
  if (metadata.agent !== undefined) wrapper.attrs.agent = metadata.agent;
  if (metadata.proposal_id !== undefined) wrapper.attrs.proposal_id = metadata.proposal_id;
  if (metadata.proposal_summary !== undefined) {
    wrapper.attrs.proposal_summary = metadata.proposal_summary;
  }
  if (metadata.severity !== undefined) wrapper.attrs.severity = metadata.severity;
  if (metadata.target_id !== undefined) wrapper.attrs.target_id = metadata.target_id;
  if (metadata.actor_role !== undefined) wrapper.attrs.actor_role = metadata.actor_role;
  if (metadata.hitl_policy !== undefined) wrapper.attrs.hitl_policy = metadata.hitl_policy;
  if (metadata.trigger_type !== undefined) wrapper.attrs.trigger_type = metadata.trigger_type;
  if (metadata.fallback_action !== undefined) wrapper.attrs.fallback_action = metadata.fallback_action;
  if (metadata.sla !== undefined) wrapper.attrs.sla = metadata.sla;
  if (metadata.tags !== undefined) {
    if (metadata.tags.length > 0) {
      wrapper.attrs.tags = metadata.tags.join(',');
    } else {
      delete wrapper.attrs.tags;
    }
  }
  if (metadata.extra) {
    for (const [k, v] of Object.entries(metadata.extra)) {
      if (k !== 'id' && k !== 'label') {
        wrapper.attrs[k] = v;
      }
    }
  }
}

function hasAnyMetadata(metadata?: NodeMetadata): boolean {
  if (!metadata) return false;
  return Boolean(
    metadata.code_ref ||
      metadata.status ||
      metadata.human_state ||
      metadata.agent_reply ||
      metadata.spec ||
      metadata.owner ||
      metadata.agent ||
      metadata.proposal_id ||
      metadata.proposal_summary ||
      metadata.severity ||
      metadata.target_id ||
      metadata.actor_role !== undefined ||
      metadata.hitl_policy !== undefined ||
      metadata.trigger_type !== undefined ||
      metadata.fallback_action !== undefined ||
      metadata.sla !== undefined ||
      (metadata.tags && metadata.tags.length > 0) ||
      (metadata.extra && Object.keys(metadata.extra).length > 0),
  );
}

function getGeometry(cell: XmlElementNode): Geometry | undefined {
  const geo = findChildElement(cell, 'mxGeometry');
  if (!geo) return undefined;
  const x = Number(geo.attrs.x ?? 0);
  const y = Number(geo.attrs.y ?? 0);
  const width = Number(geo.attrs.width ?? 0);
  const height = Number(geo.attrs.height ?? 0);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

function stripHtmlTags(label: string): string {
  // Keep plain text labels untouched; preserve simple readability when labels contain HTML breaks.
  return label;
}

function inferLayerKind(handle: CellHandle, name: string): LayerKind {
  const explicit = handle.wrapper?.attrs.qbotdraw_layer_kind;
  if (
    explicit === 'base' ||
    explicit === 'review' ||
    explicit === 'proposal' ||
    explicit === 'human' ||
    explicit === 'custom'
  ) {
    return explicit;
  }
  if (handle.id === '1') return 'base';
  if (handle.id.startsWith('layer-review-') || /^review\s*:/i.test(name)) return 'review';
  if (handle.id.startsWith('layer-proposal-') || /^proposal\s*:/i.test(name)) return 'proposal';
  if (handle.id.startsWith('layer-human-') || /^human\s*:/i.test(name) || name.includes('人类标注')) {
    return 'human';
  }
  return 'custom';
}

function resolveModelElement(
  diagramEl: XmlElementNode,
  decompress?: (encoded: string) => string,
): XmlElementNode {
  const direct = findChildElement(diagramEl, 'mxGraphModel');
  if (direct) return direct;

  const text = getElementText(diagramEl).trim();
  if (!text) {
    // Empty diagram: synthesize minimal model
    return createEmptyModelElement();
  }
  if (text.startsWith('<mxGraphModel')) {
    const parsed = parseXml(text);
    return parsed.root;
  }
  if (decompress) {
    const inflated = decompress(text);
    const parsed = parseXml(inflated);
    return parsed.root;
  }
  throw new CompressedDiagramError(
    diagramEl.attrs.id ?? 'unknown',
    diagramEl.attrs.name ?? 'Unnamed',
  );
}

function parseGraphPage(
  pageId: string,
  pageName: string,
  modelEl: XmlElementNode,
): GraphPage {
  const rootEl = findChildElement(modelEl, 'root');
  const handles = rootEl ? getCellHandles(rootEl) : [];

  const handleById = new Map<string, CellHandle>();
  for (const h of handles) {
    handleById.set(h.id, h);
  }

  const layers: GraphLayer[] = [];
  const layerIds = new Set<string>();

  for (const h of handles) {
    if (h.id === '0') continue;
    const parent = h.cell.attrs.parent;
    const isVertex = h.cell.attrs.vertex === '1';
    const isEdge = h.cell.attrs.edge === '1';
    if (parent === '0' && !isVertex && !isEdge) {
      const name =
        h.wrapper?.attrs.label ??
        h.cell.attrs.value ??
        (h.id === '1' ? 'Background' : `Layer ${h.id}`);
      const kind = inferLayerKind(h, name);
      const styleProps = parseStyle(h.cell.attrs.style);
      layers.push({
        id: h.id,
        name,
        visible: h.cell.attrs.visible !== '0',
        locked: styleProps.locked === '1' ? true : undefined,
        kind,
        agent: h.wrapper?.attrs.agent,
        color: h.wrapper?.attrs.qbotdraw_color,
      });
      layerIds.add(h.id);
    }
  }

  if (layers.length === 0) {
    layers.push({ id: '1', name: 'Background', visible: true, kind: 'base' });
    layerIds.add('1');
  }

  const layerKindById = new Map(layers.map((l) => [l.id, l.kind]));

  function resolveLayerId(parentId: string | undefined): string {
    let curr = parentId ?? '1';
    const visited = new Set<string>();
    while (curr && !visited.has(curr)) {
      if (layerIds.has(curr)) return curr;
      visited.add(curr);
      const parentHandle = handleById.get(curr);
      if (!parentHandle) break;
      curr = parentHandle.cell.attrs.parent ?? '1';
    }
    return layers[0]?.id ?? '1';
  }

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  for (const h of handles) {
    if (h.id === '0' || layerIds.has(h.id)) continue;
    const isVertex = h.cell.attrs.vertex === '1';
    const isEdge = h.cell.attrs.edge === '1';
    const parentId = h.cell.attrs.parent ?? '1';
    const layerId = resolveLayerId(parentId);
    const layerKind = layerKindById.get(layerId) ?? 'base';
    const style = h.cell.attrs.style;
    const styleProps = parseStyle(style);
    const label = stripHtmlTags(h.wrapper?.attrs.label ?? h.cell.attrs.value ?? '');
    const metadata = extractMetadata(h.wrapper);

    const isProposal =
      h.wrapper?.attrs.qbotdraw_proposal === '1' ||
      metadata.status === 'draft' ||
      (Boolean(metadata.proposal_id) && styleProps.dashed === '1');

    if (isEdge) {
      const source = h.cell.attrs.source ?? '';
      const target = h.cell.attrs.target ?? '';
      const edgeKind = h.wrapper?.attrs.qbotdraw_edge_kind ?? inferEdgeKindFromStyle(style);
      const waypoints = readEdgeWaypoints(h.cell);
      const isHumanConnector =
        h.wrapper?.attrs.qbotdraw_human === '1' ||
        layerKind === 'human' ||
        Boolean(metadata.tags?.includes(HUMAN_OPINION_TAG));
      const hasPendingTerminal = Boolean(
        h.wrapper?.attrs.pending_source || h.wrapper?.attrs.pending_target,
      );
      if (
        !source && !target && !isHumanConnector && !hasPendingTerminal &&
        edgeKind === undefined && !waypoints
      ) {
        continue;
      }
      const isReviewConnector =
        !isHumanConnector &&
        (h.wrapper?.attrs.qbotdraw_review === '1' || layerKind === 'review');
      edges.push({
        id: h.id,
        label: label || undefined,
        source,
        target,
        edgeKind,
        waypoints,
        layerId,
        parentId,
        style,
        isProposal: isProposal || undefined,
        isReviewConnector: isReviewConnector || undefined,
        isHumanConnector: isHumanConnector || undefined,
        metadata,
      });
    } else if (isVertex) {
      const kind =
        h.wrapper?.attrs.qbotdraw_kind ?? inferNodeKindFromStyle(style);
      const isHumanAnnotation =
        h.wrapper?.attrs.qbotdraw_human === '1' ||
        kind === HUMAN_ANNOTATION_KIND ||
        Boolean(metadata.tags?.includes(HUMAN_OPINION_TAG)) ||
        (layerKind === 'human' && isVertex);
      const isReviewNote =
        !isHumanAnnotation &&
        (h.wrapper?.attrs.qbotdraw_review === '1' ||
          (layerKind === 'review' && kind === 'note'));
      nodes.push({
        id: h.id,
        label,
        kind,
        layerId,
        parentId,
        geometry: getGeometry(h.cell),
        style,
        isProposal: isProposal || undefined,
        isReviewNote: isReviewNote || undefined,
        isHumanAnnotation: isHumanAnnotation || undefined,
        metadata,
      });
    }
  }

  // Dynamically sync each human annotation's target_id from its attached connector arrow(s)
  const regularNodeIds = new Set(
    nodes.filter((n) => !n.isHumanAnnotation).map((n) => n.id),
  );
  for (const node of nodes) {
    if (!node.isHumanAnnotation) continue;
    const attachedEdges = edges.filter(
      (e) =>
        (e.isHumanConnector || e.layerId === node.layerId) &&
        (e.source === node.id || e.target === node.id),
    );
    if (attachedEdges.length === 0) continue;
    let boundTargetId: string | undefined;
    for (const edge of attachedEdges) {
      const otherId = edge.source === node.id ? edge.target : edge.source;
      if (otherId && regularNodeIds.has(otherId)) {
        boundTargetId = otherId;
        break;
      }
    }
    if (boundTargetId) {
      node.metadata.target_id = boundTargetId;
    } else {
      delete node.metadata.target_id;
    }
  }

  const pageMeta: Record<string, string> = { ...modelEl.attrs };

  return {
    id: pageId,
    name: pageName,
    layers,
    nodes,
    edges,
    pageMeta: Object.keys(pageMeta).length > 0 ? pageMeta : undefined,
  };
}

/**
 * Parses Draw.io XML (`<mxfile>` or standalone `<mxGraphModel>`) into a
 * validated `CanvasSnapshot` Semantic Graph IR.
 */
export function parseMxGraphXml(
  xml: string,
  options: ParseMxGraphOptions = {},
): CanvasSnapshot {
  const doc = parseXml(xml);
  const pages: GraphPage[] = [];

  if (doc.root.name === 'mxfile') {
    const diagrams = findChildElements(doc.root, 'diagram');
    if (diagrams.length === 0) {
      pages.push(parseGraphPage('page-1', 'Page-1', createEmptyModelElement()));
    } else {
      diagrams.forEach((diagramEl, idx) => {
        const pageId = diagramEl.attrs.id ?? `page-${idx + 1}`;
        const pageName = diagramEl.attrs.name ?? `Page-${idx + 1}`;
        const modelEl = resolveModelElement(diagramEl, options.decompress);
        pages.push(parseGraphPage(pageId, pageName, modelEl));
      });
    }
  } else if (doc.root.name === 'mxGraphModel') {
    pages.push(parseGraphPage('page-1', 'Page-1', doc.root));
  } else {
    throw new Error(`Unsupported Draw.io XML root element <${doc.root.name}>`);
  }

  const activePageId =
    options.activePageId && pages.some((p) => p.id === options.activePageId)
      ? options.activePageId
      : pages[0]!.id;

  return CanvasSnapshotSchema.parse({
    schemaVersion: '1.0',
    docId: options.docId,
    docTitle: options.docTitle,
    activePageId,
    pages,
    selectedIds: options.selectedIds ?? [],
    capturedAt: options.capturedAt,
    revision: options.revision,
  });
}

function createEmptyModelElement(pageMeta?: Record<string, string>): XmlElementNode {
  const attrs: Record<string, string> = {
    dx: '1000',
    dy: '600',
    grid: '1',
    gridSize: '10',
    guides: '1',
    tooltips: '1',
    connect: '1',
    arrows: '1',
    fold: '1',
    page: '1',
    pageScale: '1',
    pageWidth: '850',
    pageHeight: '1100',
    math: '0',
    shadow: '0',
    ...(pageMeta ?? {}),
  };

  return {
    type: 'element',
    name: 'mxGraphModel',
    attrs,
    children: [
      {
        type: 'element',
        name: 'root',
        attrs: {},
        children: [
          { type: 'element', name: 'mxCell', attrs: { id: '0' }, children: [] },
          {
            type: 'element',
            name: 'mxCell',
            attrs: { id: '1', parent: '0' },
            children: [],
          },
        ],
      },
    ],
  };
}

/**
 * Creates a clean, empty, uncompressed `<mxfile>` XML document.
 */
export function createEmptyMxFileXml(
  pageName = 'Page-1',
  pageId = 'page-1',
): string {
  const doc: XmlDocument = {
    prolog: [],
    epilog: [],
    root: {
      type: 'element',
      name: 'mxfile',
      attrs: {
        host: 'qbotdraw',
        type: 'embed',
        compressed: 'false',
      },
      children: [
        {
          type: 'element',
          name: 'diagram',
          attrs: { id: pageId, name: pageName },
          children: [createEmptyModelElement()],
        },
      ],
    },
  };
  return serializeXml(doc);
}

/**
 * Serializes a `CanvasSnapshot` Semantic Graph IR to a valid uncompressed
 * Draw.io `<mxfile>` XML document.
 */
export function serializeCanvasSnapshot(snapshot: CanvasSnapshot): string {
  const parsed = CanvasSnapshotSchema.parse(snapshot);
  const diagramNodes: XmlElementNode[] = parsed.pages.map((page) => {
    const rootChildren: XmlElementNode[] = [
      { type: 'element', name: 'mxCell', attrs: { id: '0' }, children: [] },
    ];

    const layers =
      page.layers.length > 0
        ? page.layers
        : [{ id: '1', name: 'Background', visible: true, kind: 'base' as const }];

    for (const layer of layers) {
      const cellAttrs: Record<string, string> = { parent: '0' };
      if (!layer.visible) cellAttrs.visible = '0';
      if (layer.locked) cellAttrs.style = 'locked=1;';

      const needsWrapper =
        layer.kind !== 'base' || Boolean(layer.agent) || Boolean(layer.color);
      if (needsWrapper) {
        const wrapperAttrs: Record<string, string> = {
          id: layer.id,
          label: layer.name,
          qbotdraw_layer_kind: layer.kind,
        };
        if (layer.agent) wrapperAttrs.agent = layer.agent;
        if (layer.color) wrapperAttrs.qbotdraw_color = layer.color;
        rootChildren.push({
          type: 'element',
          name: 'object',
          attrs: wrapperAttrs,
          children: [
            { type: 'element', name: 'mxCell', attrs: cellAttrs, children: [] },
          ],
        });
      } else {
        const attrs: Record<string, string> = {
          id: layer.id,
          ...cellAttrs,
        };
        if (layer.id !== '1' || layer.name !== 'Background') {
          attrs.value = layer.name;
        }
        rootChildren.push({
          type: 'element',
          name: 'mxCell',
          attrs,
          children: [],
        });
      }
    }

    for (const node of page.nodes) {
      const preset = getNodePreset(node.kind);
      const geo = node.geometry ?? {
        x: 100,
        y: 100,
        width: preset.width,
        height: preset.height,
      };
      const style =
        node.style ??
        (node.isProposal
          ? applyDraftStyle(preset.style, false, isZoneLikeKind(node.kind))
          : preset.style);

      const cellEl: XmlElementNode = {
        type: 'element',
        name: 'mxCell',
        attrs: {
          style,
          vertex: '1',
          parent: node.parentId || node.layerId || '1',
        },
        children: [
          {
            type: 'element',
            name: 'mxGeometry',
            attrs: {
              x: String(geo.x),
              y: String(geo.y),
              width: String(geo.width),
              height: String(geo.height),
              as: 'geometry',
            },
            children: [],
          },
        ],
      };

      const needsWrapper =
        hasAnyMetadata(node.metadata) ||
        Boolean(node.isProposal) ||
        Boolean(node.isReviewNote) ||
        Boolean(node.isHumanAnnotation) ||
        (node.kind && node.kind !== 'generic');

      if (needsWrapper) {
        const wrapper: XmlElementNode = {
          type: 'element',
          name: 'object',
          attrs: {
            id: node.id,
            label: node.label,
          },
          children: [cellEl],
        };
        if (node.kind && node.kind !== 'generic') {
          wrapper.attrs.qbotdraw_kind = node.kind;
        }
        if (node.isProposal) wrapper.attrs.qbotdraw_proposal = '1';
        if (node.isReviewNote) wrapper.attrs.qbotdraw_review = '1';
        if (node.isHumanAnnotation) wrapper.attrs.qbotdraw_human = '1';
        writeMetadataToWrapper(wrapper, node.metadata);
        rootChildren.push(wrapper);
      } else {
        cellEl.attrs = {
          id: node.id,
          value: node.label,
          ...cellEl.attrs,
        };
        rootChildren.push(cellEl);
      }
    }

    const vertexGeoById = new Map<string, Geometry>();
    let contentBottom = Number.NEGATIVE_INFINITY;
    let contentLeft = Number.POSITIVE_INFINITY;
    for (const node of page.nodes) {
      if (!node.geometry) continue;
      vertexGeoById.set(node.id, node.geometry);
      contentBottom = Math.max(contentBottom, node.geometry.y + node.geometry.height);
      contentLeft = Math.min(contentLeft, node.geometry.x);
    }
    let floatingSlot = 0;
    const serializerFreeSpot = (): { x: number; y: number } => {
      const base = Number.isFinite(contentBottom)
        ? { x: contentLeft, y: contentBottom + 80 }
        : { x: 100, y: 100 };
      return { x: base.x, y: base.y + floatingSlot++ * 40 };
    };

    for (const edge of page.edges) {
      const baseEdgeStyle = getEdgePreset(edge.edgeKind).style;
      const style =
        edge.style ??
        (edge.isProposal
          ? applyDraftStyle(baseEdgeStyle, true)
          : baseEdgeStyle);

      const cellEl: XmlElementNode = {
        type: 'element',
        name: 'mxCell',
        attrs: {
          style,
          edge: '1',
          parent: edge.parentId || edge.layerId || '1',
          ...(edge.source ? { source: edge.source } : {}),
          ...(edge.target ? { target: edge.target } : {}),
        },
        children: [
          {
            type: 'element',
            name: 'mxGeometry',
            attrs: { relative: '1', as: 'geometry' },
            children: [],
          },
        ],
      };
      if (edge.waypoints !== undefined) writeEdgeWaypoints(cellEl, edge.waypoints);
      placeFloatingEdgeEnds(
        cellEl,
        !edge.source && Boolean(edge.metadata.extra?.pending_source),
        !edge.target && Boolean(edge.metadata.extra?.pending_target),
        (id) => vertexGeoById.get(id),
        serializerFreeSpot,
      );

      const needsWrapper =
        hasAnyMetadata(edge.metadata) ||
        edge.edgeKind !== undefined ||
        Boolean(edge.isProposal) ||
        Boolean(edge.isReviewConnector) ||
        Boolean(edge.isHumanConnector);

      if (needsWrapper) {
        const wrapper: XmlElementNode = {
          type: 'element',
          name: 'object',
          attrs: {
            id: edge.id,
            label: edge.label ?? '',
          },
          children: [cellEl],
        };
        if (edge.isProposal) wrapper.attrs.qbotdraw_proposal = '1';
        if (edge.isReviewConnector) wrapper.attrs.qbotdraw_review = '1';
        if (edge.isHumanConnector) wrapper.attrs.qbotdraw_human = '1';
        writeMetadataToWrapper(wrapper, edge.metadata);
        if (edge.edgeKind !== undefined) wrapper.attrs.qbotdraw_edge_kind = edge.edgeKind;
        rootChildren.push(wrapper);
      } else {
        cellEl.attrs = {
          id: edge.id,
          ...(edge.label ? { value: edge.label } : {}),
          ...cellEl.attrs,
        };
        rootChildren.push(cellEl);
      }
    }

    const modelEl = createEmptyModelElement(page.pageMeta);
    const rootEl = findChildElement(modelEl, 'root')!;
    rootEl.children = rootChildren;

    return {
      type: 'element',
      name: 'diagram',
      attrs: { id: page.id, name: page.name },
      children: [modelEl],
    };
  });

  const doc: XmlDocument = {
    prolog: [],
    epilog: [],
    root: {
      type: 'element',
      name: 'mxfile',
      attrs: {
        host: 'qbotdraw',
        type: 'embed',
        compressed: 'false',
      },
      children: diagramNodes,
    },
  };
  return serializeXml(doc);
}

// ---------------------------------------------------------------------------
// Non-Destructive GraphPatch Applier
// ---------------------------------------------------------------------------

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'item'
  );
}

function makeUniqueId(prefix: string, existingIds: Set<string>): string {
  let i = 1;
  while (existingIds.has(`${prefix}-${i}`)) {
    i++;
  }
  const id = `${prefix}-${i}`;
  existingIds.add(id);
  return id;
}

function promoteCellToObject(rootEl: XmlElementNode, handle: CellHandle): XmlElementNode {
  if (handle.wrapper) return handle.wrapper;

  const id = handle.cell.attrs.id ?? handle.id;
  const value = handle.cell.attrs.value ?? '';
  delete handle.cell.attrs.id;
  delete handle.cell.attrs.value;

  const wrapper: XmlElementNode = {
    type: 'element',
    name: 'object',
    attrs: {
      id,
      label: value,
    },
    children: [handle.cell],
  };

  const idx = rootEl.children.indexOf(handle.container);
  if (idx !== -1) {
    rootEl.children[idx] = wrapper;
  }
  handle.container = wrapper;
  handle.wrapper = wrapper;
  return wrapper;
}

function setHandleLabel(handle: CellHandle, label: string): void {
  if (handle.wrapper) {
    handle.wrapper.attrs.label = label;
  } else {
    handle.cell.attrs.value = label;
  }
}

function ensureGeometry(cell: XmlElementNode, defaults: Geometry): XmlElementNode {
  let geo = findChildElement(cell, 'mxGeometry');
  if (!geo) {
    geo = {
      type: 'element',
      name: 'mxGeometry',
      attrs: {
        x: String(defaults.x),
        y: String(defaults.y),
        width: String(defaults.width),
        height: String(defaults.height),
        as: 'geometry',
      },
      children: [],
    };
    cell.children.push(geo);
  }
  return geo;
}

function computeAutoPosition(
  handles: CellHandle[],
  width: number,
  height: number,
  nearNodeId?: string,
  direction: 'right' | 'down' | 'left' | 'up' = 'right',
): { x: number; y: number } {
  const gap = 80;
  const boxes: Geometry[] = [];
  let anchor: Geometry | undefined;

  for (const h of handles) {
    if (h.cell.attrs.vertex !== '1') continue;
    const g = getGeometry(h.cell);
    if (!g) continue;
    boxes.push(g);
    if (nearNodeId && h.id === nearNodeId) {
      anchor = g;
    }
  }

  let candidate: { x: number; y: number };
  if (anchor) {
    switch (direction) {
      case 'right':
        candidate = { x: anchor.x + anchor.width + gap, y: anchor.y };
        break;
      case 'left':
        candidate = { x: anchor.x - width - gap, y: anchor.y };
        break;
      case 'down':
        candidate = { x: anchor.x, y: anchor.y + anchor.height + gap };
        break;
      case 'up':
        candidate = { x: anchor.x, y: anchor.y - height - gap };
        break;
    }
  } else if (boxes.length > 0) {
    let maxRight = 0;
    let minY = Number.POSITIVE_INFINITY;
    for (const b of boxes) {
      if (b.x + b.width > maxRight) maxRight = b.x + b.width;
      if (b.y < minY) minY = b.y;
    }
    candidate = { x: maxRight + gap, y: Number.isFinite(minY) ? minY : 80 };
  } else {
    candidate = { x: 100, y: 100 };
  }

  // Nudge vertically if overlapping an existing node
  const overlaps = (x: number, y: number): boolean =>
    boxes.some(
      (b) =>
        x < b.x + b.width + 16 &&
        x + width + 16 > b.x &&
        y < b.y + b.height + 16 &&
        y + height + 16 > b.y,
    );

  let guard = 0;
  while (overlaps(candidate.x, candidate.y) && guard < 20) {
    candidate = { x: candidate.x, y: candidate.y + height + 32 };
    guard++;
  }

  return candidate;
}

function ensureReviewLayer(
  rootEl: XmlElementNode,
  handles: CellHandle[],
  agent: string,
  layerName?: string,
  customColor?: string,
): CellHandle {
  const slug = slugify(agent);
  const layerId = `layer-review-${slug}`;
  const existing = handles.find((h) => h.id === layerId);
  if (existing) return existing;

  const theme = getAgentReviewTheme(agent, customColor);
  const label = layerName ?? `Review: ${agent}`;
  const cellEl: XmlElementNode = {
    type: 'element',
    name: 'mxCell',
    attrs: { parent: '0' },
    children: [],
  };
  const wrapper: XmlElementNode = {
    type: 'element',
    name: 'object',
    attrs: {
      id: layerId,
      label,
      qbotdraw_layer_kind: 'review',
      agent,
      qbotdraw_color: theme.stroke,
    },
    children: [cellEl],
  };

  // Insert right after existing layer definitions (parent="0") for clean mxGraph ordering
  let insertIdx = rootEl.children.length;
  for (let i = rootEl.children.length - 1; i >= 0; i--) {
    const child = rootEl.children[i];
    if (child?.type !== 'element') continue;
    const inner = isWrapperElement(child)
      ? findChildElement(child, 'mxCell')
      : child.name === 'mxCell'
        ? child
        : undefined;
    if (inner && (inner.attrs.id === '0' || inner.attrs.parent === '0')) {
      insertIdx = i + 1;
      break;
    }
  }
  rootEl.children.splice(insertIdx, 0, wrapper);
  const handle: CellHandle = { container: wrapper, cell: cellEl, wrapper, id: layerId };
  handles.push(handle);
  return handle;
}

function ensureHumanLayer(
  rootEl: XmlElementNode,
  handles: CellHandle[],
  layerName?: string,
): CellHandle {
  const existing = handles.find((h) => h.id === HUMAN_LAYER_ID);
  if (existing) return existing;

  const cellEl: XmlElementNode = {
    type: 'element',
    name: 'mxCell',
    attrs: { parent: '0' },
    children: [],
  };
  const wrapper: XmlElementNode = {
    type: 'element',
    name: 'object',
    attrs: {
      id: HUMAN_LAYER_ID,
      label: layerName ?? HUMAN_LAYER_NAME,
      qbotdraw_layer_kind: 'human',
      qbotdraw_color: HUMAN_ANNOTATION_THEME.stroke,
    },
    children: [cellEl],
  };

  let insertIdx = rootEl.children.length;
  for (let i = rootEl.children.length - 1; i >= 0; i--) {
    const child = rootEl.children[i];
    if (child?.type !== 'element') continue;
    const inner = isWrapperElement(child)
      ? findChildElement(child, 'mxCell')
      : child.name === 'mxCell'
        ? child
        : undefined;
    if (inner && (inner.attrs.id === '0' || inner.attrs.parent === '0')) {
      insertIdx = i + 1;
      break;
    }
  }
  rootEl.children.splice(insertIdx, 0, wrapper);
  const handle: CellHandle = { container: wrapper, cell: cellEl, wrapper, id: HUMAN_LAYER_ID };
  handles.push(handle);
  return handle;
}

/** Length of the visible stub drawn for an edge end whose terminal does not resolve. */
const FLOATING_EDGE_LENGTH = 160;

type EdgeEnd = 'source' | 'target';
const EDGE_ENDS: readonly EdgeEnd[] = ['source', 'target'];

function ensureEdgeGeometry(cell: XmlElementNode): XmlElementNode {
  let geo = findChildElement(cell, 'mxGeometry');
  if (!geo) {
    geo = {
      type: 'element',
      name: 'mxGeometry',
      attrs: { relative: '1', as: 'geometry' },
      children: [],
    };
    cell.children.push(geo);
  }
  return geo;
}

function findWaypointArray(geo: XmlElementNode): XmlElementNode | undefined {
  return findChildElements(geo, 'Array').find((array) => array.attrs.as === 'points');
}

function readEdgeWaypoints(cell: XmlElementNode): GraphEdge['waypoints'] {
  const geo = findChildElement(cell, 'mxGeometry');
  const array = geo && findWaypointArray(geo);
  if (!array) return undefined;

  const waypoints = findChildElements(array, 'mxPoint')
    .map(({ attrs }) => ({ x: Number(attrs.x ?? 0), y: Number(attrs.y ?? 0) }))
    .filter(({ x, y }) => Number.isFinite(x) && Number.isFinite(y));
  return waypoints.length > 0 ? waypoints : undefined;
}

function writeEdgeWaypoints(cell: XmlElementNode, waypoints: NonNullable<GraphEdge['waypoints']>): void {
  const geo = waypoints.length > 0 ? ensureEdgeGeometry(cell) : findChildElement(cell, 'mxGeometry');
  if (!geo) return;
  const existing = findWaypointArray(geo);
  if (waypoints.length === 0) {
    if (existing) geo.children.splice(geo.children.indexOf(existing), 1);
    return;
  }

  const array: XmlElementNode = existing ?? {
    type: 'element',
    name: 'Array',
    attrs: { as: 'points' },
    children: [],
  };
  array.children = waypoints.map(({ x, y }) => ({
    type: 'element',
    name: 'mxPoint',
    attrs: { x: String(x), y: String(y) },
    children: [],
  }));
  if (!existing) geo.children.push(array);
}

function resolveEdgeBaseStyle(edgeKind?: string, themeId?: DiagramThemeId): string {
  return getEdgePreset(edgeKind, themeId).style;
}

function findTerminalPoint(
  geo: XmlElementNode,
  as: 'sourcePoint' | 'targetPoint',
): XmlElementNode | undefined {
  return findChildElements(geo, 'mxPoint').find((p) => p.attrs.as === as);
}

/** Replaces (or removes, when `point` is undefined) an edge's sourcePoint/targetPoint. */
function setEdgeTerminalPoint(
  cell: XmlElementNode,
  as: 'sourcePoint' | 'targetPoint',
  point: { x: number; y: number } | undefined,
): void {
  const geo = point ? ensureEdgeGeometry(cell) : findChildElement(cell, 'mxGeometry');
  if (!geo) return;
  const existing = findTerminalPoint(geo, as);
  if (existing) geo.children.splice(geo.children.indexOf(existing), 1);
  if (!point) return;
  const el: XmlElementNode = {
    type: 'element',
    name: 'mxPoint',
    attrs: { x: String(Math.round(point.x)), y: String(Math.round(point.y)), as },
    children: [],
  };
  if (as === 'sourcePoint') {
    const tp = findTerminalPoint(geo, 'targetPoint');
    const idx = tp ? geo.children.indexOf(tp) : -1;
    if (idx !== -1) {
      geo.children.splice(idx, 0, el);
      return;
    }
  }
  geo.children.push(el);
}

/**
 * Gives unresolved edge ends an explicit sourcePoint/targetPoint so the edge
 * is drawn visibly instead of collapsing to the origin. A floating end is
 * placed FLOATING_EDGE_LENGTH px horizontally from the resolved end (floating
 * source to the left of the target, floating target to the right of the
 * source); with nothing to anchor to, a horizontal stub is placed at `freeSpot`.
 */
function placeFloatingEdgeEnds(
  cell: XmlElementNode,
  floatSource: boolean,
  floatTarget: boolean,
  vertexGeometry: (id: string) => Geometry | undefined,
  freeSpot: () => { x: number; y: number },
): void {
  if (!floatSource && !floatTarget) return;
  const L = FLOATING_EDGE_LENGTH;
  const geoEl = findChildElement(cell, 'mxGeometry');
  const pointOf = (as: 'sourcePoint' | 'targetPoint'): { x: number; y: number } | undefined => {
    const p = geoEl ? findTerminalPoint(geoEl, as) : undefined;
    if (!p) return undefined;
    const x = Number(p.attrs.x ?? 0);
    const y = Number(p.attrs.y ?? 0);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
  };
  const geoOf = (id: string | undefined): Geometry | undefined => (id ? vertexGeometry(id) : undefined);

  if (floatSource && floatTarget) {
    const spot = freeSpot();
    setEdgeTerminalPoint(cell, 'sourcePoint', spot);
    setEdgeTerminalPoint(cell, 'targetPoint', { x: spot.x + L, y: spot.y });
    return;
  }
  if (floatSource) {
    const tg = geoOf(cell.attrs.target);
    const tp = pointOf('targetPoint');
    const sp = tg
      ? { x: tg.x - L, y: tg.y + tg.height / 2 }
      : tp
        ? { x: tp.x - L, y: tp.y }
        : freeSpot();
    setEdgeTerminalPoint(cell, 'sourcePoint', sp);
    return;
  }
  const sg = geoOf(cell.attrs.source);
  const sp = pointOf('sourcePoint');
  let tp: { x: number; y: number };
  if (sg) {
    tp = { x: sg.x + sg.width + L, y: sg.y + sg.height / 2 };
  } else if (sp) {
    tp = { x: sp.x + L, y: sp.y };
  } else {
    const spot = freeSpot();
    tp = { x: spot.x + L, y: spot.y };
  }
  setEdgeTerminalPoint(cell, 'targetPoint', tp);
}

function findVertexHandle(handles: CellHandle[], id: string): CellHandle | undefined {
  return handles.find((h) => h.id === id && h.cell.attrs.vertex === '1');
}

function isProposalHandle(handle: CellHandle): boolean {
  // Human annotation cards/connectors are never agent draft elements, even when
  // they carry proposal bookkeeping such as `pending_proposal`.
  if (handle.wrapper?.attrs.qbotdraw_human === '1') return false;
  if (handle.wrapper?.attrs.qbotdraw_proposal === '1') return true;
  if (handle.wrapper?.attrs.status === 'draft') return true;
  if (handle.wrapper?.attrs.proposal_id) {
    const style = parseStyle(handle.cell.attrs.style);
    if (style.dashed === '1') return true;
  }
  return false;
}

/** Finds the layer handle (direct child of cell "0") that contains `handle`. */
function findLayerHandle(handles: CellHandle[], handle: CellHandle): CellHandle | undefined {
  const byId = new Map(handles.map((h) => [h.id, h]));
  let curr = handle.cell.attrs.parent;
  const visited = new Set<string>();
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const parent = byId.get(curr);
    if (!parent) return undefined;
    const attrs = parent.cell.attrs;
    if (attrs.parent === '0' && attrs.vertex !== '1' && attrs.edge !== '1') return parent;
    curr = attrs.parent;
  }
  return undefined;
}

function hasHumanOpinionTag(handle: CellHandle): boolean {
  const tags = handle.wrapper?.attrs.tags;
  return Boolean(tags && tags.split(',').some((t) => t.trim() === HUMAN_OPINION_TAG));
}

function isZoneLikeKind(kind?: string): boolean {
  if (!kind) return false;
  const normalized = kind.toLowerCase();
  return normalized === 'group' || normalized === 'container';
}

function isZoneLikeHandle(handle: CellHandle): boolean {
  const kind = handle.wrapper?.attrs.qbotdraw_kind ?? inferNodeKindFromStyle(handle.cell.attrs.style);
  return isZoneLikeKind(kind);
}

function rectsOverlap(a: Geometry, b: Geometry): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function rectArea(g: Geometry): number {
  return Math.max(0, g.width) * Math.max(0, g.height);
}

/**
 * Inserts (or repositions) a cell element inside `<root>` according to explicit
 * `zOrder` or safe anti-occlusion fallback for zone/container nodes overlapping
 * existing business nodes. Regular nodes without `zOrder` keep default top order.
 */
function placeElementWithZOrder(
  rootEl: XmlElementNode,
  el: XmlElementNode,
  options: {
    parentId: string;
    zOrder?: NodeZOrder;
    isZoneLike: boolean;
    geometry?: Geometry;
    selfId?: string;
  },
): void {
  const existingIdx = rootEl.children.indexOf(el);
  if (existingIdx !== -1) {
    rootEl.children.splice(existingIdx, 1);
  }

  if (options.zOrder === 'front') {
    rootEl.children.push(el);
    return;
  }

  const currentHandles = getCellHandles(rootEl);
  const cell0 = currentHandles.find((h) => h.id === '0');
  const cell0Floor = cell0 ? rootEl.children.indexOf(cell0.container) + 1 : 0;
  const parentHandle = currentHandles.find((h) => h.id === options.parentId);
  const parentFloor = parentHandle ? rootEl.children.indexOf(parentHandle.container) + 1 : 0;
  const minIndex = Math.max(cell0Floor, parentFloor);

  const siblings = currentHandles.filter(
    (h) =>
      h.id !== options.selfId &&
      h.id !== '0' &&
      h.cell.attrs.parent === options.parentId &&
      (h.cell.attrs.vertex === '1' || h.cell.attrs.edge === '1'),
  );

  if (options.zOrder === 'back') {
    let lastLargerOuterZone: CellHandle | undefined;
    if (options.geometry) {
      const targetGeo = options.geometry;
      const targetArea = rectArea(targetGeo);
      for (const s of siblings) {
        if (!isZoneLikeHandle(s)) continue;
        const sGeo = getGeometry(s.cell);
        if (sGeo && rectsOverlap(sGeo, targetGeo) && rectArea(sGeo) > targetArea) {
          lastLargerOuterZone = s;
        }
      }
    }
    const floorIdx = lastLargerOuterZone
      ? Math.max(minIndex, rootEl.children.indexOf(lastLargerOuterZone.container) + 1)
      : minIndex;
    const firstSibling = siblings.find((s) => rootEl.children.indexOf(s.container) >= floorIdx);
    if (firstSibling) {
      rootEl.children.splice(rootEl.children.indexOf(firstSibling.container), 0, el);
    } else if (lastLargerOuterZone) {
      rootEl.children.splice(floorIdx, 0, el);
    } else {
      rootEl.children.push(el);
    }
    return;
  }

  if (!options.isZoneLike || !options.geometry) {
    rootEl.children.push(el);
    return;
  }

  const targetGeo = options.geometry;
  const targetArea = rectArea(targetGeo);
  const overlapsRegularVertex = siblings.some((s) => {
    if (isZoneLikeHandle(s) || s.cell.attrs.vertex !== '1') return false;
    const sGeo = getGeometry(s.cell);
    return Boolean(sGeo && rectsOverlap(sGeo, targetGeo));
  });

  if (!overlapsRegularVertex) {
    rootEl.children.push(el);
    return;
  }

  const anchorSibling = siblings.find((s) => {
    if (rootEl.children.indexOf(s.container) < minIndex) return false;
    const sGeo = getGeometry(s.cell);
    if (!sGeo || !rectsOverlap(sGeo, targetGeo)) return false;
    if (!isZoneLikeHandle(s) && s.cell.attrs.vertex === '1') return true;
    return isZoneLikeHandle(s) && rectArea(sGeo) < targetArea;
  });

  if (anchorSibling) {
    rootEl.children.splice(rootEl.children.indexOf(anchorSibling.container), 0, el);
  } else {
    rootEl.children.push(el);
  }
}

/** Same test the parser uses for `GraphNode.isHumanAnnotation`. */
function isHumanAnnotationHandle(handles: CellHandle[], handle: CellHandle): boolean {
  if (handle.cell.attrs.vertex !== '1') return false;
  if (handle.wrapper?.attrs.qbotdraw_human === '1') return true;
  const kind = handle.wrapper?.attrs.qbotdraw_kind ?? inferNodeKindFromStyle(handle.cell.attrs.style);
  if (kind === HUMAN_ANNOTATION_KIND) return true;
  if (hasHumanOpinionTag(handle)) return true;
  const layer = findLayerHandle(handles, handle);
  if (!layer) return false;
  const layerName = layer.wrapper?.attrs.label ?? layer.cell.attrs.value ?? '';
  return inferLayerKind(layer, layerName) === 'human';
}

/** Connector edges attached to a human annotation card. */
function findHumanConnectorHandles(handles: CellHandle[], card: CellHandle): CellHandle[] {
  const cardLayer = findLayerHandle(handles, card);
  return handles.filter((h) => {
    if (h.cell.attrs.edge !== '1') return false;
    if (h.cell.attrs.source !== card.id && h.cell.attrs.target !== card.id) return false;
    if (h.wrapper?.attrs.qbotdraw_human === '1' || hasHumanOpinionTag(h)) return true;
    return Boolean(cardLayer) && findLayerHandle(handles, h) === cardLayer;
  });
}

/** Collapses whitespace, trims and caps a reply at `max` chars (appending `…` when cut). */
function normalizeAgentReply(raw: string, max = HUMAN_ANNOTATION_REPLY_MAX_CHARS): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Appends `suffix` to `reply` once, keeping the result within the reply cap. */
function appendReplySuffix(reply: string, suffix: string): string {
  const marker = suffix.trim();
  if (reply.includes(marker)) return reply;
  if (!reply) return marker;
  const max = HUMAN_ANNOTATION_REPLY_MAX_CHARS;
  if (reply.length + suffix.length <= max) return `${reply}${suffix}`;
  const room = Math.max(0, max - suffix.length - 1);
  return `${reply.slice(0, room).trimEnd()}…${suffix}`;
}

export const HUMAN_DRAFT_REJECTED_SUFFIX = ' （草稿已被驳回）';

interface HumanAnnotationTransition {
  state: HumanAnnotationState;
  agentReply?: string;
  agent?: string;
  proposalId?: string;
  /** Appended once to the (new or kept) reply. */
  replySuffix?: string;
}

/**
 * Single implementation of a human annotation state change: writes
 * `human_state`, merges the state theme into the card and connector styles
 * (keeping user geometry and unrelated style keys), and maintains
 * `agent_reply` / `reply_agent` / `pending_proposal`. Returns warnings.
 */
function transitionHumanAnnotation(
  rootEl: XmlElementNode,
  handles: CellHandle[],
  card: CellHandle,
  t: HumanAnnotationTransition,
): string[] {
  const warnings: string[] = [];
  const wrapper = promoteCellToObject(rootEl, card);
  const attrs = wrapper.attrs;
  attrs.human_state = t.state;
  card.cell.attrs.style = mergeStyle(
    card.cell.attrs.style,
    parseStyle(buildHumanAnnotationStyle(t.state)),
  );

  if (t.agentReply !== undefined) {
    const reply = normalizeAgentReply(t.agentReply);
    if (reply) attrs.agent_reply = reply;
    else delete attrs.agent_reply;
  } else if (t.state === 'draft' || t.state === 'sending') {
    delete attrs.agent_reply;
  }
  if (t.replySuffix) {
    attrs.agent_reply = appendReplySuffix(attrs.agent_reply ?? '', t.replySuffix);
  }

  if (t.agent !== undefined) {
    const agent = t.agent.trim();
    if (agent) attrs[HUMAN_REPLY_AGENT_ATTR] = agent;
  }

  if (t.state === 'proposed') {
    if (t.proposalId) {
      attrs[HUMAN_PENDING_PROPOSAL_ATTR] = t.proposalId;
    } else if (!attrs[HUMAN_PENDING_PROPOSAL_ATTR]) {
      warnings.push(
        `set_human_annotation_state: annotation "${card.id}" is "proposed" without a proposalId; it cannot be auto-resolved when the proposal is accepted or rejected.`,
      );
    }
  } else {
    if (t.proposalId) {
      warnings.push(
        `set_human_annotation_state: proposalId "${t.proposalId}" ignored for annotation "${card.id}" because state is "${t.state}" (only "proposed" tracks a pending proposal).`,
      );
    }
    delete attrs[HUMAN_PENDING_PROPOSAL_ATTR];
  }

  const connectorPatch = parseStyle(buildHumanConnectorStyle(t.state));
  for (const edge of findHumanConnectorHandles(handles, card)) {
    edge.cell.attrs.style = mergeStyle(edge.cell.attrs.style, connectorPatch);
  }
  return warnings;
}

/**
 * After accept/reject touched `proposalIds`, moves `proposed` cards whose
 * pending proposal has no draft elements left: accept → resolved,
 * reject → feedback (reply suffixed with HUMAN_DRAFT_REJECTED_SUFFIX).
 * Returns true when any card changed.
 */
function settleProposedHumanAnnotations(
  rootEl: XmlElementNode,
  handles: CellHandle[],
  proposalIds: Set<string>,
  outcome: 'accepted' | 'rejected',
  warnings: string[],
): boolean {
  let changed = false;
  for (const pid of proposalIds) {
    const remaining = handles.some(
      (h) => isProposalHandle(h) && h.wrapper?.attrs.proposal_id === pid,
    );
    if (remaining) continue;
    const cards = handles.filter(
      (h) =>
        h.wrapper?.attrs[HUMAN_PENDING_PROPOSAL_ATTR] === pid &&
        h.wrapper.attrs.human_state === 'proposed' &&
        isHumanAnnotationHandle(handles, h),
    );
    for (const card of cards) {
      warnings.push(
        ...transitionHumanAnnotation(
          rootEl,
          handles,
          card,
          outcome === 'accepted'
            ? { state: 'resolved' }
            : { state: 'feedback', replySuffix: HUMAN_DRAFT_REJECTED_SUFFIX },
        ),
      );
      changed = true;
    }
  }
  return changed;
}

/**
 * Applies a deterministic `GraphPatch` directly onto existing Draw.io XML
 * (`<mxfile>` or `<mxGraphModel>`), preserving untouched coordinates, waypoints,
 * custom `<object>` metadata, and unaffected layers/pages.
 */
export function applyGraphPatchToXml(
  xml: string,
  rawPatch: GraphPatch,
  options: { activePageId?: string; decompress?: (encoded: string) => string } = {},
): PatchApplyResult {
  const patch = GraphPatchSchema.parse(rawPatch);
  const doc = parseXml(xml);

  const wasStandaloneModel = doc.root.name === 'mxGraphModel';
  const hasAddPage = patch.ops.some((op) => op.op === 'add_page');

  if (wasStandaloneModel && hasAddPage) {
    const originalModel = doc.root;
    doc.root = {
      type: 'element',
      name: 'mxfile',
      attrs: { host: 'qbotdraw', type: 'embed', compressed: 'false' },
      children: [
        {
          type: 'element',
          name: 'diagram',
          attrs: { id: 'page-1', name: 'Page-1' },
          children: [originalModel],
        },
      ],
    };
  }

  interface PageRef {
    id: string;
    name: string;
    diagramEl?: XmlElementNode;
    modelEl: XmlElementNode;
    rootEl: XmlElementNode;
  }

  function loadPages(): PageRef[] {
    if (doc.root.name === 'mxGraphModel') {
      let rootEl = findChildElement(doc.root, 'root');
      if (!rootEl) {
        const fresh = createEmptyModelElement();
        rootEl = findChildElement(fresh, 'root')!;
        doc.root.children.push(rootEl);
      }
      return [{ id: 'page-1', name: 'Page-1', modelEl: doc.root, rootEl }];
    }
    if (doc.root.name !== 'mxfile') {
      throw new Error(`Unsupported Draw.io XML root element <${doc.root.name}>`);
    }
    const diagrams = findChildElements(doc.root, 'diagram');
    return diagrams.map((diagramEl, idx) => {
      const id = diagramEl.attrs.id ?? `page-${idx + 1}`;
      const name = diagramEl.attrs.name ?? `Page-${idx + 1}`;
      const modelEl = resolveModelElement(diagramEl, options.decompress);
      // Ensure resolved model is embedded uncompressed inside diagramEl
      if (!findChildElement(diagramEl, 'mxGraphModel')) {
        diagramEl.children = [modelEl];
      }
      let rootEl = findChildElement(modelEl, 'root');
      if (!rootEl) {
        const fresh = createEmptyModelElement();
        rootEl = findChildElement(fresh, 'root')!;
        modelEl.children.push(rootEl);
      }
      return { id, name, diagramEl, modelEl, rootEl };
    });
  }

  let pages = loadPages();
  const defaultPageId =
    options.activePageId && pages.some((p) => p.id === options.activePageId)
      ? options.activePageId
      : pages[0]?.id ?? 'page-1';

  const createdIds: string[] = [];
  const deletedIds: string[] = [];
  const affectedPages = new Set<string>();
  const warnings: string[] = [];
  let appliedOps = 0;

  function resolvePage(pageId?: string): PageRef | undefined {
    const targetId = pageId ?? defaultPageId;
    const found = pages.find((p) => p.id === targetId);
    if (!found) {
      warnings.push(`Page "${targetId}" not found; skipping operation.`);
    }
    return found;
  }

  function removeHandle(rootEl: XmlElementNode, handles: CellHandle[], id: string): boolean {
    const idx = handles.findIndex((h) => h.id === id);
    if (idx === -1) return false;
    const [removed] = handles.splice(idx, 1);
    if (removed) {
      const childIdx = rootEl.children.indexOf(removed.container);
      if (childIdx !== -1) rootEl.children.splice(childIdx, 1);
      deletedIds.push(id);
    }
    return true;
  }

  function canDeleteInPatchMode(handle: CellHandle, kind: 'node' | 'edge'): boolean {
    if (patch.mode !== 'draft' || isProposalHandle(handle)) return true;
    warnings.push(`draft mode: refusing to delete confirmed ${kind} "${handle.id}".`);
    return false;
  }

  for (const op of patch.ops) {
    if (op.op === 'add_page') {
      const addPageOp: AddPageOp = op;
      const existingPageIds = new Set(pages.map((p) => p.id));
      const newPageId =
        addPageOp.id && !existingPageIds.has(addPageOp.id)
          ? addPageOp.id
          : makeUniqueId('page', existingPageIds);

      let newModelEl: XmlElementNode;
      if (addPageOp.cloneFromPageId) {
        const sourcePage = pages.find((p) => p.id === addPageOp.cloneFromPageId);
        if (!sourcePage) {
          warnings.push(
            `cloneFromPageId "${addPageOp.cloneFromPageId}" not found; created empty page "${newPageId}".`,
          );
          newModelEl = createEmptyModelElement();
        } else {
          newModelEl = cloneXmlElement(sourcePage.modelEl);
        }
      } else {
        newModelEl = createEmptyModelElement();
      }

      const newDiagram: XmlElementNode = {
        type: 'element',
        name: 'diagram',
        attrs: { id: newPageId, name: addPageOp.name },
        children: [newModelEl],
      };
      doc.root.children.push(newDiagram);
      pages = loadPages();
      createdIds.push(newPageId);
      affectedPages.add(newPageId);
      appliedOps++;
      continue;
    }

    const page = resolvePage(op.pageId ?? patch.pageId);
    if (!page) continue;
    const handles = getCellHandles(page.rootEl);
    const existingIds = new Set(handles.map((h) => h.id));
    const vertexGeometry = (id: string): Geometry | undefined => {
      const h = findVertexHandle(handles, id);
      return h ? getGeometry(h.cell) : undefined;
    };
    const freeSpot = (): { x: number; y: number } => {
      const spot = computeAutoPosition(handles, FLOATING_EDGE_LENGTH, 40);
      return { x: spot.x, y: spot.y + 20 };
    };
    const currentPage = page;
    const otherPageHint = (id: string): string => {
      const matches = pages.filter(
        (p) =>
          p.id !== currentPage.id &&
          getCellHandles(p.rootEl).some((h) => h.id === id && h.cell.attrs.vertex === '1'),
      );
      if (matches.length === 0) return '';
      const where = matches.map((p) => `page "${p.id}" ("${p.name}")`).join(', ');
      return ` "${id}" exists on ${where} — set pageId on the op or patch if you meant that page.`;
    };

    switch (op.op) {
      case 'add_node': {
        const nodeOp: AddNodeOp = op;
        const id =
          nodeOp.id && !existingIds.has(nodeOp.id)
            ? nodeOp.id
            : makeUniqueId(nodeOp.id ?? 'node', existingIds);
        existingIds.add(id);

        const preset = getNodePreset(nodeOp.kind, patch.themeId);
        const width = nodeOp.size?.width ?? preset.width;
        const height = nodeOp.size?.height ?? preset.height;
        const pos =
          nodeOp.position ??
          computeAutoPosition(
            handles,
            width,
            height,
            nodeOp.nearNodeId,
            nodeOp.direction ?? 'right',
          );

        const isDraft = nodeOp.proposal ?? patch.mode === 'draft';
        const isZoneLike =
          isZoneLikeKind(nodeOp.kind) || isZoneLikeKind(inferNodeKindFromStyle(nodeOp.style));
        let style = nodeOp.style ?? preset.style;
        if (isDraft) {
          style = applyDraftStyle(style, false, isZoneLike);
        }
        if (nodeOp.stylePatch) {
          style = mergeStyle(style, nodeOp.stylePatch);
        }

        const parentId = nodeOp.parentId ?? nodeOp.layerId ?? '1';
        const cellEl: XmlElementNode = {
          type: 'element',
          name: 'mxCell',
          attrs: {
            style,
            vertex: '1',
            parent: parentId,
          },
          children: [
            {
              type: 'element',
              name: 'mxGeometry',
              attrs: {
                x: String(pos.x),
                y: String(pos.y),
                width: String(width),
                height: String(height),
                as: 'geometry',
              },
              children: [],
            },
          ],
        };

        const proposalSummary = isDraft
          ? (nodeOp.metadata?.proposal_summary ?? patch.summary)
          : nodeOp.metadata?.proposal_summary;
        const mergedMeta: NodeMetadata = {
          ...(nodeOp.metadata ?? {}),
          ...(isDraft ? { status: nodeOp.metadata?.status ?? 'draft' } : {}),
          ...(nodeOp.proposalId || isDraft
            ? { proposal_id: nodeOp.proposalId ?? nodeOp.metadata?.proposal_id ?? patch.patchId }
            : {}),
          ...(proposalSummary ? { proposal_summary: proposalSummary } : {}),
          ...(nodeOp.agent || patch.author
            ? { agent: nodeOp.agent ?? nodeOp.metadata?.agent ?? patch.author }
            : {}),
        };

        const needsWrapper =
          isDraft || hasAnyMetadata(mergedMeta) || Boolean(nodeOp.kind);

        let insertedEl: XmlElementNode;
        if (needsWrapper) {
          const wrapper: XmlElementNode = {
            type: 'element',
            name: 'object',
            attrs: {
              id,
              label: nodeOp.label,
            },
            children: [cellEl],
          };
          if (nodeOp.kind) wrapper.attrs.qbotdraw_kind = nodeOp.kind;
          if (isDraft) wrapper.attrs.qbotdraw_proposal = '1';
          writeMetadataToWrapper(wrapper, mergedMeta);
          insertedEl = wrapper;
        } else {
          cellEl.attrs = { id, value: nodeOp.label, ...cellEl.attrs };
          insertedEl = cellEl;
        }
        placeElementWithZOrder(page.rootEl, insertedEl, {
          parentId,
          zOrder: nodeOp.zOrder,
          isZoneLike,
          geometry: { x: pos.x, y: pos.y, width, height },
          selfId: id,
        });

        createdIds.push(id);
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'update_node': {
        const updateOp: UpdateNodeOp = op;
        const handle = handles.find((h) => h.id === updateOp.id);
        if (!handle) {
          warnings.push(`update_node: node "${updateOp.id}" not found on page "${page.id}".`);
          break;
        }
        if (updateOp.label !== undefined) {
          setHandleLabel(handle, updateOp.label);
        }
        if (updateOp.parentId !== undefined) {
          handle.cell.attrs.parent = updateOp.parentId;
        } else if (updateOp.layerId !== undefined) {
          handle.cell.attrs.parent = updateOp.layerId;
        }
        if (updateOp.style !== undefined) {
          handle.cell.attrs.style = updateOp.style;
        }
        if (updateOp.stylePatch) {
          handle.cell.attrs.style = mergeStyle(handle.cell.attrs.style, updateOp.stylePatch);
        }
        if (updateOp.position || updateOp.size) {
          const current = getGeometry(handle.cell) ?? {
            x: 100,
            y: 100,
            width: 150,
            height: 60,
          };
          const geo = ensureGeometry(handle.cell, current);
          if (updateOp.position) {
            geo.attrs.x = String(updateOp.position.x);
            geo.attrs.y = String(updateOp.position.y);
          }
          if (updateOp.size) {
            geo.attrs.width = String(updateOp.size.width);
            geo.attrs.height = String(updateOp.size.height);
          }
        }
        if (updateOp.kind || hasAnyMetadata(updateOp.metadata)) {
          const wrapper = promoteCellToObject(page.rootEl, handle);
          if (updateOp.kind) wrapper.attrs.qbotdraw_kind = updateOp.kind;
          writeMetadataToWrapper(wrapper, updateOp.metadata);
        }
        if (updateOp.zOrder !== undefined) {
          placeElementWithZOrder(page.rootEl, handle.container, {
            parentId: handle.cell.attrs.parent ?? '1',
            zOrder: updateOp.zOrder,
            isZoneLike: isZoneLikeHandle(handle),
            geometry: getGeometry(handle.cell),
            selfId: handle.id,
          });
        }
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'delete_node': {
        const delOp: DeleteNodeOp = op;
        const handle = handles.find((h) => h.id === delOp.id);
        if (!handle) {
          warnings.push(`delete_node: node "${delOp.id}" not found on page "${page.id}".`);
          break;
        }
        if (!canDeleteInPatchMode(handle, 'node')) break;
        removeHandle(page.rootEl, handles, handle.id);
        if (delOp.cascadeEdges !== false) {
          const incidentEdges = handles.filter(
            (h) =>
              h.cell.attrs.edge === '1' &&
              (h.cell.attrs.source === delOp.id || h.cell.attrs.target === delOp.id),
          );
          for (const edge of incidentEdges) {
            if (canDeleteInPatchMode(edge, 'edge')) removeHandle(page.rootEl, handles, edge.id);
          }
        }
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'add_edge': {
        const edgeOp: AddEdgeOp = op;
        const id =
          edgeOp.id && !existingIds.has(edgeOp.id)
            ? edgeOp.id
            : makeUniqueId(edgeOp.id ?? 'edge', existingIds);
        existingIds.add(id);

        const floatSource = !findVertexHandle(handles, edgeOp.source);
        const floatTarget = !findVertexHandle(handles, edgeOp.target);
        for (const end of EDGE_ENDS) {
          if (end === 'source' ? !floatSource : !floatTarget) continue;
          const terminalId = edgeOp[end];
          warnings.push(
            `add_edge "${id}": ${end} "${terminalId}" does not exist on page "${page.id}"; edge created with a floating ${end} end.` +
              otherPageHint(terminalId),
          );
        }

        const isDraft = edgeOp.proposal ?? patch.mode === 'draft';
        let style = edgeOp.style ?? resolveEdgeBaseStyle(edgeOp.edgeKind, patch.themeId);
        if (isDraft) {
          style = applyDraftStyle(style, true);
        }
        if (edgeOp.stylePatch) {
          style = mergeStyle(style, edgeOp.stylePatch);
        }

        const parentId = edgeOp.parentId ?? edgeOp.layerId ?? '1';
        const cellEl: XmlElementNode = {
          type: 'element',
          name: 'mxCell',
          attrs: {
            style,
            edge: '1',
            parent: parentId,
            ...(floatSource ? {} : { source: edgeOp.source }),
            ...(floatTarget ? {} : { target: edgeOp.target }),
          },
          children: [
            {
              type: 'element',
              name: 'mxGeometry',
              attrs: { relative: '1', as: 'geometry' },
              children: [],
            },
          ],
        };
        if (edgeOp.waypoints !== undefined) writeEdgeWaypoints(cellEl, edgeOp.waypoints);
        placeFloatingEdgeEnds(cellEl, floatSource, floatTarget, vertexGeometry, freeSpot);

        const proposalSummary = isDraft
          ? (edgeOp.metadata?.proposal_summary ?? patch.summary)
          : edgeOp.metadata?.proposal_summary;
        const mergedMeta: NodeMetadata = {
          ...(edgeOp.metadata ?? {}),
          ...(isDraft ? { status: edgeOp.metadata?.status ?? 'draft' } : {}),
          ...(edgeOp.proposalId || isDraft
            ? { proposal_id: edgeOp.proposalId ?? edgeOp.metadata?.proposal_id ?? patch.patchId }
            : {}),
          ...(proposalSummary ? { proposal_summary: proposalSummary } : {}),
          ...(edgeOp.agent || patch.author
            ? { agent: edgeOp.agent ?? edgeOp.metadata?.agent ?? patch.author }
            : {}),
        };

        const needsWrapper =
          isDraft || hasAnyMetadata(mergedMeta) || floatSource || floatTarget ||
          edgeOp.edgeKind !== undefined;
        if (needsWrapper) {
          const wrapper: XmlElementNode = {
            type: 'element',
            name: 'object',
            attrs: {
              id,
              label: edgeOp.label ?? '',
            },
            children: [cellEl],
          };
          if (isDraft) wrapper.attrs.qbotdraw_proposal = '1';
          writeMetadataToWrapper(wrapper, mergedMeta);
          if (edgeOp.edgeKind !== undefined) wrapper.attrs.qbotdraw_edge_kind = edgeOp.edgeKind;
          // Preserve the intended terminal ids so the edge can be re-attached later.
          if (floatSource) wrapper.attrs.pending_source = edgeOp.source;
          if (floatTarget) wrapper.attrs.pending_target = edgeOp.target;
          page.rootEl.children.push(wrapper);
        } else {
          cellEl.attrs = {
            id,
            ...(edgeOp.label ? { value: edgeOp.label } : {}),
            ...cellEl.attrs,
          };
          page.rootEl.children.push(cellEl);
        }

        createdIds.push(id);
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'update_edge': {
        const updateOp: UpdateEdgeOp = op;
        const handle = handles.find((h) => h.id === updateOp.id);
        if (!handle) {
          warnings.push(`update_edge: edge "${updateOp.id}" not found on page "${page.id}".`);
          break;
        }
        if (updateOp.label !== undefined) setHandleLabel(handle, updateOp.label);
        const newlyFloating = { source: false, target: false };
        for (const end of EDGE_ENDS) {
          const terminalId = updateOp[end];
          if (terminalId === undefined) continue;
          const pointAs = end === 'source' ? 'sourcePoint' : 'targetPoint';
          if (findVertexHandle(handles, terminalId)) {
            handle.cell.attrs[end] = terminalId;
            if (handle.wrapper) delete handle.wrapper.attrs[`pending_${end}`];
            setEdgeTerminalPoint(handle.cell, pointAs, undefined);
          } else {
            delete handle.cell.attrs[end];
            const wrapper = promoteCellToObject(page.rootEl, handle);
            wrapper.attrs[`pending_${end}`] = terminalId;
            newlyFloating[end] = true;
            warnings.push(
              `update_edge "${updateOp.id}": ${end} "${terminalId}" does not exist on page "${page.id}"; edge now has a floating ${end} end.` +
                otherPageHint(terminalId),
            );
          }
        }
        placeFloatingEdgeEnds(
          handle.cell,
          newlyFloating.source,
          newlyFloating.target,
          vertexGeometry,
          freeSpot,
        );
        if (updateOp.parentId !== undefined) {
          handle.cell.attrs.parent = updateOp.parentId;
        } else if (updateOp.layerId !== undefined) {
          handle.cell.attrs.parent = updateOp.layerId;
        }
        if (updateOp.edgeKind !== undefined) {
          const base = updateOp.style ?? resolveEdgeBaseStyle(updateOp.edgeKind, patch.themeId);
          handle.cell.attrs.style = isProposalHandle(handle) ? applyDraftStyle(base, true) : base;
        } else if (updateOp.style !== undefined) {
          handle.cell.attrs.style = updateOp.style;
        }
        if (updateOp.stylePatch) {
          handle.cell.attrs.style = mergeStyle(handle.cell.attrs.style, updateOp.stylePatch);
        }
        if (updateOp.waypoints !== undefined) writeEdgeWaypoints(handle.cell, updateOp.waypoints);
        if (updateOp.edgeKind !== undefined || hasAnyMetadata(updateOp.metadata)) {
          const wrapper = promoteCellToObject(page.rootEl, handle);
          writeMetadataToWrapper(wrapper, updateOp.metadata);
          if (updateOp.edgeKind !== undefined) wrapper.attrs.qbotdraw_edge_kind = updateOp.edgeKind;
        }
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'delete_edge': {
        const delOp: DeleteEdgeOp = op;
        const handle = handles.find((h) => h.id === delOp.id);
        if (!handle) {
          warnings.push(`delete_edge: edge "${delOp.id}" not found on page "${page.id}".`);
          break;
        }
        if (!canDeleteInPatchMode(handle, 'edge')) break;
        removeHandle(page.rootEl, handles, handle.id);
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'add_review_note': {
        const reviewOp: AddReviewNoteOp = op;
        const reviewLayer = ensureReviewLayer(
          page.rootEl,
          handles,
          reviewOp.agent,
          reviewOp.layerName,
          reviewOp.color,
        );
        existingIds.add(reviewLayer.id);

        const noteId =
          reviewOp.id && !existingIds.has(reviewOp.id)
            ? reviewOp.id
            : makeUniqueId(`review-${slugify(reviewOp.agent)}`, existingIds);
        existingIds.add(noteId);

        const noteWidth = 230;
        const noteHeight = 110;
        const pos =
          reviewOp.position ??
          computeAutoPosition(handles, noteWidth, noteHeight, reviewOp.targetId, 'right');

        const severityTag = (reviewOp.severity ?? 'suggestion').toUpperCase();
        const header = reviewOp.title
          ? `[${reviewOp.agent} | ${severityTag}] ${reviewOp.title}`
          : `[${reviewOp.agent} | ${severityTag}]`;
        const fullLabel = `${header}\n${reviewOp.body}`;

        const noteCell: XmlElementNode = {
          type: 'element',
          name: 'mxCell',
          attrs: {
            style: buildReviewNoteStyle(reviewOp.agent, reviewOp.color),
            vertex: '1',
            parent: reviewLayer.id,
          },
          children: [
            {
              type: 'element',
              name: 'mxGeometry',
              attrs: {
                x: String(pos.x),
                y: String(pos.y),
                width: String(noteWidth),
                height: String(noteHeight),
                as: 'geometry',
              },
              children: [],
            },
          ],
        };

        const noteWrapper: XmlElementNode = {
          type: 'element',
          name: 'object',
          attrs: {
            id: noteId,
            label: fullLabel,
            status: 'review',
            agent: reviewOp.agent,
            severity: reviewOp.severity ?? 'suggestion',
            qbotdraw_kind: 'note',
            qbotdraw_review: '1',
            ...(reviewOp.targetId ? { target_id: reviewOp.targetId } : {}),
          },
          children: [noteCell],
        };
        page.rootEl.children.push(noteWrapper);
        createdIds.push(noteId);

        // Attach a subtle dashed callout edge on the SAME review layer if target exists
        if (reviewOp.targetId && handles.some((h) => h.id === reviewOp.targetId)) {
          const connId = makeUniqueId(`review-link-${slugify(reviewOp.agent)}`, existingIds);
          const connCell: XmlElementNode = {
            type: 'element',
            name: 'mxCell',
            attrs: {
              style: buildReviewConnectorStyle(reviewOp.agent, reviewOp.color),
              edge: '1',
              parent: reviewLayer.id,
              source: noteId,
              target: reviewOp.targetId,
            },
            children: [
              {
                type: 'element',
                name: 'mxGeometry',
                attrs: { relative: '1', as: 'geometry' },
                children: [],
              },
            ],
          };
          const connWrapper: XmlElementNode = {
            type: 'element',
            name: 'object',
            attrs: {
              id: connId,
              label: '',
              agent: reviewOp.agent,
              qbotdraw_review: '1',
              target_id: reviewOp.targetId,
            },
            children: [connCell],
          };
          page.rootEl.children.push(connWrapper);
          createdIds.push(connId);
        }

        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'add_human_annotation': {
        const annOp: AddHumanAnnotationOp = op;
        const humanLayer = ensureHumanLayer(page.rootEl, handles, annOp.layerName);
        existingIds.add(humanLayer.id);

        const noteId =
          annOp.id && !existingIds.has(annOp.id)
            ? annOp.id
            : makeUniqueId('human-note', existingIds);
        existingIds.add(noteId);

        const hasTarget = Boolean(annOp.targetId && handles.some((h) => h.id === annOp.targetId));
        if (annOp.targetId && !hasTarget) {
          warnings.push(
            `add_human_annotation: target "${annOp.targetId}" not found on page "${page.id}"; placed with free-pointing arrow.`,
          );
        }

        const noteWidth = 240;
        const noteHeight = 104;
        const pos =
          annOp.position ??
          computeAutoPosition(
            handles,
            noteWidth,
            noteHeight,
            hasTarget ? annOp.targetId : undefined,
            'right',
          );

        const trimmedText = annOp.text.trim();
        const label = trimmedText || HUMAN_ANNOTATION_PLACEHOLDER;
        const tag = annOp.tag?.trim() || HUMAN_OPINION_TAG;
        const author = annOp.author?.trim() || 'user';

        const noteCell: XmlElementNode = {
          type: 'element',
          name: 'mxCell',
          attrs: {
            style: buildHumanAnnotationStyle('draft'),
            vertex: '1',
            parent: humanLayer.id,
          },
          children: [
            {
              type: 'element',
              name: 'mxGeometry',
              attrs: {
                x: String(pos.x),
                y: String(pos.y),
                width: String(noteWidth),
                height: String(noteHeight),
                as: 'geometry',
              },
              children: [],
            },
          ],
        };

        const noteWrapper: XmlElementNode = {
          type: 'element',
          name: 'object',
          attrs: {
            id: noteId,
            label,
            owner: author,
            tags: tag,
            human_state: 'draft',
            qbotdraw_kind: HUMAN_ANNOTATION_KIND,
            qbotdraw_human: '1',
            ...(hasTarget && annOp.targetId ? { target_id: annOp.targetId } : {}),
          },
          children: [noteCell],
        };
        page.rootEl.children.push(noteWrapper);
        handles.push({
          container: noteWrapper,
          cell: noteCell,
          wrapper: noteWrapper,
          id: noteId,
        });
        createdIds.push(noteId);

        const arrowId = makeUniqueId('human-arrow', existingIds);
        const tp = annOp.targetPoint ?? {
          x: Math.max(20, pos.x - 110),
          y: Math.round(pos.y + noteHeight / 2),
        };
        const arrowGeometry: XmlElementNode = hasTarget
          ? {
              type: 'element',
              name: 'mxGeometry',
              attrs: { relative: '1', as: 'geometry' },
              children: [],
            }
          : {
              type: 'element',
              name: 'mxGeometry',
              attrs: { relative: '1', as: 'geometry' },
              children: [
                {
                  type: 'element',
                  name: 'mxPoint',
                  attrs: { x: String(tp.x), y: String(tp.y), as: 'targetPoint' },
                  children: [],
                },
              ],
            };

        const arrowCell: XmlElementNode = {
          type: 'element',
          name: 'mxCell',
          attrs: {
            style: buildHumanConnectorStyle(),
            edge: '1',
            parent: humanLayer.id,
            source: noteId,
            ...(hasTarget && annOp.targetId ? { target: annOp.targetId } : {}),
          },
          children: [arrowGeometry],
        };
        const arrowWrapper: XmlElementNode = {
          type: 'element',
          name: 'object',
          attrs: {
            id: arrowId,
            label: '',
            owner: author,
            tags: tag,
            qbotdraw_human: '1',
            ...(hasTarget && annOp.targetId ? { target_id: annOp.targetId } : {}),
          },
          children: [arrowCell],
        };
        page.rootEl.children.push(arrowWrapper);
        handles.push({
          container: arrowWrapper,
          cell: arrowCell,
          wrapper: arrowWrapper,
          id: arrowId,
        });
        createdIds.push(arrowId);

        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'set_human_annotation_state': {
        const stateOp: SetHumanAnnotationStateOp = op;
        const card = handles.find((h) => h.id === stateOp.id);
        if (!card) {
          const elsewhere = pages.filter((p) => {
            if (p.id === currentPage.id) return false;
            const pageHandles = getCellHandles(p.rootEl);
            return pageHandles.some(
              (h) => h.id === stateOp.id && isHumanAnnotationHandle(pageHandles, h),
            );
          });
          const hint =
            elsewhere.length > 0
              ? ` A human annotation "${stateOp.id}" exists on ${elsewhere
                  .map((p) => `page "${p.id}" ("${p.name}")`)
                  .join(', ')} — set pageId on the op or patch if you meant that page.`
              : '';
          warnings.push(
            `set_human_annotation_state: annotation "${stateOp.id}" not found on page "${page.id}".${hint}`,
          );
          break;
        }
        if (!isHumanAnnotationHandle(handles, card)) {
          warnings.push(
            `set_human_annotation_state: "${stateOp.id}" is not a human annotation; left untouched.`,
          );
          break;
        }
        warnings.push(
          ...transitionHumanAnnotation(page.rootEl, handles, card, {
            state: stateOp.state,
            agentReply: stateOp.agentReply,
            agent: stateOp.agent,
            proposalId: stateOp.proposalId,
          }),
        );
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'accept_proposal': {
        const acceptOp: AcceptProposalOp = op;
        const idFilter = acceptOp.ids ? new Set(acceptOp.ids) : undefined;
        const targets = handles.filter((h) => {
          if (!isProposalHandle(h)) return false;
          if (idFilter && !idFilter.has(h.id)) return false;
          if (acceptOp.proposalId && h.wrapper?.attrs.proposal_id !== acceptOp.proposalId) {
            return false;
          }
          return true;
        });

        if (targets.length === 0) {
          warnings.push(`accept_proposal: no matching draft proposals found on page "${page.id}".`);
          break;
        }

        const acceptedProposalIds = new Set<string>();
        for (const h of targets) {
          const wrapper = promoteCellToObject(page.rootEl, h);
          if (wrapper.attrs.proposal_id) acceptedProposalIds.add(wrapper.attrs.proposal_id);
          const isEdge = h.cell.attrs.edge === '1';
          const kind = wrapper.attrs.qbotdraw_kind;
          const edgeKind = wrapper.attrs.qbotdraw_edge_kind ?? inferEdgeKindFromStyle(h.cell.attrs.style);
          wrapper.attrs.status = 'confirmed';
          delete wrapper.attrs.qbotdraw_proposal;
          delete wrapper.attrs.proposal_summary;
          h.cell.attrs.style = promoteDraftStyleToConfirmed(
            h.cell.attrs.style,
            isEdge ? edgeKind : kind,
            isEdge,
          );
          if (acceptOp.targetLayerId) {
            h.cell.attrs.parent = acceptOp.targetLayerId;
          }
          if (isEdge) {
            for (const end of EDGE_ENDS) {
              const intended = wrapper.attrs[`pending_${end}`];
              if (!intended && h.cell.attrs[end]) continue;
              warnings.push(
                `accept_proposal: edge "${h.id}" was accepted with a floating ${end} end` +
                  (intended ? ` (intended "${intended}").` : '.'),
              );
            }
          }
        }
        settleProposedHumanAnnotations(
          page.rootEl,
          handles,
          acceptedProposalIds,
          'accepted',
          warnings,
        );
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }

      case 'reject_proposal': {
        const rejectOp: RejectProposalOp = op;
        const idFilter = rejectOp.ids ? new Set(rejectOp.ids) : undefined;

        if (idFilter) {
          for (const requestedId of idFilter) {
            const h = handles.find((item) => item.id === requestedId);
            if (h && !isProposalHandle(h)) {
              warnings.push(
                `reject_proposal: "${requestedId}" is not a draft proposal; left untouched.`,
              );
            }
          }
        }

        const targets = handles.filter((h) => {
          if (!isProposalHandle(h)) return false;
          if (idFilter && !idFilter.has(h.id)) return false;
          if (rejectOp.proposalId && h.wrapper?.attrs.proposal_id !== rejectOp.proposalId) {
            return false;
          }
          return true;
        });

        if (targets.length === 0) {
          warnings.push(`reject_proposal: no matching draft proposals found on page "${page.id}".`);
          break;
        }

        const removedNodeIds = new Set<string>();
        const rejectedProposalIds = new Set<string>();
        for (const h of targets) {
          if (h.wrapper?.attrs.proposal_id) rejectedProposalIds.add(h.wrapper.attrs.proposal_id);
          if (h.cell.attrs.vertex === '1') removedNodeIds.add(h.id);
          removeHandle(page.rootEl, handles, h.id);
        }

        // Cascade only draft edges whose source or target was a rejected proposal node.
        if (removedNodeIds.size > 0) {
          const incidentEdges = handles.filter(
            (h) =>
              h.cell.attrs.edge === '1' &&
              (removedNodeIds.has(h.cell.attrs.source ?? '') ||
                removedNodeIds.has(h.cell.attrs.target ?? '')),
          );
          for (const edge of incidentEdges) {
            if (isProposalHandle(edge)) {
              removeHandle(page.rootEl, handles, edge.id);
            } else {
              warnings.push(`reject_proposal: confirmed edge "${edge.id}" left untouched.`);
            }
          }
        }

        settleProposedHumanAnnotations(
          page.rootEl,
          handles,
          rejectedProposalIds,
          'rejected',
          warnings,
        );
        affectedPages.add(page.id);
        appliedOps++;
        break;
      }
    }
  }

  return {
    xml: serializeXml(doc),
    appliedOps,
    createdIds,
    deletedIds,
    affectedPageIds: Array.from(affectedPages),
    warnings,
  };
}

/**
 * Convenience helper: applies a `GraphPatch` to Draw.io XML and returns both
 * the mutated XML and the updated `CanvasSnapshot`.
 */
export function applyGraphPatch(
  xml: string,
  patch: GraphPatch,
  options: ParseMxGraphOptions = {},
): PatchApplyResult & { snapshot: CanvasSnapshot } {
  const result = applyGraphPatchToXml(xml, patch, {
    activePageId: options.activePageId,
    decompress: options.decompress,
  });
  const snapshot = parseMxGraphXml(result.xml, {
    ...options,
    revision: options.revision !== undefined ? options.revision + 1 : undefined,
  });
  return { ...result, snapshot };
}
