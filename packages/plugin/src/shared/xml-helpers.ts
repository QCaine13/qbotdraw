import {
  CanvasSnapshot,
  createEmptyMxFileXml,
  findChildElement,
  findChildElements,
  getAgentReviewTheme,
  GraphEdge,
  GraphLayer,
  GraphNode,
  GraphPage,
  HumanAnnotationState,
  HUMAN_ANNOTATION_PLACEHOLDER,
  HUMAN_OPINION_TAG,
  isHumanAnnotationOpen,
  listHumanAnnotationInfos,
  parseXml,
  serializeCanvasSnapshot,
  serializeXml,
  XmlElementNode,
} from '@qbotdraw/protocol';

export interface DraftProposalGroup {
  proposalId: string;
  isSyntheticId: boolean;
  agent?: string;
  purpose?: string;
  itemLabels: string[];
  nodeIds: string[];
  edgeIds: string[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  summaryLabel: string;
}

export const TRANSIENT_SPOTLIGHT_ID = '__qbotdraw_spotlight__';

export interface ReviewLayerSummary {
  id: string;
  name: string;
  agent: string;
  visible: boolean;
  color: string;
  fillColor: string;
  noteCount: number;
  connectorCount: number;
}

export interface McpConfigSnippets {
  mcpUrl: string;
  antigravityAndClaudeJson: string;
  qbotNodeToml: string;
}

export function stripHtmlForDisplay(raw: string, maxLength = 42): string {
  if (!raw) return '';
  const normalized = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:div|p|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  const firstLine =
    normalized
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .find((line) => line.length > 0) ?? '';

  if (maxLength > 0 && firstLine.length > maxLength) {
    return `${firstLine.slice(0, Math.max(1, maxLength - 1))}…`;
  }
  return firstLine;
}

export function getActivePage(snapshot: CanvasSnapshot | null, pageId?: string): GraphPage | null {
  if (!snapshot || snapshot.pages.length === 0) return null;
  const targetId = pageId ?? snapshot.activePageId;
  return snapshot.pages.find((p) => p.id === targetId) ?? snapshot.pages[0] ?? null;
}

/**
 * Extracts all pending draft proposal nodes/edges on the active page, grouped by
 * `metadata.proposal_id` (falling back to individual cell ids when ungrouped).
 */
export function listPendingProposals(
  snapshot: CanvasSnapshot | null,
  pageId?: string,
): DraftProposalGroup[] {
  const page = getActivePage(snapshot, pageId);
  if (!page) return [];

  const groups = new Map<string, DraftProposalGroup>();

  const ensureGroup = (
    key: string,
    isSyntheticId: boolean,
    agent?: string,
    purpose?: string,
  ): DraftProposalGroup => {
    let g = groups.get(key);
    if (!g) {
      g = {
        proposalId: key,
        isSyntheticId,
        agent,
        purpose,
        itemLabels: [],
        nodeIds: [],
        edgeIds: [],
        nodes: [],
        edges: [],
        summaryLabel: '',
      };
      groups.set(key, g);
    } else {
      if (!g.agent && agent) g.agent = agent;
      if (!g.purpose && purpose) g.purpose = purpose;
    }
    return g;
  };

  for (const node of page.nodes) {
    if (node.isProposal || node.metadata.status === 'draft') {
      const hasProposalId = Boolean(node.metadata.proposal_id);
      const key = node.metadata.proposal_id ?? `cell:${node.id}`;
      const purpose = node.metadata.proposal_summary ?? node.metadata.spec;
      const g = ensureGroup(key, !hasProposalId, node.metadata.agent, purpose);
      g.nodeIds.push(node.id);
      g.nodes.push(node);
      if (node.label) g.itemLabels.push(stripHtmlForDisplay(node.label));
    }
  }

  for (const edge of page.edges) {
    if (edge.isProposal || edge.metadata.status === 'draft') {
      const hasProposalId = Boolean(edge.metadata.proposal_id);
      const key = edge.metadata.proposal_id ?? `cell:${edge.id}`;
      const purpose = edge.metadata.proposal_summary ?? edge.metadata.spec;
      const g = ensureGroup(key, !hasProposalId, edge.metadata.agent, purpose);
      g.edgeIds.push(edge.id);
      g.edges.push(edge);
      if (edge.label) g.itemLabels.push(stripHtmlForDisplay(edge.label));
    }
  }

  const list = Array.from(groups.values());
  for (const group of list) {
    const rawFirst =
      group.nodes[0]?.label ||
      group.edges[0]?.label ||
      (group.edges[0] ? `${group.edges[0].source} → ${group.edges[0].target}` : group.proposalId);
    const firstLabel = stripHtmlForDisplay(rawFirst) || group.proposalId;
    const total = group.nodeIds.length + group.edgeIds.length;
    group.summaryLabel = total > 1 ? `${firstLabel} (+${total - 1})` : firstLabel;
  }

  return list;
}

/**
 * Lists all isolated multi-agent review layers (`kind === 'review'`, `layer-review-*`,
 * or `review:*` / `Review: *`) with color badges and note counts.
 */
export function listReviewLayers(
  snapshot: CanvasSnapshot | null,
  pageId?: string,
): ReviewLayerSummary[] {
  const page = getActivePage(snapshot, pageId);
  if (!page) return [];

  const isReviewLayer = (layer: GraphLayer): boolean =>
    layer.kind !== 'human' &&
    !layer.id.startsWith('layer-human-') &&
    (layer.kind === 'review' ||
      layer.id.startsWith('layer-review-') ||
      /^review\s*:/i.test(layer.name));

  return page.layers.filter(isReviewLayer).map((layer) => {
    const agent =
      layer.agent ??
      layer.name.replace(/^review\s*:\s*/i, '').trim() ??
      layer.id.replace(/^layer-review-/, '');
    const theme = getAgentReviewTheme(agent || layer.name, layer.color);
    const noteCount = page.nodes.filter((n) => n.layerId === layer.id).length;
    const connectorCount = page.edges.filter((e) => e.layerId === layer.id).length;
    return {
      id: layer.id,
      name: layer.name,
      agent: agent || layer.name,
      visible: layer.visible,
      color: layer.color ?? theme.stroke,
      fillColor: theme.fill,
      noteCount,
      connectorCount,
    };
  });
}

export interface HumanAnnotationSummary {
  id: string;
  /** Cleaned display text; the placeholder (`双击输入意见…`) for an empty card. */
  text: string;
  /** True when the card holds no opinion yet (empty or placeholder label). */
  isEmpty: boolean;
  rawLabel: string;
  targetId?: string;
  targetLabel?: string;
  tag: string;
  author: string;
  humanState: HumanAnnotationState;
  agentReply?: string;
  /** Agent that last answered the card (wrapper attr `reply_agent`). */
  replyAgent?: string;
  /** Draft proposal answering a `proposed` card (wrapper attr `pending_proposal`). */
  pendingProposalId?: string;
}

/**
 * Lists every human annotation card on a page (document order, empty cards
 * included) for the Workbench UI. Text clean-up and state/metadata reading come
 * from `listHumanAnnotationInfos` in `@qbotdraw/protocol` so the sidebar and the
 * agent prompt context can never disagree.
 */
export function listHumanAnnotations(
  snapshot: CanvasSnapshot | null,
  pageId?: string,
): HumanAnnotationSummary[] {
  const page = getActivePage(snapshot, pageId);
  if (!snapshot || !page) return [];

  const nodeById = new Map(page.nodes.map((n) => [n.id, n]));
  return listHumanAnnotationInfos(snapshot, { pageId: page.id, includeEmpty: true }).map(
    (info) => {
      const node = nodeById.get(info.id);
      const targetNode = info.targetId ? nodeById.get(info.targetId) : undefined;
      const targetLabel = targetNode
        ? stripHtmlForDisplay(targetNode.label || targetNode.id, 28) || targetNode.id
        : info.targetId;
      return {
        id: info.id,
        text: info.isEmpty ? HUMAN_ANNOTATION_PLACEHOLDER : info.text,
        isEmpty: info.isEmpty,
        rawLabel: node?.label ?? '',
        ...(info.targetId ? { targetId: info.targetId } : {}),
        ...(targetLabel ? { targetLabel } : {}),
        tag: info.tags[0] ?? HUMAN_OPINION_TAG,
        author: info.owner,
        humanState: info.state,
        ...(info.agentReply ? { agentReply: info.agentReply } : {}),
        ...(info.replyAgent ? { replyAgent: info.replyAgent } : {}),
        ...(info.pendingProposalId ? { pendingProposalId: info.pendingProposalId } : {}),
      };
    },
  );
}

/** Open (`draft` / `feedback`) cards first, each group keeping document order. */
export function sortHumanAnnotationsOpenFirst(
  items: readonly HumanAnnotationSummary[],
): HumanAnnotationSummary[] {
  const open = items.filter((i) => isHumanAnnotationOpen(i.humanState));
  const closed = items.filter((i) => !isHumanAnnotationOpen(i.humanState));
  return [...open, ...closed];
}

/** Non-empty cards still waiting for an agent (`draft` / `feedback`). */
export function countOpenHumanAnnotations(items: readonly HumanAnnotationSummary[]): number {
  return items.filter((i) => !i.isEmpty && isHumanAnnotationOpen(i.humanState)).length;
}

function getPageRootElement(docRoot: XmlElementNode, pageId?: string): XmlElementNode | null {
  if (docRoot.name === 'mxGraphModel') {
    return findChildElement(docRoot, 'root') ?? null;
  }
  if (docRoot.name !== 'mxfile') return null;

  const diagrams = findChildElements(docRoot, 'diagram');
  const target =
    (pageId ? diagrams.find((d) => d.attrs.id === pageId) : undefined) ?? diagrams[0];
  if (!target) return null;
  const model = findChildElement(target, 'mxGraphModel');
  return model ? (findChildElement(model, 'root') ?? null) : null;
}

/**
 * Non-destructively sets a Draw.io layer's `visible` attribute in XML without
 * disturbing any node coordinates, waypoints, or `<object>` metadata.
 */
export function setLayerVisibilityInXml(
  xml: string,
  layerId: string,
  visible: boolean,
  pageId?: string,
): { xml: string; changed: boolean } {
  const doc = parseXml(xml);
  const rootEl = getPageRootElement(doc.root, pageId);
  if (!rootEl) return { xml, changed: false };

  let changed = false;
  for (const child of rootEl.children) {
    if (child.type !== 'element') continue;
    let cell: XmlElementNode | undefined;
    let id: string | undefined;

    if (child.name === 'mxCell') {
      cell = child;
      id = child.attrs.id;
    } else if (child.name === 'object' || child.name === 'UserObject') {
      cell = findChildElement(child, 'mxCell');
      id = child.attrs.id ?? cell?.attrs.id;
    }

    if (cell && id === layerId && cell.attrs.parent === '0') {
      if (visible) {
        if (cell.attrs.visible === '0') {
          delete cell.attrs.visible;
          changed = true;
        }
      } else if (cell.attrs.visible !== '0') {
        cell.attrs.visible = '0';
        changed = true;
      }
      break;
    }
  }

  return changed ? { xml: serializeXml(doc), changed: true } : { xml, changed: false };
}

/**
 * Safely clears all notes and connectors belonging to an isolated review layer
 * (refuses to clear base layer `1`), removing the layer itself cleanly.
 */
export function clearReviewLayerInXml(
  xml: string,
  layerId: string,
  pageId?: string,
): { xml: string; removedCount: number } {
  if (layerId === '0' || layerId === '1') {
    return { xml, removedCount: 0 };
  }

  const doc = parseXml(xml);
  const rootEl = getPageRootElement(doc.root, pageId);
  if (!rootEl) return { xml, removedCount: 0 };

  let isAllowedReviewLayer = false;
  for (const child of rootEl.children) {
    if (child.type !== 'element') continue;
    const isWrapper = child.name === 'object' || child.name === 'UserObject';
    const cell = isWrapper ? findChildElement(child, 'mxCell') : child.name === 'mxCell' ? child : undefined;
    const id = isWrapper ? (child.attrs.id ?? cell?.attrs.id) : cell?.attrs.id;
    if (id === layerId && cell?.attrs.parent === '0') {
      const name = (isWrapper ? child.attrs.label : cell.attrs.value) ?? '';
      const kind = isWrapper ? child.attrs.qbotdraw_layer_kind : undefined;
      if (kind === 'review' || layerId.startsWith('layer-review-') || /^review\s*:/i.test(name)) {
        isAllowedReviewLayer = true;
      }
      break;
    }
  }

  if (!isAllowedReviewLayer) {
    return { xml, removedCount: 0 };
  }

  let removedCount = 0;
  rootEl.children = rootEl.children.filter((child) => {
    if (child.type !== 'element') return true;
    const isWrapper = child.name === 'object' || child.name === 'UserObject';
    const cell = isWrapper ? findChildElement(child, 'mxCell') : child.name === 'mxCell' ? child : undefined;
    if (!cell) return true;
    const id = isWrapper ? (child.attrs.id ?? cell.attrs.id) : cell.attrs.id;
    if (id === layerId || cell.attrs.parent === layerId) {
      removedCount++;
      return false;
    }
    return true;
  });

  return { xml: serializeXml(doc), removedCount };
}

/**
 * Creates a clean starter architecture diagram used when the user launches in
 * Offline / Demo fallback mode or wants a quick sandbox canvas.
 */
export function createDemoArchitectureXml(): string {
  return serializeCanvasSnapshot({
    schemaVersion: '1.0',
    docId: 'demo-arch',
    docTitle: 'qbotdraw-demo.drawio',
    activePageId: 'page-1',
    selectedIds: [],
    pages: [
      {
        id: 'page-1',
        name: '架构方案 V1',
        layers: [
          { id: '1', name: '背景层', visible: true, kind: 'base' },
        ],
        nodes: [
          {
            id: 'n-client',
            label: 'Web / 移动端',
            kind: 'actor',
            layerId: '1',
            parentId: '1',
            geometry: { x: 60, y: 140, width: 80, height: 76 },
            metadata: {
              status: 'confirmed',
              spec: '发起带认证的 REST 与 WebSocket 请求',
            },
          },
          {
            id: 'n-gateway',
            label: 'API 网关',
            kind: 'service',
            layerId: '1',
            parentId: '1',
            geometry: { x: 220, y: 146, width: 160, height: 64 },
            metadata: {
              code_ref: 'src/gateway/router.ts:42',
              status: 'confirmed',
              spec: '限流 600 次/分钟，校验 JWT 凭证',
            },
          },
          {
            id: 'n-orders',
            label: '订单服务',
            kind: 'service',
            layerId: '1',
            parentId: '1',
            geometry: { x: 460, y: 146, width: 160, height: 64 },
            metadata: {
              code_ref: 'src/orders/service.ts:18',
              status: 'confirmed',
              spec: '按 request_id 幂等创建订单',
            },
          },
          {
            id: 'n-db',
            label: '订单数据库',
            kind: 'database',
            layerId: '1',
            parentId: '1',
            geometry: { x: 700, y: 138, width: 120, height: 80 },
            metadata: {
              code_ref: 'migrations/001_orders.sql',
              status: 'confirmed',
              spec: 'PostgreSQL 主库存储',
            },
          },
        ],
        edges: [
          {
            id: 'e-1',
            label: 'HTTPS',
            source: 'n-client',
            target: 'n-gateway',
            layerId: '1',
            parentId: '1',
            metadata: { status: 'confirmed' },
          },
          {
            id: 'e-2',
            label: 'gRPC',
            source: 'n-gateway',
            target: 'n-orders',
            layerId: '1',
            parentId: '1',
            metadata: { status: 'confirmed' },
          },
          {
            id: 'e-3',
            label: 'SQL',
            source: 'n-orders',
            target: 'n-db',
            layerId: '1',
            parentId: '1',
            metadata: { status: 'confirmed' },
          },
        ],
      },
    ],
  });
}

export function createBlankOrDemoXml(useDemo = false): string {
  return useDemo ? createDemoArchitectureXml() : createEmptyMxFileXml('Page-1', 'page-1');
}

/**
 * Removes any transient visual spotlight box injected for "在图上查看" so it never
 * pollutes persisted XML, undo history, or Bridge snapshots.
 */
export function stripTransientSpotlightFromXml(xml: string): string {
  if (!xml.includes(TRANSIENT_SPOTLIGHT_ID) && !xml.includes('qbotdraw_transient')) {
    return xml;
  }
  try {
    const doc = parseXml(xml);
    const stripInRoot = (rootEl: XmlElementNode | undefined) => {
      if (!rootEl) return;
      rootEl.children = rootEl.children.filter((child) => {
        if (child.type !== 'element') return true;
        if (child.attrs.id === TRANSIENT_SPOTLIGHT_ID || child.attrs.qbotdraw_transient === '1') {
          return false;
        }
        const inner = findChildElement(child, 'mxCell');
        if (inner && inner.attrs.id === TRANSIENT_SPOTLIGHT_ID) {
          return false;
        }
        return true;
      });
    };

    if (doc.root.name === 'mxGraphModel') {
      stripInRoot(findChildElement(doc.root, 'root'));
    } else if (doc.root.name === 'mxfile') {
      for (const diagram of findChildElements(doc.root, 'diagram')) {
        const model = findChildElement(diagram, 'mxGraphModel');
        stripInRoot(model ? findChildElement(model, 'root') : undefined);
      }
    }
    return serializeXml(doc);
  } catch {
    return xml;
  }
}

/**
 * Injects a temporary amber focus frame around the nodes and edges of a draft proposal
 * for visual inspection in Draw.io Embed mode without mutating stored canvas XML.
 */
export function injectProposalSpotlightInXml(
  xml: string,
  group: DraftProposalGroup,
  pageId?: string,
): string {
  const cleanXml = stripTransientSpotlightFromXml(xml);
  try {
    const doc = parseXml(cleanXml);
    const rootEl = getPageRootElement(doc.root, pageId);
    if (!rootEl) return cleanXml;

    const targetNodeIds = new Set<string>(group.nodeIds);
    for (const edge of group.edges) {
      targetNodeIds.add(edge.source);
      targetNodeIds.add(edge.target);
    }

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const child of rootEl.children) {
      if (child.type !== 'element') continue;
      const isWrapper = child.name === 'object' || child.name === 'UserObject';
      const cell = isWrapper ? findChildElement(child, 'mxCell') : child.name === 'mxCell' ? child : undefined;
      const id = isWrapper ? (child.attrs.id ?? cell?.attrs.id) : cell?.attrs.id;
      if (!cell || !id || !targetNodeIds.has(id)) continue;
      const geo = findChildElement(cell, 'mxGeometry');
      if (!geo) continue;
      const x = Number(geo.attrs.x ?? 0);
      const y = Number(geo.attrs.y ?? 0);
      const w = Number(geo.attrs.width ?? 160);
      const h = Number(geo.attrs.height ?? 64);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    }

    if (!Number.isFinite(minX)) {
      minX = 60;
      minY = 60;
      maxX = 320;
      maxY = 180;
    }

    const padX = 28;
    const padTop = 36;
    const padBottom = 24;
    const boxX = Math.round(minX - padX);
    const boxY = Math.round(minY - padTop);
    const boxW = Math.max(180, Math.round(maxX - minX + padX * 2));
    const boxH = Math.max(100, Math.round(maxY - minY + padTop + padBottom));

    const label = `查看提案：${group.purpose || group.summaryLabel}`;
    const spotlightEl: XmlElementNode = {
      type: 'element',
      name: 'object',
      attrs: {
        id: TRANSIENT_SPOTLIGHT_ID,
        label,
        qbotdraw_transient: '1',
      },
      children: [
        {
          type: 'element',
          name: 'mxCell',
          attrs: {
            style:
              'rounded=1;whiteSpace=wrap;html=1;fillColor=#fffbeb;fillOpacity=22;strokeColor=#f59e0b;strokeWidth=3;dashed=1;dashPattern=8 4;verticalAlign=top;align=left;spacingLeft=10;spacingTop=6;fontSize=12;fontStyle=1;fontColor=#b45309;',
            vertex: '1',
            parent: '1',
          },
          children: [
            {
              type: 'element',
              name: 'mxGeometry',
              attrs: {
                x: String(boxX),
                y: String(boxY),
                width: String(boxW),
                height: String(boxH),
                as: 'geometry',
              },
              children: [],
            },
          ],
        },
      ],
    };

    // Place right after base layer definitions so it renders behind existing nodes
    let insertIdx = 0;
    for (let i = 0; i < rootEl.children.length; i++) {
      const child = rootEl.children[i];
      if (child?.type !== 'element') continue;
      const cell = child.name === 'mxCell' ? child : findChildElement(child, 'mxCell');
      if (cell && (cell.attrs.id === '0' || cell.attrs.parent === '0')) {
        insertIdx = i + 1;
      }
    }
    rootEl.children.splice(insertIdx, 0, spotlightEl);
    return serializeXml(doc);
  } catch {
    return cleanXml;
  }
}

/**
 * Generates ready-to-copy MCP configuration snippets for Antigravity, Claude Code, and qbot.
 */
export function buildMcpConfigSnippets(bridgeHttpUrl: string): McpConfigSnippets {
  const normalizedBase = bridgeHttpUrl.replace(/\/+$/, '');
  const mcpUrl = `${normalizedBase}/mcp`;

  const antigravityAndClaudeJson = JSON.stringify(
    {
      mcpServers: {
        qbotdraw: {
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );

  const qbotNodeToml = [
    '# 添加到 qbot-node 的 node.toml（在需要的 bot 上开启 "mcp.qbotdraw.*"）',
    '[[mcp]]',
    'id = "qbotdraw"',
    `url = "${mcpUrl}"`,
    '# bearer_env = "QBOTDRAW_MCP_BEARER_TOKEN"',
    'enabled = true',
    'timeout_secs = 60',
  ].join('\n');

  return {
    mcpUrl,
    antigravityAndClaudeJson,
    qbotNodeToml,
  };
}
