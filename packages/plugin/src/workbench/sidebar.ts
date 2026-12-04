import {
  CustomNodePreset,
  DesignContextEntryKind,
  EDGE_KIND_CATALOG,
  getAgentReviewTheme,
  GraphNode,
  HITL_NODE_CATALOG,
  HUMAN_ANNOTATION_THEME,
  QbotdrawSettings,
} from '@qbotdraw/protocol';
import {
  buildMcpConfigSnippets,
  countOpenHumanAnnotations,
  getActivePage,
  HumanAnnotationSummary,
  sortHumanAnnotationsOpenFirst,
  stripHtmlForDisplay,
} from '../shared/xml-helpers.js';
import { EmbedBridgeController } from './embed-bridge.js';
import { WorkbenchState, WorkbenchStateController, WorkflowMode } from './state.js';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Minimal, XSS-safe Markdown formatter for assistant prose (always escapes HTML first).
 */
export function renderChatMarkdown(raw: string): string {
  if (!raw) return '';
  const codeBlocks: string[] = [];
  const withPlaceholders = raw.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="chat-md-pre"><code>${escapeHtml(String(code).trimEnd())}</code></pre>`);
    return `\u0000CODEBLOCK${idx}\u0000`;
  });

  const formatInline = (text: string): string =>
    escapeHtml(text)
      .replace(/`([^`\n]+)`/g, '<code class="chat-md-code">$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

  const lines = withPlaceholders.split(/\r?\n/);
  const out: string[] = [];
  let inList = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const blockMatch = /^\u0000CODEBLOCK(\d+)\u0000$/.exec(trimmed);
    if (blockMatch) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      out.push(codeBlocks[Number(blockMatch[1])] ?? '');
      continue;
    }

    if (!trimmed) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      continue;
    }

    const bulletMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      if (!inList) {
        out.push('<ul class="chat-md-list">');
        inList = true;
      }
      out.push(`<li>${formatInline(bulletMatch[1]!)}</li>`);
      continue;
    }

    if (inList) {
      out.push('</ul>');
      inList = false;
    }

    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      out.push(`<div class="chat-md-heading">${formatInline(headingMatch[1]!)}</div>`);
      continue;
    }

    out.push(`<p class="chat-md-p">${formatInline(trimmed)}</p>`);
  }

  if (inList) {
    out.push('</ul>');
  }

  return out.join('') || `<p class="chat-md-p">${escapeHtml(raw)}</p>`;
}

/** Sidebar suffix for a human annotation row's state. */
export function humanAnnotationStateBadge(state: HumanAnnotationSummary['humanState']): string {
  switch (state) {
    case 'resolved':
      return ' · ✓ 已调整';
    case 'sending':
      return ' · ⏳ 处理中';
    case 'feedback':
      return ' · 🤖 有反馈';
    case 'proposed':
      return ' · 📝 草稿待确认';
    default:
      return '';
  }
}

export interface HumanAnnotationPanelView {
  total: number;
  open: number;
  countText: string;
  countTitle: string;
  sendLabel: string;
  sendDisabled: boolean;
  rowsHtml: string;
}

/**
 * Pure view model for the Human Tools list: open cards first, a one-line agent
 * reply under `feedback` / `proposed` / `resolved` rows, and a send-all button
 * that only counts open (`draft` / `feedback`, non-empty) cards.
 */
export function buildHumanAnnotationPanelView(
  annotations: readonly HumanAnnotationSummary[],
): HumanAnnotationPanelView {
  const total = annotations.length;
  const open = countOpenHumanAnnotations(annotations);
  const rowsHtml = sortHumanAnnotationsOpenFirst(annotations)
    .map((ann) => {
      const targetText = ann.targetLabel ? `→ ${ann.targetLabel}` : '↗ 自由指向';
      const stateBadge = humanAnnotationStateBadge(ann.humanState);
      const showReply =
        Boolean(ann.agentReply) &&
        (ann.humanState === 'feedback' ||
          ann.humanState === 'proposed' ||
          ann.humanState === 'resolved');
      const replyText = showReply
        ? `🤖 ${ann.replyAgent ? `${ann.replyAgent}：` : ''}${stripHtmlForDisplay(ann.agentReply ?? '', 60)}`
        : '';
      return `
            <div class="item-row human-ann-row" data-human-state="${escapeHtml(ann.humanState)}">
              <button type="button" class="human-ann-locate" data-locate-human="${escapeHtml(ann.id)}" title="在画布中选中此标注">
                <span class="human-ann-target">${escapeHtml(targetText)}${escapeHtml(stateBadge)}</span>
                <span class="human-ann-text">${escapeHtml(stripHtmlForDisplay(ann.text, 48))}</span>${
                  replyText
                    ? `\n                <span class="human-ann-reply" title="${escapeHtml(ann.agentReply ?? '')}">${escapeHtml(replyText)}</span>`
                    : ''
                }
              </button>
              <button type="button" class="icon-btn icon-btn-sm" data-delete-human="${escapeHtml(ann.id)}" title="删除此条标注">✕</button>
            </div>`;
    })
    .join('');
  return {
    total,
    open,
    countText: String(open),
    countTitle: `当前页共 ${total} 条标注，其中 ${open} 条未处理（草稿或有反馈待跟进）`,
    sendLabel: open > 0 ? `发给 Agent 处理 ${open} 条未处理标注` : '没有未处理的标注',
    sendDisabled: open === 0,
    rowsHtml,
  };
}

function byId<T extends HTMLElement>(doc: Document, id: string): T | null {
  return doc.getElementById(id) as T | null;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through
  }
  return false;
}

/**
 * Renders the Offline / Demo interactive SVG fallback canvas from `CanvasSnapshot`
 * so users can still inspect nodes, toggle selection, see dashed proposals,
 * review layer notes, and dry-run highlights when `embed.diagrams.net` is unreachable.
 */
export function renderOfflineCanvasSvg(
  host: HTMLElement,
  state: Readonly<WorkbenchState>,
  onToggleSelect: (cellId: string) => void,
): void {
  const page = getActivePage(state.snapshot, state.activePageId);
  if (!page) {
    host.innerHTML = '<div class="muted-text">暂未加载图表。</div>';
    return;
  }

  const visibleLayerIds = new Set(page.layers.filter((l) => l.visible).map((l) => l.id));
  const visibleNodes = page.nodes.filter((n) => visibleLayerIds.has(n.layerId));
  const visibleEdges = page.edges.filter((e) => visibleLayerIds.has(e.layerId));

  const nodePos = new Map<string, { x: number; y: number; w: number; h: number }>();
  let maxX = 860;
  let maxY = 480;

  visibleNodes.forEach((n, idx) => {
    const x = n.geometry?.x ?? 60 + (idx % 4) * 200;
    const y = n.geometry?.y ?? 80 + Math.floor(idx / 4) * 120;
    const w = n.geometry?.width ?? 150;
    const h = n.geometry?.height ?? 64;
    nodePos.set(n.id, { x, y, w, h });
    maxX = Math.max(maxX, x + w + 80);
    maxY = Math.max(maxY, y + h + 80);
  });

  const selectedSet = new Set(state.selectedIds);
  const hlNodes = new Set(state.activeHighlight?.nodeIds ?? []);
  const hlEdges = new Set(state.activeHighlight?.edgeIds ?? []);
  const hlColor = state.activeHighlight?.color ?? '#f59e0b';

  const edgeSvg = visibleEdges
    .map((e) => {
      const src = nodePos.get(e.source);
      const dst = nodePos.get(e.target);
      if (!src || !dst) return '';
      const x1 = src.x + src.w / 2;
      const y1 = src.y + src.h / 2;
      const x2 = dst.x + dst.w / 2;
      const y2 = dst.y + dst.h / 2;
      const isHighlighted = hlEdges.has(e.id);
      const isDraft = Boolean(e.isProposal || e.metadata.status === 'draft');
      const stroke = isHighlighted
        ? hlColor
        : isDraft
          ? '#7c3aed'
          : e.isHumanConnector
            ? HUMAN_ANNOTATION_THEME.stroke
            : '#64748b';
      const dash = isDraft || e.isReviewConnector ? 'stroke-dasharray="6 4"' : '';
      const strokeWidth = isHighlighted || e.isHumanConnector ? 2.5 : 1.75;
      const midX = (x1 + x2) / 2;
      const midY = (y1 + y2) / 2;
      const cleanEdgeLabel = e.label ? stripHtmlForDisplay(e.label, 32) : '';
      return `
        <g data-cell-id="${escapeHtml(e.id)}" style="cursor:pointer">
          <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${escapeHtml(stroke)}" stroke-width="${strokeWidth}" ${dash} />
          ${cleanEdgeLabel ? `<text x="${midX}" y="${midY - 6}" text-anchor="middle" font-size="11" fill="currentColor">${escapeHtml(cleanEdgeLabel)}</text>` : ''}
        </g>`;
    })
    .join('');

  const nodeSvg = visibleNodes
    .map((n) => {
      const pos = nodePos.get(n.id)!;
      const isSelected = selectedSet.has(n.id);
      const isHighlighted = hlNodes.has(n.id);
      const isDraft = Boolean(n.isProposal || n.metadata.status === 'draft');
      const isHuman = Boolean(n.isHumanAnnotation);
      const isReview = Boolean(n.isReviewNote);
      const reviewTheme = isHuman
        ? HUMAN_ANNOTATION_THEME
        : isReview
          ? getAgentReviewTheme(n.metadata.agent ?? 'review')
          : null;

      const fill = reviewTheme
        ? reviewTheme.fill
        : isDraft
          ? '#f5f3ff'
          : '#ffffff';
      const stroke = isHighlighted
        ? hlColor
        : isSelected
          ? '#2563eb'
          : reviewTheme
            ? reviewTheme.stroke
            : isDraft
              ? '#7c3aed'
              : '#475569';
      const dash = isDraft ? 'stroke-dasharray="6 4"' : '';
      const strokeWidth = isHighlighted || isSelected ? 3 : 1.6;
      const textFill = reviewTheme ? reviewTheme.font : '#0f172a';
      const label = stripHtmlForDisplay(n.label, 36);
      const hitl = HITL_NODE_CATALOG.find((entry) => entry.kind === n.kind);
      if (hitl && !reviewTheme) {
        const hitlFill = isDraft ? '#f5f3ff' : hitl.fillColor;
        const hitlStroke = isHighlighted || isSelected ? stroke : isDraft ? '#7c3aed' : hitl.accentColor;
        const badge = hitl.category === 'gate' ? '人工关口' : hitl.category === 'loop' ? '反馈回路' : '交互图元';
        return `
        <g data-cell-id="${escapeHtml(n.id)}" data-kind="${escapeHtml(hitl.kind)}" class="offline-hitl-node" style="cursor:pointer">
          <rect x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="14" ry="14"
            fill="${escapeHtml(hitlFill)}" stroke="${escapeHtml(hitlStroke)}" stroke-width="${strokeWidth}" ${dash} />
          <rect x="${pos.x}" y="${pos.y + 12}" width="3" height="${Math.max(20, pos.h - 24)}" rx="1.5" fill="${escapeHtml(hitl.accentColor)}" />
          <g transform="translate(${pos.x + 10} ${pos.y + Math.max(8, pos.h / 2 - 12)})">${hitl.iconSvg}</g>
          <text x="${pos.x + 43}" y="${pos.y + pos.h / 2 - 1}" font-size="12" font-weight="650" fill="#334155">${escapeHtml(label)}</text>
          <text x="${pos.x + 43}" y="${pos.y + pos.h / 2 + 15}" font-size="9.5" font-weight="600" fill="${escapeHtml(hitl.accentColor)}">${escapeHtml(badge)} · ${escapeHtml(hitl.name)}</text>
          ${n.metadata.code_ref ? `<text x="${pos.x + pos.w - 8}" y="${pos.y + pos.h - 7}" text-anchor="end" font-size="9" fill="#64748b">${escapeHtml(n.metadata.code_ref)}</text>` : ''}
        </g>`;
      }

      return `
        <g data-cell-id="${escapeHtml(n.id)}" style="cursor:pointer">
          <rect x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="8" ry="8"
            fill="${fill}" stroke="${escapeHtml(stroke)}" stroke-width="${strokeWidth}" ${dash} />
          <text x="${pos.x + pos.w / 2}" y="${pos.y + pos.h / 2 + 4}" text-anchor="middle"
            font-size="12" font-weight="600" fill="${textFill}">${escapeHtml(label)}</text>
          ${n.metadata.code_ref ? `<text x="${pos.x + pos.w / 2}" y="${pos.y + pos.h - 6}" text-anchor="middle" font-size="9.5" fill="#64748b">${escapeHtml(n.metadata.code_ref)}</text>` : ''}
        </g>`;
    })
    .join('');

  host.innerHTML = `<svg viewBox="0 0 ${maxX} ${maxY}" xmlns="http://www.w3.org/2000/svg">${edgeSvg}${nodeSvg}</svg>`;

  host.querySelectorAll<SVGGElement>('g[data-cell-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-cell-id');
      if (id) onToggleSelect(id);
    });
  });
}

function renderCustomPresetIcon(preset: CustomNodePreset): string {
  const initial = escapeHtml(preset.label.trim().slice(0, 1).toUpperCase() || '◆');
  return `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6" fill="${escapeHtml(preset.fillColor)}" stroke="${escapeHtml(preset.strokeColor)}"/><text x="12" y="16" text-anchor="middle" font-size="11" font-weight="700" fill="${escapeHtml(preset.fontColor)}">${initial}</text></svg>`;
}

export interface SemanticInspectorView {
  target: string;
  html: string;
  nodeId?: string;
  edgeId?: string;
}

export function buildSemanticInspectorView(state: Readonly<WorkbenchState>): SemanticInspectorView | null {
  if (state.selectedIds.length !== 1) return null;
  const page = getActivePage(state.snapshot, state.activePageId);
  const selectedId = state.selectedIds[0]!;
  const node = page?.nodes.find((candidate) => candidate.id === selectedId);
  const edge = page?.edges.find((candidate) => candidate.id === selectedId);
  const input = (key: string, label: string, value = '', placeholder = '') =>
    `<label class="inspector-field"><span>${escapeHtml(label)}</span><input class="input-text" data-semantic-field="${escapeHtml(key)}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" /></label>`;
  const textarea = (key: string, label: string, value = '', placeholder = '') =>
    `<label class="inspector-field inspector-field-wide"><span>${escapeHtml(label)}</span><textarea class="textarea" rows="2" data-semantic-field="${escapeHtml(key)}" placeholder="${escapeHtml(placeholder)}">${escapeHtml(value)}</textarea></label>`;
  const select = (key: string, label: string, value: string, options: Array<{ value: string; label: string }>) =>
    `<label class="inspector-field"><span>${escapeHtml(label)}</span><select class="select-compact select-full" data-semantic-field="${escapeHtml(key)}">${options.map((option) => `<option value="${escapeHtml(option.value)}" ${option.value === value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select></label>`;

  if (node) {
    const genericKinds = ['service', 'database', 'queue', 'actor', 'decision', 'note', 'group', 'process', 'container', 'generic'];
    const customKinds = state.settings.customNodePresets;
    const kindOptions = [
      `<optgroup label="人机交互逻辑 (12)">${HITL_NODE_CATALOG.map((entry) => `<option value="${escapeHtml(entry.kind)}" ${entry.kind === node.kind ? 'selected' : ''}>${escapeHtml(entry.nameZh)} / ${escapeHtml(entry.name)}</option>`).join('')}</optgroup>`,
      `<optgroup label="通用架构 (10)">${genericKinds.map((kind) => `<option value="${kind}" ${kind === node.kind ? 'selected' : ''}>${kind}</option>`).join('')}</optgroup>`,
      ...(customKinds.length > 0 ? [`<optgroup label="自定义图元 (${customKinds.length})">${customKinds.map((preset) => `<option value="${escapeHtml(preset.kind)}" ${preset.kind === node.kind ? 'selected' : ''}>${escapeHtml(preset.label)}</option>`).join('')}</optgroup>`] : []),
      ...(!HITL_NODE_CATALOG.some((entry) => entry.kind === node.kind) && !genericKinds.includes(node.kind) && !customKinds.some((preset) => preset.kind === node.kind) ? [`<option value="${escapeHtml(node.kind)}" selected>${escapeHtml(node.kind)}</option>`] : []),
    ].join('');
    const customFields = state.settings.inspectorCustomFields.map((field) => {
      const value = node.metadata.extra?.[field.key] ?? '';
      return field.options
        ? select(`extra:${field.key}`, field.label, value, [{ value: '', label: '（未设置）' }, ...field.options.map((option) => ({ value: option, label: option }))])
        : input(`extra:${field.key}`, field.label, value, field.placeholder ?? '');
    }).join('');
    return {
      target: stripHtmlForDisplay(node.label || node.id, 32),
      nodeId: node.id,
      html: `<div class="inspector-grid">
        ${input('label', '名称', node.label)}
        <label class="inspector-field"><span>类型 kind</span><select class="select-compact select-full" data-semantic-field="kind">${kindOptions}</select></label>
        ${select('status', '状态', node.metadata.status ?? 'confirmed', ['confirmed', 'draft', 'review', 'deprecated'].map((value) => ({ value, label: value })))}
        ${select('actor_role', '执行角色', node.metadata.actor_role ?? '', [{ value: '', label: '（未设置）' }, ...['human', 'ai', 'hybrid', 'system'].map((value) => ({ value, label: value }))])}
        ${select('hitl_policy', '人机策略', node.metadata.hitl_policy ?? '', [{ value: '', label: '（未设置）' }, ...['auto', 'confirm', 'approve_required', 'escalate'].map((value) => ({ value, label: value }))])}
        ${input('trigger_type', '触发类型', node.metadata.trigger_type ?? '', 'manual / event / schedule')}
        ${input('sla', 'SLA', node.metadata.sla ?? '', '例如 15m / 24h')}
        ${input('owner', '负责人', node.metadata.owner ?? '')}
        ${input('code_ref', '代码引用', node.metadata.code_ref ?? '', 'src/file.ts:42')}
        ${input('tags', '标签（逗号分隔）', node.metadata.tags?.join(', ') ?? '')}
        ${textarea('fallback_action', '失败兜底', node.metadata.fallback_action ?? '')}
        ${textarea('spec', '语义规约', node.metadata.spec ?? '')}
        ${customFields}
      </div><button type="button" class="btn btn-sm btn-primary inspector-save" data-save-node="${escapeHtml(node.id)}">保存节点语义</button>`,
    };
  }

  if (edge) {
    const customEdges = state.settings.customEdgePresets;
    const currentEdgeKind = edge.edgeKind ?? '';
    const edgeOptions = [
      { value: '', label: '（未设置）' },
      ...EDGE_KIND_CATALOG.map((entry) => ({ value: entry.edgeKind, label: `${entry.nameZh} / ${entry.name}` })),
      ...customEdges.map((preset) => ({ value: preset.edgeKind, label: `${preset.label}（自定义）` })),
      ...(currentEdgeKind && !EDGE_KIND_CATALOG.some((entry) => entry.edgeKind === currentEdgeKind) && !customEdges.some((preset) => preset.edgeKind === currentEdgeKind) ? [{ value: currentEdgeKind, label: currentEdgeKind }] : []),
    ];
    return {
      target: stripHtmlForDisplay(edge.label || `${edge.source} → ${edge.target}`, 32),
      edgeId: edge.id,
      html: `<div class="inspector-grid">
        ${input('label', '连线名称', edge.label ?? '')}
        ${select('edgeKind', '连线类型', currentEdgeKind, edgeOptions)}
        ${input('tags', '标签（逗号分隔）', edge.metadata.tags?.join(', ') ?? '')}
        ${textarea('spec', '语义规约', edge.metadata.spec ?? '')}
      </div><button type="button" class="btn btn-sm btn-primary inspector-save" data-save-edge="${escapeHtml(edge.id)}">保存连线语义</button>`,
    };
  }
  return null;
}

/**
 * Mounts and binds the interactive AI Collaboration Sidebar DOM to
 * `WorkbenchStateController` and `EmbedBridgeController`.
 */
export function mountWorkbenchSidebar(
  doc: Document,
  controller: WorkbenchStateController,
  embedBridge: EmbedBridgeController,
  onReloadIframe?: () => void,
  hooks?: {
    registerHoverListener?: (cb: (targetId: string | null, targetLabel?: string) => void) => void;
  },
): () => void {
  const sidebarEl = byId<HTMLElement>(doc, 'ai-sidebar');
  const expandBtn = byId<HTMLButtonElement>(doc, 'btn-expand-sidebar');
  const collapseBtn = byId<HTMLButtonElement>(doc, 'btn-collapse-sidebar');
  const themeBtn = byId<HTMLButtonElement>(doc, 'btn-theme-toggle');
  const wsBadge = byId<HTMLElement>(doc, 'ws-status-badge');
  const wsStatusText = byId<HTMLElement>(doc, 'ws-status-text');
  const docTitleEl = byId<HTMLElement>(doc, 'doc-title');
  const pageSelect = byId<HTMLSelectElement>(doc, 'page-select');
  const saveAsBtn = byId<HTMLButtonElement>(doc, 'btn-save-as');
  const undoBtn = byId<HTMLButtonElement>(doc, 'btn-undo-patch');
  const undoCount = byId<HTMLElement>(doc, 'undo-count');
  const copyMcpBtn = byId<HTMLButtonElement>(doc, 'btn-copy-mcp');
  const exportPngBtn = byId<HTMLButtonElement>(doc, 'btn-export-png');
  const toggleOfflineBtn = byId<HTMLButtonElement>(doc, 'btn-toggle-offline');
  const bannerNotice = byId<HTMLElement>(doc, 'banner-notice');
  const openContextBtn = byId<HTMLButtonElement>(doc, 'btn-open-context');
  const contextBadge = byId<HTMLElement>(doc, 'context-badge');
  const openSettingsBtn = byId<HTMLButtonElement>(doc, 'btn-open-settings');
  const openTemplatesBtn = byId<HTMLButtonElement>(doc, 'btn-open-templates');
  const promptPresetChips = byId<HTMLElement>(doc, 'prompt-preset-chips');
  const workflowReviewPanel = byId<HTMLElement>(doc, 'workflow-review-panel');
  const workflowComparePanel = byId<HTMLElement>(doc, 'workflow-compare-panel');
  const workflowDryRunPanel = byId<HTMLElement>(doc, 'workflow-dryrun-panel');
  const reviewRubricSelect = byId<HTMLSelectElement>(doc, 'review-rubric-select');
  const semanticInspector = byId<HTMLDetailsElement>(doc, 'semantic-inspector');
  const semanticInspectorTarget = byId<HTMLElement>(doc, 'semantic-inspector-target');
  const semanticInspectorBody = byId<HTMLElement>(doc, 'semantic-inspector-body');

  const offlineCanvas = byId<HTMLElement>(doc, 'offline-canvas');
  const offlineReason = byId<HTMLElement>(doc, 'offline-reason');
  const offlineSvgHost = byId<HTMLElement>(doc, 'offline-svg-host');
  const loadDemoBtn = byId<HTMLButtonElement>(doc, 'btn-load-demo');
  const retryEmbedBtn = byId<HTMLButtonElement>(doc, 'btn-retry-embed');

  const approvalSection = byId<HTMLElement>(doc, 'approval-section');
  const approvalCount = byId<HTMLElement>(doc, 'approval-count');
  const approvalList = byId<HTMLElement>(doc, 'approval-list');

  const sidebarAlerts = byId<HTMLElement>(doc, 'sidebar-alerts');
  const proposalsSection = byId<HTMLElement>(doc, 'proposals-section');
  const reviewLayersSection = byId<HTMLElement>(doc, 'review-layers-section');

  const conflictSection = byId<HTMLElement>(doc, 'conflict-section');
  const conflictRevBadge = byId<HTMLElement>(doc, 'conflict-rev-badge');
  const conflictMessage = byId<HTMLElement>(doc, 'conflict-message');
  const conflictAcceptRemoteBtn = byId<HTMLButtonElement>(doc, 'btn-conflict-accept-remote');
  const conflictForceLocalBtn = byId<HTMLButtonElement>(doc, 'btn-conflict-force-local');

  const contextModeSelect = byId<HTMLSelectElement>(doc, 'context-mode-select');
  const clearSelectionBtn = byId<HTMLButtonElement>(doc, 'btn-clear-selection');
  const togglePickerBtn = byId<HTMLButtonElement>(doc, 'btn-toggle-picker');
  const pickerDrawer = byId<HTMLElement>(doc, 'picker-drawer');
  const agentSelectionBanner = byId<HTMLElement>(doc, 'agent-selection-banner');
  const selectionSyncNote = byId<HTMLElement>(doc, 'selection-sync-note');
  const selectionChips = byId<HTMLElement>(doc, 'selection-chips');
  const selectionMetaDetail = byId<HTMLElement>(doc, 'selection-meta-detail');
  const pickerModeHint = byId<HTMLElement>(doc, 'picker-mode-hint');
  const nodePickerList = byId<HTMLElement>(doc, 'node-picker-list');

  const proposalCount = byId<HTMLElement>(doc, 'proposal-count');
  const proposalList = byId<HTMLElement>(doc, 'proposal-list');

  const reviewLayerCount = byId<HTMLElement>(doc, 'review-layer-count');
  const reviewLayerList = byId<HTMLElement>(doc, 'review-layer-list');

  const refreshAgentsBtn = byId<HTMLButtonElement>(doc, 'btn-refresh-agents');
  const singleAgentBar = byId<HTMLElement>(doc, 'single-agent-bar');
  const agentSelect = byId<HTMLSelectElement>(doc, 'agent-select');
  const modelSelect = byId<HTMLSelectElement>(doc, 'model-select');
  const multiAgentGrid = byId<HTMLElement>(doc, 'multi-agent-grid');

  const chatPromptInput = byId<HTMLTextAreaElement>(doc, 'chat-prompt-input');
  const sendChatBtn = byId<HTMLButtonElement>(doc, 'btn-send-chat');
  const reviewFocusInput = byId<HTMLTextAreaElement>(doc, 'review-focus-input');
  const runReviewBtn = byId<HTMLButtonElement>(doc, 'btn-run-review');
  const reviewContextText = byId<HTMLElement>(doc, 'review-context-text');
  const reviewOpenContextBtn = byId<HTMLButtonElement>(doc, 'btn-review-open-context');
  const reviewProgressList = byId<HTMLElement>(doc, 'review-progress-list');

  const clonePageName = byId<HTMLInputElement>(doc, 'clone-page-name');
  const clonePageBtn = byId<HTMLButtonElement>(doc, 'btn-clone-page');
  const comparePageA = byId<HTMLSelectElement>(doc, 'compare-page-a');
  const comparePageB = byId<HTMLSelectElement>(doc, 'compare-page-b');
  const compareCriteriaInput = byId<HTMLTextAreaElement>(doc, 'compare-criteria-input');
  const comparePagesBtn = byId<HTMLButtonElement>(doc, 'btn-compare-pages');

  const dryRunEntrySelect = byId<HTMLSelectElement>(doc, 'dryrun-entry-select');
  const dryRunScenarioInput = byId<HTMLTextAreaElement>(doc, 'dryrun-scenario-input');
  const startDryRunBtn = byId<HTMLButtonElement>(doc, 'btn-start-dryrun');
  const dryRunPlayer = byId<HTMLElement>(doc, 'dryrun-player');
  const dryRunPrevBtn = byId<HTMLButtonElement>(doc, 'btn-dryrun-prev');
  const dryRunNextBtn = byId<HTMLButtonElement>(doc, 'btn-dryrun-next');
  const dryRunStopBtn = byId<HTMLButtonElement>(doc, 'btn-dryrun-stop');
  const dryRunStepCounter = byId<HTMLElement>(doc, 'dryrun-step-counter');
  const dryRunStepCard = byId<HTMLElement>(doc, 'dryrun-step-card');

  const threadSelect = byId<HTMLSelectElement>(doc, 'thread-select');
  const newThreadBtn = byId<HTMLButtonElement>(doc, 'btn-new-thread');
  const deleteThreadBtn = byId<HTMLButtonElement>(doc, 'btn-delete-thread');
  const chatCount = byId<HTMLElement>(doc, 'chat-count');
  const chatLog = byId<HTMLElement>(doc, 'chat-log');

  const mcpModal = byId<HTMLElement>(doc, 'mcp-modal');
  const mcpUrlDisplay = byId<HTMLElement>(doc, 'mcp-url-display');
  const mcpJsonPre = byId<HTMLElement>(doc, 'mcp-json-pre');
  const mcpTomlPre = byId<HTMLElement>(doc, 'mcp-toml-pre');
  const closeMcpModalBtn = byId<HTMLButtonElement>(doc, 'btn-close-mcp-modal');
  const copyMcpJsonBtn = byId<HTMLButtonElement>(doc, 'btn-copy-mcp-json');
  const copyMcpTomlBtn = byId<HTMLButtonElement>(doc, 'btn-copy-mcp-toml');

  const saveAsModal = byId<HTMLElement>(doc, 'save-as-modal');
  const saveAsCurrentPathEl = byId<HTMLElement>(doc, 'save-as-current-path');
  const saveAsPathInput = byId<HTMLInputElement>(doc, 'save-as-path-input');
  const saveAsSwitchCheckbox = byId<HTMLInputElement>(doc, 'save-as-switch-checkbox');
  const saveAsFeedback = byId<HTMLElement>(doc, 'save-as-feedback');
  const closeSaveAsModalBtn = byId<HTMLButtonElement>(doc, 'btn-close-save-as-modal');
  const downloadDrawioBtn = byId<HTMLButtonElement>(doc, 'btn-download-drawio');
  const confirmSaveAsBtn = byId<HTMLButtonElement>(doc, 'btn-confirm-save-as');

  const drawioFrame = byId<HTMLIFrameElement>(doc, 'drawio-frame');
  const canvasPane = byId<HTMLElement>(doc, 'canvas-pane');
  const canvasDropOverlay = byId<HTMLElement>(doc, 'canvas-drop-overlay');
  const dragAnnotateGhost = byId<HTMLElement>(doc, 'drag-annotate-ghost');
  const dragAnnotateBtn = byId<HTMLButtonElement>(doc, 'btn-drag-annotate');
  const toolAnnotateBtn = byId<HTMLButtonElement>(doc, 'btn-tool-annotate');
  const humanAnnotationCount = byId<HTMLElement>(doc, 'human-annotation-count');
  const humanAnnotatePopover = byId<HTMLElement>(doc, 'human-annotate-popover');
  const closeAnnotatePopoverBtn = byId<HTMLButtonElement>(doc, 'btn-close-annotate-popover');
  const annotateTargetSelect = byId<HTMLSelectElement>(doc, 'annotate-target-select');
  const annotateTextInput = byId<HTMLTextAreaElement>(doc, 'annotate-text-input');
  const placeAnnotationBtn = byId<HTMLButtonElement>(doc, 'btn-place-annotation');
  const humanAnnotationListWrap = byId<HTMLElement>(doc, 'human-annotation-list-wrap');
  const humanAnnotationList = byId<HTMLElement>(doc, 'human-annotation-list');
  const sendAnnotationsToAgentBtn = byId<HTMLButtonElement>(doc, 'btn-send-annotations-to-agent');
  const humanToolsDock = byId<HTMLElement>(doc, 'human-tools-dock');
  const hitlQuickButtons = byId<HTMLElement>(doc, 'hitl-quick-buttons');
  const toggleHitlPaletteBtn = byId<HTMLButtonElement>(doc, 'btn-toggle-hitl-palette');
  const closeHitlPaletteBtn = byId<HTMLButtonElement>(doc, 'btn-close-hitl-palette');
  const hitlPalettePopover = byId<HTMLElement>(doc, 'hitl-palette-popover');
  const hitlPaletteGrid = byId<HTMLElement>(doc, 'hitl-palette-grid');
  const hitlCustomPaletteWrap = byId<HTMLElement>(doc, 'hitl-custom-palette-wrap');
  const hitlCustomPalette = byId<HTMLElement>(doc, 'hitl-custom-palette');

  const settingsModal = byId<HTMLElement>(doc, 'settings-modal');
  const closeSettingsBtn = byId<HTMLButtonElement>(doc, 'btn-close-settings');
  const saveSettingsBtn = byId<HTMLButtonElement>(doc, 'btn-save-settings');
  const resetSettingsFormBtn = byId<HTMLButtonElement>(doc, 'btn-reset-settings-form');
  const settingsFeedback = byId<HTMLElement>(doc, 'settings-feedback');
  const settingsDiagramTheme = byId<HTMLSelectElement>(doc, 'settings-diagram-theme');
  const settingsCustomNodes = byId<HTMLTextAreaElement>(doc, 'settings-custom-nodes');
  const settingsSystemPrompt = byId<HTMLTextAreaElement>(doc, 'settings-system-prompt');
  const settingsPromptPresets = byId<HTMLTextAreaElement>(doc, 'settings-prompt-presets');
  const settingsReviewRubrics = byId<HTMLTextAreaElement>(doc, 'settings-review-rubrics');
  const settingsInspectorFields = byId<HTMLTextAreaElement>(doc, 'settings-inspector-fields');
  const settingsCustomLibraries = byId<HTMLTextAreaElement>(doc, 'settings-custom-libraries');

  const templatesModal = byId<HTMLElement>(doc, 'templates-modal');
  const closeTemplatesBtn = byId<HTMLButtonElement>(doc, 'btn-close-templates');
  const templatesList = byId<HTMLElement>(doc, 'templates-list');
  const templatesFeedback = byId<HTMLElement>(doc, 'templates-feedback');
  const templateNameInput = byId<HTMLInputElement>(doc, 'template-name-input');
  const templateCategoryInput = byId<HTMLInputElement>(doc, 'template-category-input');
  const templateDescriptionInput = byId<HTMLTextAreaElement>(doc, 'template-description-input');
  const saveCurrentTemplateBtn = byId<HTMLButtonElement>(doc, 'btn-save-current-template');

  const contextModal = byId<HTMLElement>(doc, 'context-modal');
  const closeContextModalBtn = byId<HTMLButtonElement>(doc, 'btn-close-context-modal');
  const contextSyncMeta = byId<HTMLElement>(doc, 'context-sync-meta');
  const copyGeminiSyncPromptBtn = byId<HTMLButtonElement>(doc, 'btn-copy-gemini-sync-prompt');
  const contextDocBriefInput = byId<HTMLTextAreaElement>(doc, 'context-doc-brief-input');
  const contextPageNoteLabel = byId<HTMLElement>(doc, 'context-page-note-label');
  const contextPageNoteInput = byId<HTMLTextAreaElement>(doc, 'context-page-note-input');
  const contextNewEntryKind = byId<HTMLSelectElement>(doc, 'context-new-entry-kind');
  const contextNewEntryTitle = byId<HTMLInputElement>(doc, 'context-new-entry-title');
  const contextNewEntryContent = byId<HTMLTextAreaElement>(doc, 'context-new-entry-content');
  const addContextEntryBtn = byId<HTMLButtonElement>(doc, 'btn-add-context-entry');
  const contextEntriesList = byId<HTMLElement>(doc, 'context-entries-list');
  const contextFeedback = byId<HTMLElement>(doc, 'context-feedback');
  const clearContextBtn = byId<HTMLButtonElement>(doc, 'btn-clear-context');
  const saveContextBtn = byId<HTMLButtonElement>(doc, 'btn-save-context');

  let pickerOpen = false;
  let annotatePopoverOpen = false;
  let overwriteConfirmPending = false;
  let lastBannerNotice: string | null = null;
  let bannerTimer: ReturnType<typeof setTimeout> | null = null;
  let hitlPaletteOpen = false;
  let selectedPromptMode: import('@qbotdraw/protocol').ChatActionMode | null = null;
  let inspectorRenderKey = '';

  const setHitlPaletteOpen = (open: boolean) => {
    hitlPaletteOpen = open;
    hitlPalettePopover?.classList.toggle('hidden', !open);
    toggleHitlPaletteBtn?.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggleHitlPaletteBtn?.classList.toggle('btn-active', open);
    if (open) setAnnotatePopoverOpen(false);
  };

  const showModalFeedback = (element: HTMLElement | null, message: string, isError = false) => {
    if (!element) return;
    element.textContent = message;
    element.className = `save-as-feedback ${isError ? 'error' : 'warn'}`;
  };

  const updatePickerDrawerUi = () => {
    pickerDrawer?.classList.toggle('hidden', !pickerOpen);
    if (togglePickerBtn) {
      togglePickerBtn.setAttribute('aria-expanded', pickerOpen ? 'true' : 'false');
      togglePickerBtn.classList.toggle('btn-active', pickerOpen);
      togglePickerBtn.textContent = pickerOpen ? '收起节点' : '+ 选节点';
    }
  };
  updatePickerDrawerUi();

  togglePickerBtn?.addEventListener('click', () => {
    pickerOpen = !pickerOpen;
    updatePickerDrawerUi();
  });

  // Wire static event listeners once
  collapseBtn?.addEventListener('click', () => controller.toggleSidebar(true));
  expandBtn?.addEventListener('click', () => controller.toggleSidebar(false));
  themeBtn?.addEventListener('click', () => controller.toggleTheme());

  const fillSettingsForm = (settings: QbotdrawSettings) => {
    if (settingsDiagramTheme) settingsDiagramTheme.value = settings.diagramTheme;
    if (settingsCustomNodes) settingsCustomNodes.value = JSON.stringify(settings.customNodePresets, null, 2);
    if (settingsSystemPrompt) settingsSystemPrompt.value = settings.systemPromptAppendix;
    if (settingsPromptPresets) settingsPromptPresets.value = JSON.stringify(settings.promptPresets, null, 2);
    if (settingsReviewRubrics) settingsReviewRubrics.value = JSON.stringify(settings.reviewRubrics, null, 2);
    if (settingsInspectorFields) settingsInspectorFields.value = JSON.stringify(settings.inspectorCustomFields, null, 2);
    if (settingsCustomLibraries) settingsCustomLibraries.value = JSON.stringify(settings.customLibraries, null, 2);
    settingsFeedback?.classList.add('hidden');
  };

  openSettingsBtn?.addEventListener('click', async () => {
    fillSettingsForm(controller.getState().settings);
    settingsModal?.classList.remove('hidden');
    try {
      fillSettingsForm(await controller.fetchSettings());
    } catch (error) {
      showModalFeedback(settingsFeedback, error instanceof Error ? error.message : '读取设置失败', true);
    }
  });
  closeSettingsBtn?.addEventListener('click', () => settingsModal?.classList.add('hidden'));
  settingsModal?.addEventListener('click', (event) => {
    if (event.target === settingsModal) settingsModal.classList.add('hidden');
  });
  resetSettingsFormBtn?.addEventListener('click', () => fillSettingsForm(controller.getState().settings));
  doc.querySelectorAll<HTMLButtonElement>('[data-settings-tab]').forEach((button) => {
    button.addEventListener('click', () => {
      const tab = button.dataset.settingsTab;
      doc.querySelectorAll<HTMLButtonElement>('[data-settings-tab]').forEach((item) => item.classList.toggle('active', item === button));
      doc.querySelectorAll<HTMLElement>('[data-settings-panel]').forEach((panel) => panel.classList.toggle('hidden', panel.dataset.settingsPanel !== tab));
    });
  });
  saveSettingsBtn?.addEventListener('click', async () => {
    try {
      const current = controller.getState().settings;
      await controller.saveSettings({
        ...current,
        diagramTheme: (settingsDiagramTheme?.value ?? current.diagramTheme) as QbotdrawSettings['diagramTheme'],
        systemPromptAppendix: settingsSystemPrompt?.value ?? current.systemPromptAppendix,
        customNodePresets: JSON.parse(settingsCustomNodes?.value ?? '[]'),
        promptPresets: JSON.parse(settingsPromptPresets?.value ?? '[]'),
        reviewRubrics: JSON.parse(settingsReviewRubrics?.value ?? '[]'),
        inspectorCustomFields: JSON.parse(settingsInspectorFields?.value ?? '[]'),
        customLibraries: JSON.parse(settingsCustomLibraries?.value ?? '[]'),
      });
      showModalFeedback(settingsFeedback, '已保存。新插入图元与后续协作将使用这些设置。');
    } catch (error) {
      showModalFeedback(settingsFeedback, error instanceof Error ? error.message : '设置格式无效', true);
    }
  });

  const renderTemplates = () => {
    if (!templatesList) return;
    const templates = controller.getState().templates;
    templatesList.innerHTML = templates.length === 0
      ? '<div class="muted-text">暂无模板。可将当前页保存为第一个自定义模板。</div>'
      : templates.map((template) => `<article class="template-card">
          <div class="template-card-main"><strong>${escapeHtml(template.name)}</strong><span class="meta-tag">${escapeHtml(template.category)}</span>${template.builtIn ? '<span class="meta-tag">内置</span>' : ''}<p class="muted-text">${escapeHtml(template.description)}</p><span class="muted-text">${template.ops.length} 个操作</span></div>
          <div class="template-card-actions"><button type="button" class="btn btn-sm btn-primary" data-apply-template="${escapeHtml(template.id)}" data-template-mode="current-page">套用到当前页</button><button type="button" class="btn btn-sm" data-apply-template="${escapeHtml(template.id)}" data-template-mode="new-page">新建页面导入</button>${template.builtIn ? '' : `<button type="button" class="btn btn-sm btn-danger-ghost" data-delete-template="${escapeHtml(template.id)}">删除</button>`}</div>
        </article>`).join('');
    templatesList.querySelectorAll<HTMLButtonElement>('[data-apply-template]').forEach((button) => {
      button.addEventListener('click', async () => {
        const template = controller.getState().templates.find((item) => item.id === button.dataset.applyTemplate);
        if (!template) return;
        try {
          await controller.applyTemplate(template, button.dataset.templateMode === 'new-page' ? 'new-page' : 'current-page');
          templatesModal?.classList.add('hidden');
        } catch (error) {
          showModalFeedback(templatesFeedback, error instanceof Error ? error.message : '应用模板失败', true);
        }
      });
    });
    templatesList.querySelectorAll<HTMLButtonElement>('[data-delete-template]').forEach((button) => {
      button.addEventListener('click', async () => {
        const id = button.dataset.deleteTemplate;
        if (!id) return;
        try {
          await controller.deleteTemplate(id);
          renderTemplates();
        } catch (error) {
          showModalFeedback(templatesFeedback, error instanceof Error ? error.message : '删除模板失败', true);
        }
      });
    });
  };

  openTemplatesBtn?.addEventListener('click', async () => {
    templatesFeedback?.classList.add('hidden');
    templatesModal?.classList.remove('hidden');
    renderTemplates();
    try {
      await controller.fetchTemplates();
      renderTemplates();
    } catch (error) {
      showModalFeedback(templatesFeedback, error instanceof Error ? error.message : '读取模板失败', true);
    }
  });
  closeTemplatesBtn?.addEventListener('click', () => templatesModal?.classList.add('hidden'));
  templatesModal?.addEventListener('click', (event) => {
    if (event.target === templatesModal) templatesModal.classList.add('hidden');
  });
  const fillContextModalMetaAndEntries = (state: Readonly<WorkbenchState>) => {
    const ctx = state.designContext;
    if (contextSyncMeta) {
      if (ctx.updatedAt > 0) {
        const who = ctx.updatedBy || 'user';
        const when = new Date(ctx.updatedAt).toLocaleString('zh-CN', { hour12: false });
        contextSyncMeta.textContent = `最近更新：${who} · ${when}`;
      } else {
        contextSyncMeta.textContent = '尚未同步任何上下文，可手动填写或让 Gemini 调用 sync_design_context。';
      }
    }
    const activePage = getActivePage(state.snapshot, state.activePageId);
    if (contextPageNoteLabel) {
      const pageTitle = activePage ? `${activePage.name} (${activePage.id})` : state.activePageId;
      contextPageNoteLabel.textContent = `当前页补充说明（${pageTitle}）`;
    }
    if (contextEntriesList) {
      const kindLabel = (kind: string): string => {
        switch (kind) {
          case 'background': return '业务背景';
          case 'decision': return '已定决策';
          case 'constraint': return '硬约束';
          case 'question': return '待决问题';
          case 'review_summary': return '评审汇总';
          default: return '补充说明';
        }
      };
      if (ctx.entries.length === 0) {
        contextEntriesList.innerHTML = '<div class="muted-text">暂无同步记录。</div>';
      } else {
        const reversed = [...ctx.entries].reverse();
        contextEntriesList.innerHTML = reversed
          .map((entry) => {
            const pageTag = entry.scope === 'page' && entry.pageId
              ? `<span class="context-source-badge">页 ${escapeHtml(entry.pageId)}</span>`
              : '<span class="context-source-badge">整份文档</span>';
            const titleHtml = entry.title ? `<strong>${escapeHtml(entry.title)}</strong>` : '';
            return `<article class="context-entry-card">
              <div class="context-entry-head">
                <div class="context-entry-badges">
                  <span class="context-kind-badge">${escapeHtml(kindLabel(entry.kind))}</span>
                  <span class="context-source-badge">来自 ${escapeHtml(entry.source)}</span>
                  ${pageTag}
                  ${titleHtml}
                </div>
                <button type="button" class="icon-btn icon-btn-sm" data-delete-context-entry="${escapeHtml(entry.id)}" title="删除此条">✕</button>
              </div>
              <div class="context-entry-body">${escapeHtml(entry.content)}</div>
            </article>`;
          })
          .join('');
        contextEntriesList.querySelectorAll<HTMLButtonElement>('[data-delete-context-entry]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const id = btn.dataset.deleteContextEntry;
            if (!id) return;
            try {
              const updated = await controller.deleteDesignContextEntry(id);
              fillContextModalMetaAndEntries({ ...controller.getState(), designContext: updated });
            } catch (error) {
              showModalFeedback(contextFeedback, error instanceof Error ? error.message : '删除失败', true);
            }
          });
        });
      }
    }
  };

  const fillContextModalForm = (state: Readonly<WorkbenchState>) => {
    const ctx = state.designContext;
    if (contextDocBriefInput) contextDocBriefInput.value = ctx.documentBrief;
    if (contextPageNoteInput) contextPageNoteInput.value = ctx.pageNotes[state.activePageId] ?? '';
    fillContextModalMetaAndEntries(state);
    contextFeedback?.classList.add('hidden');
  };

  const openContextModal = async () => {
    fillContextModalForm(controller.getState());
    contextModal?.classList.remove('hidden');
    try {
      const fresh = await controller.fetchDesignContext();
      fillContextModalForm({ ...controller.getState(), designContext: fresh });
    } catch (error) {
      showModalFeedback(contextFeedback, error instanceof Error ? error.message : '读取共享上下文失败', true);
    }
  };

  openContextBtn?.addEventListener('click', () => {
    void openContextModal();
  });
  reviewOpenContextBtn?.addEventListener('click', () => {
    void openContextModal();
  });
  closeContextModalBtn?.addEventListener('click', () => contextModal?.classList.add('hidden'));
  contextModal?.addEventListener('click', (event) => {
    if (event.target === contextModal) contextModal.classList.add('hidden');
  });

  copyGeminiSyncPromptBtn?.addEventListener('click', async () => {
    const prompt =
      '请调用 qbotdraw 的 sync_design_context 工具，把我们刚才讨论的业务背景、核心目标、约束条件、非目标以及已确认的架构决策，同步写入 QbotDraw 的共享设计上下文（source 填 "Gemini"），方便 QbotDraw 里的多 Agent 评审和对话直接基于这些前提工作。';
    const copied = await copyToClipboard(prompt);
    if (copied) {
      showModalFeedback(contextFeedback, '已复制同步口令，直接粘贴发送给 Gemini 即可。');
      controller.setBannerNotice('已复制给 Gemini 的同步口令');
    } else {
      showModalFeedback(contextFeedback, '请手动复制失败，浏览器未授予剪贴板权限。', true);
    }
  });

  addContextEntryBtn?.addEventListener('click', async () => {
    const content = contextNewEntryContent?.value.trim() ?? '';
    if (!content) {
      showModalFeedback(contextFeedback, '请先输入要追加的上下文内容。', true);
      return;
    }
    const state = controller.getState();
    try {
      const saved = await controller.saveDesignContext({
        documentBrief: contextDocBriefInput?.value ?? state.designContext.documentBrief,
        pageId: state.activePageId,
        pageNote: contextPageNoteInput?.value ?? (state.designContext.pageNotes[state.activePageId] ?? ''),
        entry: {
          kind: (contextNewEntryKind?.value as DesignContextEntryKind) || 'note',
          scope: 'document',
          ...(contextNewEntryTitle?.value.trim() ? { title: contextNewEntryTitle.value.trim() } : {}),
          content,
        },
        source: 'user',
      });
      if (contextNewEntryTitle) contextNewEntryTitle.value = '';
      if (contextNewEntryContent) contextNewEntryContent.value = '';
      fillContextModalMetaAndEntries({ ...controller.getState(), designContext: saved });
      showModalFeedback(contextFeedback, '已追加并保存共享上下文。');
    } catch (error) {
      showModalFeedback(contextFeedback, error instanceof Error ? error.message : '追加失败', true);
    }
  });

  saveContextBtn?.addEventListener('click', async () => {
    const state = controller.getState();
    try {
      const saved = await controller.saveDesignContext({
        documentBrief: contextDocBriefInput?.value ?? '',
        pageId: state.activePageId,
        pageNote: contextPageNoteInput?.value ?? '',
        source: 'user',
      });
      fillContextModalMetaAndEntries({ ...controller.getState(), designContext: saved });
      showModalFeedback(contextFeedback, '已保存共享上下文，多 Agent 评审与对话将立即生效。');
    } catch (error) {
      showModalFeedback(contextFeedback, error instanceof Error ? error.message : '保存失败', true);
    }
  });

  clearContextBtn?.addEventListener('click', async () => {
    try {
      const cleared = await controller.clearDesignContext();
      fillContextModalForm({ ...controller.getState(), designContext: cleared });
      showModalFeedback(contextFeedback, '已清空共享设计上下文。');
    } catch (error) {
      showModalFeedback(contextFeedback, error instanceof Error ? error.message : '清空失败', true);
    }
  });

  saveCurrentTemplateBtn?.addEventListener('click', async () => {
    try {
      await controller.saveCurrentPageAsTemplate({
        name: templateNameInput?.value ?? '',
        category: templateCategoryInput?.value ?? '自定义',
        description: templateDescriptionInput?.value ?? '',
      });
      if (templateNameInput) templateNameInput.value = '';
      if (templateDescriptionInput) templateDescriptionInput.value = '';
      renderTemplates();
      showModalFeedback(templatesFeedback, '当前页已保存为模板。');
    } catch (error) {
      showModalFeedback(templatesFeedback, error instanceof Error ? error.message : '保存模板失败', true);
    }
  });

  semanticInspectorBody?.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-save-node],button[data-save-edge]');
    if (!button) return;
    const values = new Map<string, string>();
    semanticInspectorBody.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[data-semantic-field]').forEach((field) => {
      values.set(field.dataset.semanticField!, field.value);
    });
    const extra: Record<string, string> = {};
    for (const [key, value] of values) {
      if (key.startsWith('extra:')) extra[key.slice(6)] = value;
    }
    const tags = (values.get('tags') ?? '').split(',').map((tag) => tag.trim()).filter(Boolean);
    if (button.dataset.saveNode) {
      controller.updateNodeSemantics(button.dataset.saveNode, {
        label: values.get('label'),
        kind: values.get('kind'),
        status: values.get('status') as 'confirmed' | 'draft' | 'review' | 'deprecated',
        actor_role: (values.get('actor_role') || undefined) as 'human' | 'ai' | 'hybrid' | 'system' | undefined,
        hitl_policy: (values.get('hitl_policy') || undefined) as 'auto' | 'confirm' | 'approve_required' | 'escalate' | undefined,
        trigger_type: values.get('trigger_type'),
        fallback_action: values.get('fallback_action'),
        sla: values.get('sla'),
        code_ref: values.get('code_ref'),
        owner: values.get('owner'),
        spec: values.get('spec'),
        tags,
        extra,
      });
    } else if (button.dataset.saveEdge) {
      controller.updateEdgeSemantics(button.dataset.saveEdge, {
        label: values.get('label'),
        edgeKind: values.get('edgeKind'),
        spec: values.get('spec'),
        tags,
      });
    }
  });

  pageSelect?.addEventListener('change', () => {
    if (pageSelect.value) controller.setActivePage(pageSelect.value);
  });

  undoBtn?.addEventListener('click', () => {
    void controller.undoAiPatch();
  });

  exportPngBtn?.addEventListener('click', async () => {
    try {
      const dataUrl = await controller.exportCanvasPng();
      if (dataUrl) {
        controller.setBannerNotice('已从 Draw.io 导出 PNG 快照');
      } else {
        controller.setBannerNotice('当前模式暂不支持导出 PNG');
      }
    } catch (err) {
      controller.setBannerNotice(err instanceof Error ? err.message : '导出失败');
    }
  });

  toggleOfflineBtn?.addEventListener('click', () => {
    const isOffline = controller.getState().offlineFallback;
    if (isOffline) {
      embedBridge.retryLiveEmbed();
      controller.setOfflineFallback(false, '正在重连 Draw.io 画布…');
      onReloadIframe?.();
    } else {
      embedBridge.enterOfflineFallback('已切换到离线 / 演示画布');
      controller.setOfflineFallback(true, '使用离线 / 演示画布中');
    }
  });

  loadDemoBtn?.addEventListener('click', () => controller.loadDemoDiagram());
  retryEmbedBtn?.addEventListener('click', () => {
    embedBridge.retryLiveEmbed();
    controller.setOfflineFallback(false, '正在重试加载 Draw.io 画布…');
    onReloadIframe?.();
  });

  copyMcpBtn?.addEventListener('click', async () => {
    const snippets = buildMcpConfigSnippets(controller.getState().bridgeHttpUrl);
    if (mcpUrlDisplay) mcpUrlDisplay.textContent = snippets.mcpUrl;
    if (mcpJsonPre) mcpJsonPre.textContent = snippets.antigravityAndClaudeJson;
    if (mcpTomlPre) mcpTomlPre.textContent = snippets.qbotNodeToml;
    mcpModal?.classList.remove('hidden');
    const copied = await copyToClipboard(snippets.antigravityAndClaudeJson);
    if (copied) {
      controller.setBannerNotice('已复制 MCP JSON 配置到剪贴板');
    }
  });

  closeMcpModalBtn?.addEventListener('click', () => mcpModal?.classList.add('hidden'));
  mcpModal?.addEventListener('click', (ev) => {
    if (ev.target === mcpModal) mcpModal.classList.add('hidden');
  });

  copyMcpJsonBtn?.addEventListener('click', async () => {
    const snippets = buildMcpConfigSnippets(controller.getState().bridgeHttpUrl);
    await copyToClipboard(snippets.antigravityAndClaudeJson);
    controller.setBannerNotice('已复制 Antigravity / Claude Code MCP JSON');
  });

  copyMcpTomlBtn?.addEventListener('click', async () => {
    const snippets = buildMcpConfigSnippets(controller.getState().bridgeHttpUrl);
    await copyToClipboard(snippets.qbotNodeToml);
    controller.setBannerNotice('已复制 qbot-node [[mcp]] TOML');
  });

  const resetSaveAsModalState = () => {
    overwriteConfirmPending = false;
    if (confirmSaveAsBtn) confirmSaveAsBtn.textContent = '保存到本机';
    if (saveAsFeedback) {
      saveAsFeedback.textContent = '';
      saveAsFeedback.className = 'save-as-feedback hidden';
    }
  };

  saveAsBtn?.addEventListener('click', async () => {
    resetSaveAsModalState();
    const state = controller.getState();
    if (saveAsCurrentPathEl) {
      saveAsCurrentPathEl.textContent = state.filePath || '未绑定本地文件（仅内存）';
    }
    saveAsModal?.classList.remove('hidden');
    const info = await controller.fetchFileInfo();
    if (saveAsCurrentPathEl) {
      saveAsCurrentPathEl.textContent = info.filePath || '未绑定本地文件（仅内存）';
    }
    if (saveAsPathInput) {
      saveAsPathInput.value = info.suggestedSaveAsPath;
      saveAsPathInput.focus();
      saveAsPathInput.select();
    }
  });

  closeSaveAsModalBtn?.addEventListener('click', () => {
    saveAsModal?.classList.add('hidden');
    resetSaveAsModalState();
  });
  saveAsModal?.addEventListener('click', (ev) => {
    if (ev.target === saveAsModal) {
      saveAsModal.classList.add('hidden');
      resetSaveAsModalState();
    }
  });
  saveAsPathInput?.addEventListener('input', () => {
    if (overwriteConfirmPending) resetSaveAsModalState();
  });

  const performSaveAs = async () => {
    const targetPath = saveAsPathInput?.value.trim() ?? '';
    if (!targetPath) {
      if (saveAsFeedback) {
        saveAsFeedback.textContent = '请输入要保存的文件路径或文件名';
        saveAsFeedback.className = 'save-as-feedback error';
      }
      return;
    }
    const switchTarget = saveAsSwitchCheckbox ? saveAsSwitchCheckbox.checked : true;
    const result = await controller.saveAsFile({
      targetPath,
      switchTarget,
      overwrite: overwriteConfirmPending,
    });
    if (result.ok) {
      saveAsModal?.classList.add('hidden');
      resetSaveAsModalState();
      return;
    }
    if (result.exists && !overwriteConfirmPending) {
      overwriteConfirmPending = true;
      if (confirmSaveAsBtn) confirmSaveAsBtn.textContent = '确认覆盖保存';
      if (saveAsFeedback) {
        saveAsFeedback.textContent = `文件已存在：${result.filePath}。再次点击「确认覆盖保存」将覆盖该文件，或修改上方文件名。`;
        saveAsFeedback.className = 'save-as-feedback warn';
      }
      return;
    }
    if (saveAsFeedback) {
      saveAsFeedback.textContent = result.error ?? '保存失败';
      saveAsFeedback.className = 'save-as-feedback error';
    }
  };

  confirmSaveAsBtn?.addEventListener('click', () => {
    void performSaveAs();
  });
  saveAsPathInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) {
      ev.preventDefault();
      void performSaveAs();
    }
  });

  downloadDrawioBtn?.addEventListener('click', () => {
    const state = controller.getState();
    const rawName = (saveAsPathInput?.value.trim() || state.docTitle || 'architecture.drawio')
      .split(/[\\/]/)
      .pop() || 'architecture.drawio';
    const fileName = /\.(drawio|xml)$/i.test(rawName) ? rawName : `${rawName}.drawio`;
    const blob = new Blob([state.xml], { type: 'application/xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = url;
    link.download = fileName;
    doc.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    controller.setBannerNotice(`已下载 ${fileName} 到浏览器下载目录`);
  });

  const setAnnotatePopoverOpen = (open: boolean) => {
    annotatePopoverOpen = open;
    humanAnnotatePopover?.classList.toggle('hidden', !open);
    if (toolAnnotateBtn) {
      toolAnnotateBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      toolAnnotateBtn.classList.toggle('btn-active', open);
    }
    if (open) {
      void controller.syncLatestCanvasFromEmbed();
      const state = controller.getState();
      const activePage = getActivePage(state.snapshot, state.activePageId);
      const selectedRegularNode = state.selectedIds.find((id) => {
        const node = activePage?.nodes.find((n) => n.id === id);
        return Boolean(node && !node.isReviewNote && !node.isHumanAnnotation);
      });
      if (annotateTargetSelect && selectedRegularNode) {
        annotateTargetSelect.value = selectedRegularNode;
      }
      annotateTextInput?.focus();
    }
  };

  toolAnnotateBtn?.addEventListener('click', () => {
    setAnnotatePopoverOpen(!annotatePopoverOpen);
  });
  closeAnnotatePopoverBtn?.addEventListener('click', () => {
    setAnnotatePopoverOpen(false);
  });

  function bindHitlButton(button: HTMLButtonElement): void {
    if (button.dataset.hitlBound === '1') return;
    button.dataset.hitlBound = '1';
    let dragging = false;
    let dragActive = false;
    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;

    const cleanup = () => {
      doc.removeEventListener('pointermove', onMove);
      doc.removeEventListener('pointerup', onUp);
      doc.removeEventListener('pointercancel', onCancel);
      doc.removeEventListener('keydown', onEscape);
    };
    const framePoint = (clientX: number, clientY: number) => {
      const rect = drawioFrame?.getBoundingClientRect();
      const inFrame = Boolean(rect && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom);
      return { inFrame, x: rect ? clientX - rect.left : 0, y: rect ? clientY - rect.top : 0 };
    };
    const finish = () => {
      dragging = false;
      dragActive = false;
      pointerId = null;
      canvasDropOverlay?.classList.add('hidden');
      button.classList.remove('btn-active');
      cleanup();
    };
    const onMove = (event: PointerEvent) => {
      if (!dragging || event.pointerId !== pointerId) return;
      if (!dragActive && Math.hypot(event.clientX - startX, event.clientY - startY) > 6) {
        dragActive = true;
        canvasDropOverlay?.classList.remove('hidden');
        button.classList.add('btn-active');
        setHitlPaletteOpen(false);
      }
      if (!dragActive) return;
      const kind = button.dataset.hitlKind!;
      const point = framePoint(event.clientX, event.clientY);
      if (dragAnnotateGhost) {
        const paneRect = canvasPane?.getBoundingClientRect();
        if (paneRect) {
          dragAnnotateGhost.style.left = `${event.clientX - paneRect.left + 14}px`;
          dragAnnotateGhost.style.top = `${event.clientY - paneRect.top - 16}px`;
        }
        dragAnnotateGhost.textContent = `✦ 放置${button.textContent?.trim() || kind}图元`;
      }
      if (point.inFrame && embedBridge.hasNativePlugin()) {
        embedBridge.sendPluginMessage({ type: 'qbotdraw:hitl_drag_move', kind, x: point.x, y: point.y });
      }
    };
    const onCancel = () => {
      if (dragActive && embedBridge.hasNativePlugin()) embedBridge.sendPluginMessage({ type: 'qbotdraw:hitl_drag_cancel' });
      finish();
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    const onUp = (event: PointerEvent) => {
      if (!dragging || event.pointerId !== pointerId) return;
      const kind = button.dataset.hitlKind!;
      const wasDrag = dragActive;
      const point = framePoint(event.clientX, event.clientY);
      finish();
      if (wasDrag && !point.inFrame) {
        if (embedBridge.hasNativePlugin()) embedBridge.sendPluginMessage({ type: 'qbotdraw:hitl_drag_cancel' });
        return;
      }
      try {
        if (wasDrag && embedBridge.hasNativePlugin() && HITL_NODE_CATALOG.some((entry) => entry.kind === kind)) {
          embedBridge.sendPluginMessage({ type: 'qbotdraw:hitl_drag_drop', kind, x: point.x, y: point.y });
        } else {
          controller.insertHitlNode(kind);
        }
      } catch (error) {
        controller.setBannerNotice(error instanceof Error ? error.message : '插入图元失败');
      }
    };
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragging = true;
      dragActive = false;
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      doc.addEventListener('pointermove', onMove);
      doc.addEventListener('pointerup', onUp);
      doc.addEventListener('pointercancel', onCancel);
      doc.addEventListener('keydown', onEscape);
    });
  }

  function renderHitlPalette(): void {
    if (hitlPaletteGrid) {
      hitlPaletteGrid.innerHTML = HITL_NODE_CATALOG.map((entry) => `<button type="button" class="hitl-palette-item" data-hitl-kind="${escapeHtml(entry.kind)}" title="${escapeHtml(entry.description)}"><span class="hitl-palette-icon">${entry.iconSvg}</span><span>${escapeHtml(entry.nameZh)}</span><small>${escapeHtml(entry.name)}</small></button>`).join('');
      hitlPaletteGrid.querySelectorAll<HTMLButtonElement>('[data-hitl-kind]').forEach(bindHitlButton);
    }
    const custom = controller.getState().settings.customNodePresets;
    hitlCustomPaletteWrap?.classList.toggle('hidden', custom.length === 0);
    if (hitlCustomPalette) {
      hitlCustomPalette.innerHTML = custom.map((preset) => `<button type="button" class="hitl-palette-item" data-hitl-kind="${escapeHtml(preset.kind)}" title="${escapeHtml(preset.category)}"><span class="hitl-palette-icon">${renderCustomPresetIcon(preset)}</span><span>${escapeHtml(preset.label)}</span><small>${escapeHtml(preset.kind)}</small></button>`).join('');
      hitlCustomPalette.querySelectorAll<HTMLButtonElement>('[data-hitl-kind]').forEach(bindHitlButton);
    }
  }

  hitlQuickButtons?.querySelectorAll<HTMLButtonElement>('[data-hitl-kind]').forEach(bindHitlButton);
  toggleHitlPaletteBtn?.addEventListener('click', () => setHitlPaletteOpen(!hitlPaletteOpen));
  closeHitlPaletteBtn?.addEventListener('click', () => setHitlPaletteOpen(false));
  humanToolsDock?.addEventListener('click', (event) => {
    if (event.target === humanToolsDock) setHitlPaletteOpen(false);
  });

  // Drag-from-floating-button onto any Draw.io node
  let activeHoverId: string | null = null;
  hooks?.registerHoverListener?.((targetId, targetLabel) => {
    activeHoverId = targetId;
    if (dragAnnotateGhost) {
      dragAnnotateGhost.textContent = targetId
        ? `💬 放手标注 → ${targetLabel || targetId}`
        : '💬 放手放置自由标注意见';
      dragAnnotateGhost.classList.toggle('has-target', Boolean(targetId));
    }
  });

  if (dragAnnotateBtn) {
    let dragging = false;
    let dragActive = false;
    let startX = 0;
    let startY = 0;
    let activePointerId: number | null = null;

    const cleanupDragListeners = () => {
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerup', onPointerUp);
      doc.removeEventListener('pointercancel', onPointerCancel);
      doc.removeEventListener('keydown', onEscapeCancel);
    };

    const endDragOverlay = () => {
      dragging = false;
      dragActive = false;
      activePointerId = null;
      activeHoverId = null;
      canvasDropOverlay?.classList.add('hidden');
      dragAnnotateGhost?.classList.remove('has-target');
      dragAnnotateBtn.classList.remove('btn-active');
      cleanupDragListeners();
    };

    const toIframeCoords = (clientX: number, clientY: number): { inFrame: boolean; x: number; y: number } => {
      const rect = drawioFrame?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return { inFrame: false, x: 0, y: 0 };
      }
      const inFrame =
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom;
      return { inFrame, x: clientX - rect.left, y: clientY - rect.top };
    };

    const positionGhost = (clientX: number, clientY: number) => {
      if (!dragAnnotateGhost || !canvasPane) return;
      const paneRect = canvasPane.getBoundingClientRect();
      dragAnnotateGhost.style.left = `${Math.round(clientX - paneRect.left + 14)}px`;
      dragAnnotateGhost.style.top = `${Math.round(clientY - paneRect.top - 16)}px`;
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!dragging || (activePointerId !== null && ev.pointerId !== activePointerId)) return;
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (!dragActive && dist > 6) {
        dragActive = true;
        setAnnotatePopoverOpen(false);
        canvasDropOverlay?.classList.remove('hidden');
        dragAnnotateBtn.classList.add('btn-active');
      }
      if (!dragActive) return;

      positionGhost(ev.clientX, ev.clientY);
      const { inFrame, x, y } = toIframeCoords(ev.clientX, ev.clientY);
      if (inFrame && embedBridge.hasNativePlugin()) {
        embedBridge.sendPluginMessage({
          type: 'qbotdraw:annotate_drag_move',
          x,
          y,
        });
      } else if (dragAnnotateGhost) {
        dragAnnotateGhost.textContent = inFrame
          ? '💬 放手放置标注意见'
          : '💬 拖到左侧画布节点上放手';
      }
    };

    const onPointerCancel = () => {
      if (dragActive && embedBridge.hasNativePlugin()) {
        embedBridge.sendPluginMessage({ type: 'qbotdraw:annotate_drag_cancel' });
      }
      endDragOverlay();
    };

    const onEscapeCancel = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        onPointerCancel();
      }
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (!dragging || (activePointerId !== null && ev.pointerId !== activePointerId)) return;
      const wasDrag = dragActive;
      const { inFrame, x, y } = toIframeCoords(ev.clientX, ev.clientY);
      endDragOverlay();

      if (!wasDrag) {
        if (embedBridge.hasNativePlugin()) {
          controller.setBannerNotice('提示：按住「拖到节点标注」直接拖到画布任意节点上放手即可生成并编辑');
        } else {
          setAnnotatePopoverOpen(!annotatePopoverOpen);
        }
        return;
      }

      if (!inFrame) return;

      if (embedBridge.hasNativePlugin()) {
        embedBridge.sendPluginMessage({
          type: 'qbotdraw:annotate_drag_drop',
          x,
          y,
        });
      } else {
        const state = controller.getState();
        const activePage = getActivePage(state.snapshot, state.activePageId);
        const selectedRegular = state.selectedIds.find((id) => {
          const n = activePage?.nodes.find((item) => item.id === id);
          return Boolean(n && !n.isReviewNote && !n.isHumanAnnotation);
        });
        controller.addHumanAnnotation({
          targetId: activeHoverId ?? selectedRegular,
          text: '',
          tag: 'human_opinion',
        });
        setAnnotatePopoverOpen(true);
      }
    };

    dragAnnotateBtn.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      dragging = true;
      dragActive = false;
      activePointerId = ev.pointerId;
      startX = ev.clientX;
      startY = ev.clientY;
      doc.addEventListener('pointermove', onPointerMove);
      doc.addEventListener('pointerup', onPointerUp);
      doc.addEventListener('pointercancel', onPointerCancel);
      doc.addEventListener('keydown', onEscapeCancel);
    });
  }

  const placeHumanAnnotationFromPopover = () => {
    const targetId = annotateTargetSelect?.value || undefined;
    const text = annotateTextInput?.value ?? '';
    controller.addHumanAnnotation({
      targetId,
      text,
      tag: 'human_opinion',
    });
    if (annotateTextInput) {
      annotateTextInput.value = '';
    }
  };

  placeAnnotationBtn?.addEventListener('click', placeHumanAnnotationFromPopover);
  annotateTextInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && !ev.isComposing) {
      ev.preventDefault();
      placeHumanAnnotationFromPopover();
    }
  });

  sendAnnotationsToAgentBtn?.addEventListener('click', async () => {
    if (countOpenHumanAnnotations(controller.getState().humanAnnotations) === 0) return;
    setAnnotatePopoverOpen(false);
    try {
      await controller.sendOpenHumanAnnotationsToAgent();
    } catch (err) {
      controller.setBannerNotice(err instanceof Error ? err.message : '发送标注给 Agent 失败');
    }
  });

  contextModeSelect?.addEventListener('change', () => {
    controller.setContextMode(contextModeSelect.value as 'selection' | 'page' | 'full');
  });
  clearSelectionBtn?.addEventListener('click', () => controller.clearSelection());
  conflictAcceptRemoteBtn?.addEventListener('click', () => controller.acceptRemoteConflict());
  conflictForceLocalBtn?.addEventListener('click', () => controller.forcePushLocalConflict());

  refreshAgentsBtn?.addEventListener('click', () => {
    void controller.refreshAgents();
  });

  agentSelect?.addEventListener('change', () => {
    if (agentSelect.value) controller.setSelectedAgent(agentSelect.value);
  });

  modelSelect?.addEventListener('change', () => {
    controller.setSelectedModel(modelSelect.value);
  });

  doc.querySelectorAll<HTMLButtonElement>('.mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as WorkflowMode | undefined;
      if (mode) controller.setWorkflowMode(mode);
    });
  });

  doc.querySelectorAll<HTMLInputElement>('input[name="chat-submode"]').forEach((input) => {
    input.addEventListener('change', () => {
      if (input.checked) {
        controller.setChatSubMode(input.value as 'propose' | 'ask');
      }
    });
  });

  sendChatBtn?.addEventListener('click', async () => {
    const text = chatPromptInput?.value ?? '';
    if (!text.trim()) return;
    if (chatPromptInput) chatPromptInput.value = '';
    try {
      await controller.sendChatPrompt(text, selectedPromptMode ?? undefined);
      selectedPromptMode = null;
    } catch (err) {
      controller.setBannerNotice(err instanceof Error ? err.message : '发送失败');
    }
  });

  chatPromptInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      sendChatBtn?.click();
    }
  });

  runReviewBtn?.addEventListener('click', async () => {
    try {
      const rubric = controller.getState().settings.reviewRubrics.find((item) => item.id === reviewRubricSelect?.value);
      const focus = [rubric?.prompt, reviewFocusInput?.value.trim()].filter(Boolean).join('\n\n');
      await controller.runParallelReview(focus);
    } catch (err) {
      controller.setBannerNotice(err instanceof Error ? err.message : '并行评审启动失败');
    }
  });

  clonePageBtn?.addEventListener('click', () => {
    controller.cloneActivePageForRoundtable(clonePageName?.value ?? '');
    if (clonePageName) clonePageName.value = '';
  });

  comparePagesBtn?.addEventListener('click', async () => {
    const a = comparePageA?.value;
    const b = comparePageB?.value;
    if (!a || !b || a === b) {
      controller.setBannerNotice('请先创建或选择两个不同的页面进行对比');
      return;
    }
    try {
      await controller.comparePages(a, b, compareCriteriaInput?.value);
    } catch (err) {
      controller.setBannerNotice(err instanceof Error ? err.message : '方案对比失败');
    }
  });

  startDryRunBtn?.addEventListener('click', async () => {
    const scenario = dryRunScenarioInput?.value ?? '';
    if (!scenario.trim()) {
      controller.setBannerNotice('请输入要推演的场景描述');
      return;
    }
    try {
      await controller.startDryRun(scenario, dryRunEntrySelect?.value || undefined);
    } catch (err) {
      controller.setBannerNotice(err instanceof Error ? err.message : '流程推演启动失败');
    }
  });

  dryRunPrevBtn?.addEventListener('click', () => controller.stepDryRun(-1));
  dryRunNextBtn?.addEventListener('click', () => controller.stepDryRun(1));
  dryRunStopBtn?.addEventListener('click', () => {
    void controller.stopDryRun();
  });

  threadSelect?.addEventListener('change', () => {
    const val = threadSelect.value;
    if (val) {
      void controller.selectThread(val);
    }
  });
  newThreadBtn?.addEventListener('click', () => {
    void controller.createNewThread();
  });
  deleteThreadBtn?.addEventListener('click', () => {
    void controller.deleteActiveThread();
  });

  function render(state: Readonly<WorkbenchState>): void {
    // Theme & collapse
    doc.documentElement.setAttribute('data-theme', state.theme);
    sidebarEl?.classList.toggle('collapsed', state.sidebarCollapsed);
    expandBtn?.classList.toggle('hidden', !state.sidebarCollapsed);

    doc.querySelectorAll<HTMLButtonElement>('.mode-tab[data-mode]').forEach((button) => {
      const active = button.dataset.mode === state.workflowMode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    workflowReviewPanel?.classList.toggle('hidden', state.workflowMode !== 'parallel_review');
    workflowComparePanel?.classList.toggle('hidden', state.workflowMode !== 'roundtable');
    workflowDryRunPanel?.classList.toggle('hidden', state.workflowMode !== 'dry_run');

    if (promptPresetChips) {
      promptPresetChips.classList.toggle('hidden', state.settings.promptPresets.length === 0 || state.workflowMode !== 'chat_patch');
      promptPresetChips.innerHTML = state.settings.promptPresets.map((preset) => `<button type="button" class="prompt-preset-chip" data-prompt-preset="${escapeHtml(preset.id)}" title="${escapeHtml(preset.description || preset.prompt)}">${escapeHtml(preset.label)}</button>`).join('');
      promptPresetChips.querySelectorAll<HTMLButtonElement>('[data-prompt-preset]').forEach((button) => {
        button.addEventListener('click', () => {
          const preset = state.settings.promptPresets.find((item) => item.id === button.dataset.promptPreset);
          if (!preset || !chatPromptInput) return;
          chatPromptInput.value = preset.prompt;
          selectedPromptMode = preset.mode;
          chatPromptInput.focus();
        });
      });
    }
    if (reviewRubricSelect) {
      const previous = reviewRubricSelect.value;
      reviewRubricSelect.innerHTML = [
        '<option value="">默认综合评审</option>',
        ...state.settings.reviewRubrics.map((rubric) => `<option value="${escapeHtml(rubric.id)}" title="${escapeHtml(rubric.prompt)}">${escapeHtml(rubric.name)}</option>`),
      ].join('');
      if (state.settings.reviewRubrics.some((rubric) => rubric.id === previous)) reviewRubricSelect.value = previous;
    }

    const inspectorView = buildSemanticInspectorView(state);
    semanticInspector?.classList.toggle('hidden', inspectorView === null);
    if (semanticInspectorTarget) semanticInspectorTarget.textContent = inspectorView?.target ?? '';
    const nextInspectorKey = inspectorView
      ? `${inspectorView.nodeId ?? inspectorView.edgeId}:${state.revision}:${JSON.stringify([state.settings.inspectorCustomFields, state.settings.customNodePresets, state.settings.customEdgePresets])}`
      : '';
    if (semanticInspectorBody && nextInspectorKey !== inspectorRenderKey) {
      semanticInspectorBody.innerHTML = inspectorView?.html ?? '';
      inspectorRenderKey = nextInspectorKey;
    }
    renderHitlPalette();
    if (templatesModal && !templatesModal.classList.contains('hidden')) renderTemplates();

    // Offline fallback toggle
    offlineCanvas?.classList.toggle('hidden', !state.offlineFallback);
    if (offlineReason) {
      offlineReason.textContent = state.bannerNotice ?? '';
    }
    if (toggleOfflineBtn) {
      toggleOfflineBtn.textContent = state.offlineFallback ? '在线' : '离线';
    }
    if (state.offlineFallback && offlineSvgHost) {
      renderOfflineCanvasSvg(offlineSvgHost, state, (id) => controller.toggleSelectionId(id));
    }

    // Connection badge
    if (wsBadge) {
      wsBadge.className = `status-badge status-${state.connectionStatus}`;
      wsBadge.title = state.connectionDetail ?? `Bridge WebSocket (${state.connectionStatus})`;
    }
    if (wsStatusText) {
      wsStatusText.textContent =
        state.connectionStatus === 'connected'
          ? '已连接'
          : state.connectionStatus === 'connecting'
            ? '连接中…'
            : state.connectionStatus === 'reconnecting'
              ? '重连中…'
              : '未连接';
    }

    if (docTitleEl) {
      docTitleEl.textContent = state.docTitle;
      docTitleEl.title = state.filePath || state.docTitle;
    }
    if (undoCount) undoCount.textContent = String(state.undoStackDepth);
    if (bannerNotice) {
      bannerNotice.classList.toggle('hidden', !state.bannerNotice);
      bannerNotice.textContent = state.bannerNotice ?? '';
    }
    if (state.bannerNotice !== lastBannerNotice) {
      lastBannerNotice = state.bannerNotice;
      if (bannerTimer) {
        clearTimeout(bannerTimer);
        bannerTimer = null;
      }
      if (state.bannerNotice) {
        bannerTimer = setTimeout(() => {
          bannerTimer = null;
          controller.setBannerNotice(null);
        }, 3500);
      }
    }

    // Pages dropdowns
    const pages = state.snapshot?.pages ?? [];
    const populatePageSelect = (sel: HTMLSelectElement | null, selectedVal: string) => {
      if (!sel) return;
      sel.innerHTML = pages
        .map(
          (p) =>
            `<option value="${escapeHtml(p.id)}" ${p.id === selectedVal ? 'selected' : ''}>${escapeHtml(p.name)}</option>`,
        )
        .join('');
    };
    populatePageSelect(pageSelect, state.activePageId);
    populatePageSelect(comparePageA, comparePageA?.value || pages[0]?.id || '');
    populatePageSelect(
      comparePageB,
      comparePageB?.value || pages[1]?.id || pages[0]?.id || '',
    );

    // Sync Conflict Banner
    if (conflictSection && conflictRevBadge && conflictMessage) {
      const conflict = state.syncConflict;
      conflictSection.classList.toggle('hidden', conflict === null);
      if (conflict) {
        conflictRevBadge.textContent = `v${conflict.serverRevision}`;
        const baseInfo =
          conflict.clientBaseRevision !== undefined
            ? `（共享版 v${conflict.serverRevision}，本地基于 v${conflict.clientBaseRevision}）`
            : `（共享版 v${conflict.serverRevision}）`;
        conflictMessage.textContent = `共享画布已更新${baseInfo} — 已保留你的本地编辑，未覆盖他人修改。`;
      }
    }

    // qbot Approval Banner
    if (approvalSection && approvalCount && approvalList) {
      approvalSection.classList.toggle('hidden', state.pendingApprovals.length === 0);
      approvalCount.textContent = String(state.pendingApprovals.length);
      approvalList.innerHTML = state.pendingApprovals
        .map((req) => {
          const argsPreview =
            req.argumentsPreview !== undefined
              ? `<pre class="code-pre">${escapeHtml(
                  typeof req.argumentsPreview === 'string'
                    ? req.argumentsPreview
                    : JSON.stringify(req.argumentsPreview, null, 2),
                )}</pre>`
              : '';
          return `
            <div class="approval-item" data-tool-call-id="${escapeHtml(req.toolCallId)}">
              <div class="item-title">${escapeHtml(req.toolName)} <span class="muted-text">(${escapeHtml(req.botId)})</span></div>
              ${req.summary ? `<div class="muted-text">${escapeHtml(req.summary)}</div>` : ''}
              ${argsPreview}
              <input type="text" class="input-text approval-reason-input" placeholder="可选：填写拒绝原因…" />
              <label class="radio-pill">
                <input type="checkbox" class="approval-remember-input" />
                <span>记住此次审批</span>
              </label>
              <div class="approval-actions">
                <button type="button" class="btn btn-sm btn-ok" data-action="approve">允许</button>
                <button type="button" class="btn btn-sm btn-danger-ghost" data-action="deny">拒绝</button>
              </div>
            </div>`;
        })
        .join('');

      approvalList.querySelectorAll<HTMLElement>('.approval-item').forEach((card) => {
        const toolCallId = card.dataset.toolCallId;
        if (!toolCallId) return;
        const reasonInput = card.querySelector<HTMLInputElement>('.approval-reason-input');
        const rememberInput = card.querySelector<HTMLInputElement>('.approval-remember-input');
        card.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const action = btn.dataset.action;
            const reason = reasonInput?.value.trim() || undefined;
            const remember = rememberInput?.checked ? true : undefined;
            if (action === 'approve') {
              void controller.decideQbotApproval({
                toolCallId,
                decision: 'approve',
                ...(remember ? { remember } : {}),
              });
            } else if (action === 'deny') {
              void controller.decideQbotApproval({
                toolCallId,
                decision: 'deny',
                ...(reason ? { reason } : {}),
              });
            }
          });
        });
      });
    }

    // Selection-as-Context Picker
    const activePage = getActivePage(state.snapshot, state.activePageId);
    if (contextModeSelect) contextModeSelect.value = state.contextMode;
    if (pickerModeHint) {
      pickerModeHint.textContent = state.nativePluginActive
        ? '画布实时同步'
        : state.offlineFallback
          ? '画布与侧栏同步'
          : '需从侧栏点选';
    }

    const resolvedLabels = state.selectedIds.map((id) => {
      const node = activePage?.nodes.find((n) => n.id === id);
      const edge = activePage?.edges.find((e) => e.id === id);
      return stripHtmlForDisplay(node?.label || edge?.label || id, 28);
    });

    if (agentSelectionBanner) {
      if (resolvedLabels.length === 0) {
        agentSelectionBanner.className = 'agent-sync-pill empty';
        agentSelectionBanner.textContent = '未选节点';
      } else {
        const preview =
          resolvedLabels.length <= 2
            ? resolvedLabels.join('、')
            : `${resolvedLabels.slice(0, 2).join('、')} 等 ${resolvedLabels.length} 项`;
        const neighborCount =
          state.contextMode === 'selection'
            ? (state.selectionContext?.neighborNodes.length ?? 0)
            : 0;
        const neighborSuffix = neighborCount > 0 ? ` +${neighborCount}` : '';
        if (state.connectionStatus === 'connected') {
          agentSelectionBanner.className = 'agent-sync-pill synced';
          agentSelectionBanner.textContent = `已同步：${preview}${neighborSuffix}`;
        } else {
          agentSelectionBanner.className = 'agent-sync-pill local';
          agentSelectionBanner.textContent = `已选：${preview}${neighborSuffix}`;
        }
      }
    }

    clearSelectionBtn?.classList.toggle('hidden', state.selectedIds.length === 0);

    if (selectionSyncNote) {
      selectionSyncNote.textContent = state.nativePluginActive
        ? '原生插件模式：在左侧画布点选图形会自动同步给 Agent。'
        : state.offlineFallback
          ? '离线画布模式：点击左侧图形或在下方点选节点，均会同步给 Agent。'
          : '嵌入模式需从下方点选节点同步给 Agent。';
    }

    const selectedNodes: GraphNode[] = state.selectionContext?.primaryNodes ?? [];
    if (selectionChips) {
      selectionChips.classList.toggle('hidden', state.selectedIds.length === 0);
      if (state.selectedIds.length === 0) {
        selectionChips.innerHTML = '';
      } else {
        selectionChips.innerHTML = state.selectedIds
          .map((id) => {
            const node = activePage?.nodes.find((n) => n.id === id);
            const edge = activePage?.edges.find((e) => e.id === id);
            const label = stripHtmlForDisplay(node?.label || edge?.label || id, 24);
            const draftClass = node?.isProposal || edge?.isProposal ? ' chip-draft' : '';
            return `<button type="button" class="chip chip-active${draftClass}" data-unselect-id="${escapeHtml(id)}">${escapeHtml(label)} ✕</button>`;
          })
          .join('');
        selectionChips.querySelectorAll<HTMLButtonElement>('[data-unselect-id]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.dataset.unselectId;
            if (id) controller.toggleSelectionId(id);
          });
        });
      }
    }

    if (selectionMetaDetail) {
      const annotated = selectedNodes.filter(
        (n) => n.metadata.code_ref || n.metadata.status || n.metadata.spec,
      );
      selectionMetaDetail.classList.toggle('hidden', annotated.length === 0);
      selectionMetaDetail.innerHTML = annotated
        .map(
          (n) => `
          <div>
            <strong>${escapeHtml(stripHtmlForDisplay(n.label, 36))}</strong>
            <div class="meta-kv">
              ${n.metadata.status ? `<span class="meta-tag">状态=${escapeHtml(n.metadata.status)}</span>` : ''}
              ${n.metadata.code_ref ? `<span class="meta-tag">代码=${escapeHtml(n.metadata.code_ref)}</span>` : ''}
            </div>
            ${n.metadata.spec ? `<div class="muted-text">${escapeHtml(n.metadata.spec)}</div>` : ''}
          </div>`,
        )
        .join('');
    }

    if (nodePickerList) {
      const nodes =
        activePage?.nodes.filter((n) => !n.isReviewNote && !n.isHumanAnnotation) ?? [];
      const selectedSet = new Set(state.selectedIds);
      if (nodes.length === 0) {
        nodePickerList.innerHTML = '<span class="muted-text">画布中还没有节点。</span>';
      } else {
        nodePickerList.innerHTML = nodes
          .map((n) => {
            const active = selectedSet.has(n.id) ? ' chip-active' : '';
            const draft = n.isProposal ? ' chip-draft' : '';
            const cleanLabel = stripHtmlForDisplay(n.label || n.id, 30) || n.id;
            const title = [n.metadata.code_ref, n.metadata.status, n.metadata.spec]
              .filter(Boolean)
              .join(' · ');
            return `<button type="button" class="chip${active}${draft}" data-pick-id="${escapeHtml(n.id)}" title="${escapeHtml(title)}">${escapeHtml(cleanLabel)}</button>`;
          })
          .join('');
        nodePickerList.querySelectorAll<HTMLButtonElement>('[data-pick-id]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.dataset.pickId;
            if (id) controller.toggleSelectionId(id);
          });
        });
      }
    }

    // Dry-Run entry node selector & Human Annotate target selector
    const regularNodes =
      activePage?.nodes.filter((n) => !n.isReviewNote && !n.isHumanAnnotation) ?? [];
    if (dryRunEntrySelect) {
      const currentVal = dryRunEntrySelect.value || state.selectedIds[0] || '';
      dryRunEntrySelect.innerHTML = [
        '<option value="">（自动：优先选中节点 / 首个节点）</option>',
        ...regularNodes.map(
          (n) =>
            `<option value="${escapeHtml(n.id)}" ${n.id === currentVal ? 'selected' : ''}>${escapeHtml(stripHtmlForDisplay(n.label || n.id, 32) || n.id)}</option>`,
        ),
      ].join('');
    }
    if (annotateTargetSelect) {
      const prevVal = annotateTargetSelect.value;
      const selectedRegular = state.selectedIds.find((id) =>
        regularNodes.some((n) => n.id === id),
      );
      const nextTarget =
        prevVal && regularNodes.some((n) => n.id === prevVal)
          ? prevVal
          : (selectedRegular ?? '');
      annotateTargetSelect.innerHTML = [
        '<option value="">自由指向箭头（放到图上后可拖动箭头绑定节点）</option>',
        ...regularNodes.map(
          (n) =>
            `<option value="${escapeHtml(n.id)}" ${n.id === nextTarget ? 'selected' : ''}>指向：${escapeHtml(stripHtmlForDisplay(n.label || n.id, 30) || n.id)}</option>`,
        ),
      ].join('');
    }

    // Human Tools annotations badge & list
    const annotations = state.humanAnnotations;
    const annotationView = buildHumanAnnotationPanelView(annotations);
    if (humanAnnotationCount) {
      humanAnnotationCount.textContent = annotationView.countText;
      humanAnnotationCount.title = annotationView.countTitle;
      humanAnnotationCount.classList.toggle('hidden', annotationView.open === 0);
    }
    if (toolAnnotateBtn) {
      toolAnnotateBtn.title = `查看或管理当前页用户标注意见（${annotationView.countTitle}）`;
    }
    if (sendAnnotationsToAgentBtn) {
      sendAnnotationsToAgentBtn.textContent = annotationView.sendLabel;
      sendAnnotationsToAgentBtn.disabled = annotationView.sendDisabled;
    }
    if (humanAnnotationListWrap && humanAnnotationList) {
      humanAnnotationListWrap.classList.toggle('hidden', annotations.length === 0);
      if (annotations.length === 0) {
        humanAnnotationList.innerHTML = '';
      } else {
        humanAnnotationList.innerHTML = annotationView.rowsHtml;
        humanAnnotationList
          .querySelectorAll<HTMLButtonElement>('[data-locate-human]')
          .forEach((btn) => {
            btn.addEventListener('click', () => {
              const id = btn.dataset.locateHuman;
              if (id) {
                controller.setSelection([id], {
                  notifyBridge: true,
                  pushToCanvas: true,
                });
              }
            });
          });
        humanAnnotationList
          .querySelectorAll<HTMLButtonElement>('[data-delete-human]')
          .forEach((btn) => {
            btn.addEventListener('click', () => {
              const id = btn.dataset.deleteHuman;
              if (id) controller.deleteHumanAnnotation(id);
            });
          });
      }
    }

    // Draft Proposal Inbox (auto-hide when 0)
    proposalsSection?.classList.toggle('hidden', state.pendingProposals.length === 0);
    if (proposalCount && proposalList) {
      proposalCount.textContent = String(state.pendingProposals.length);
      if (state.pendingProposals.length === 0) {
        proposalList.innerHTML = '';
      } else {
        proposalList.innerHTML = state.pendingProposals
          .map((group, idx) => {
            const headline = group.purpose || group.summaryLabel;
            const totalItems = group.nodeIds.length + group.edgeIds.length;
            const cleanItemLabels = group.itemLabels.map((l) => stripHtmlForDisplay(l, 24)).filter(Boolean);
            const labelsPreview =
              cleanItemLabels.length > 0
                ? cleanItemLabels.length <= 3
                  ? cleanItemLabels.join('、')
                  : `${cleanItemLabels.slice(0, 3).join('、')} 等 ${totalItems} 项`
                : '';
            const showItemsLine =
              Boolean(labelsPreview) && (Boolean(group.purpose) || totalItems > 1);
            const isInspected = state.inspectedProposalId === group.proposalId;
            return `
            <div class="item-row proposal-row proposal-card${isInspected ? ' proposal-row-inspected' : ''}">
              <div class="item-main">
                <div class="proposal-purpose">${escapeHtml(headline)}</div>
                ${showItemsLine ? `<div class="proposal-items-line">涉及：${escapeHtml(labelsPreview)}</div>` : ''}
                <div class="muted-text">
                  ${group.nodeIds.length} 个节点、${group.edgeIds.length} 条连线${group.agent ? ` · 来自 ${escapeHtml(group.agent)}` : ''}
                </div>
              </div>
              <div class="proposal-footer">
                <button type="button" class="btn btn-sm${isInspected ? ' btn-inspect-active' : ''}" data-inspect-idx="${idx}">
                  ${isInspected ? '取消查看' : '在图上查看'}
                </button>
                <div class="inline-controls">
                  <button type="button" class="btn btn-sm btn-ok" data-accept-idx="${idx}">采纳</button>
                  <button type="button" class="btn btn-sm btn-danger-ghost" data-reject-idx="${idx}">驳回</button>
                </div>
              </div>
            </div>`;
          })
          .join('');

        proposalList.querySelectorAll<HTMLButtonElement>('[data-inspect-idx]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const group = state.pendingProposals[Number(btn.dataset.inspectIdx)];
            if (group) controller.inspectProposal(group);
          });
        });
        proposalList.querySelectorAll<HTMLButtonElement>('[data-accept-idx]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const group = state.pendingProposals[Number(btn.dataset.acceptIdx)];
            if (group) void controller.acceptProposal(group);
          });
        });
        proposalList.querySelectorAll<HTMLButtonElement>('[data-reject-idx]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const group = state.pendingProposals[Number(btn.dataset.rejectIdx)];
            if (group) void controller.rejectProposal(group);
          });
        });
      }
    }

    // Review Layer Toggles (auto-hide when 0)
    reviewLayersSection?.classList.toggle('hidden', state.reviewLayers.length === 0);
    if (reviewLayerCount && reviewLayerList) {
      reviewLayerCount.textContent = String(state.reviewLayers.length);
      if (state.reviewLayers.length === 0) {
        reviewLayerList.innerHTML = '';
      } else {
        reviewLayerList.innerHTML = state.reviewLayers
          .map(
            (layer) => `
            <div class="item-row">
              <div class="item-main">
                <div class="item-title">
                  <span class="color-swatch" style="background:${escapeHtml(layer.color)}"></span>
                  ${escapeHtml(layer.name)}
                </div>
                <div class="muted-text">${layer.noteCount} 条批注</div>
              </div>
              <div class="inline-controls">
                <button type="button" class="btn btn-sm" data-toggle-layer="${escapeHtml(layer.id)}">
                  ${layer.visible ? '隐藏' : '显示'}
                </button>
                <button type="button" class="btn btn-sm btn-danger-ghost" data-clear-layer="${escapeHtml(layer.id)}" title="清空该评审图层">
                  ✕
                </button>
              </div>
            </div>`,
          )
          .join('');

        reviewLayerList.querySelectorAll<HTMLButtonElement>('[data-toggle-layer]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.dataset.toggleLayer;
            if (id) controller.toggleReviewLayerVisibility(id);
          });
        });
        reviewLayerList.querySelectorAll<HTMLButtonElement>('[data-clear-layer]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.dataset.clearLayer;
            if (id) controller.clearReviewLayer(id);
          });
        });
      }
    }

    // Collapse the entire alerts wrapper when nothing needs user action
    const hasAlerts =
      state.syncConflict !== null ||
      state.pendingApprovals.length > 0 ||
      state.pendingProposals.length > 0 ||
      state.reviewLayers.length > 0 ||
      state.dryRunSteps.length > 0;
    sidebarAlerts?.classList.toggle('hidden', !hasAlerts);

    if (agentSelect) {
      const formatLabel = (p: (typeof state.providers)[number]) =>
        p.id === 'acp' && p.label === 'ACP Agent' ? 'ACP 代理' : p.label;
      const availableProviders = state.providers.filter((p) => p.available);
      const unavailableClis = state.providers.filter((p) => !p.available && p.provider === 'cli');

      if (availableProviders.length > 0) {
        const availableOpts = availableProviders
          .map(
            (p) =>
              `<option value="${escapeHtml(p.id)}" ${p.id === state.selectedAgentId ? 'selected' : ''}>● ${escapeHtml(formatLabel(p))}</option>`,
          )
          .join('');
        const unavailableGroup =
          unavailableClis.length > 0
            ? `<optgroup label="未检测到本机 CLI">${unavailableClis
                .map(
                  (p) =>
                    `<option value="${escapeHtml(p.id)}" ${p.id === state.selectedAgentId ? 'selected' : ''}>○ ${escapeHtml(formatLabel(p))}</option>`,
                )
                .join('')}</optgroup>`
            : '';
        agentSelect.innerHTML = `${availableOpts}${unavailableGroup}`;
      } else {
        const fallbackList = unavailableClis.length > 0 ? unavailableClis : state.providers;
        agentSelect.innerHTML = fallbackList
          .map(
            (p) =>
              `<option value="${escapeHtml(p.id)}" ${p.id === state.selectedAgentId ? 'selected' : ''}>○ ${escapeHtml(formatLabel(p))}（未检测到）</option>`,
          )
          .join('');
      }
    }

    if (modelSelect) {
      const currentProvider = state.providers.find((p) => p.id === state.selectedAgentId);
      const shortModelName = (m: string) => {
        const slashIdx = m.indexOf('/');
        return slashIdx !== -1 && slashIdx < m.length - 1 ? m.slice(slashIdx + 1) : m;
      };
      const defaultModel = currentProvider?.defaultModel;
      const defaultOptLabel = defaultModel
        ? `默认 (${shortModelName(defaultModel)})`
        : '默认模型';
      const extraModels = (currentProvider?.models ?? []).filter((m) => m !== defaultModel);

      modelSelect.innerHTML = [
        `<option value="" ${state.selectedModel === '' ? 'selected' : ''}>${escapeHtml(defaultOptLabel)}</option>`,
        ...extraModels.map(
          (m) =>
            `<option value="${escapeHtml(m)}" ${state.selectedModel === m ? 'selected' : ''}>${escapeHtml(shortModelName(m))}</option>`,
        ),
      ].join('');
      modelSelect.title = state.selectedModel
        ? `当前指定模型：${state.selectedModel}`
        : defaultModel
          ? `CLI 当前默认模型：${defaultModel}`
          : '使用该本机 CLI 当前配置/账号默认模型';
    }

    if (multiAgentGrid) {
      const checkedSet = new Set(state.multiReviewAgentIds);
      const sortedProviders = [...state.providers].sort(
        (a, b) => Number(b.available) - Number(a.available),
      );
      multiAgentGrid.innerHTML = sortedProviders
        .map((p) => {
          const label = p.id === 'acp' && p.label === 'ACP Agent' ? 'ACP 代理' : p.label;
          const checked = p.available && checkedSet.has(p.id);
          const itemClass = p.available ? 'agent-check-item' : 'agent-check-item unavailable';
          const reasonTitle = !p.available && p.reason ? ` title="${escapeHtml(p.reason)}"` : '';
          return `
          <label class="${itemClass}"${reasonTitle}>
            <input type="checkbox" data-review-agent="${escapeHtml(p.id)}" ${checked ? 'checked' : ''} ${p.available ? '' : 'disabled'} />
            <span>${escapeHtml(label)}</span>${p.available ? '' : '<small class="agent-unavailable-tag">未就绪</small>'}
          </label>`;
        })
        .join('');
      multiAgentGrid.querySelectorAll<HTMLInputElement>('[data-review-agent]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const id = cb.dataset.reviewAgent;
          if (id) controller.toggleMultiReviewAgent(id);
        });
      });
    }

    if (runReviewBtn) {
      runReviewBtn.disabled = state.reviewRunning;
      runReviewBtn.textContent = state.reviewRunning ? '评审中…' : '开始评审';
    }

    const ctx = state.designContext;
    const pageNoteCount = Object.values(ctx.pageNotes).filter((v) => v.trim().length > 0).length;
    const contextItemCount =
      (ctx.documentBrief.trim().length > 0 ? 1 : 0) + pageNoteCount + ctx.entries.length;
    if (contextBadge) {
      contextBadge.textContent = String(contextItemCount);
      contextBadge.classList.toggle('hidden', contextItemCount === 0);
    }
    if (reviewContextText) {
      if (contextItemCount > 0) {
        const who = ctx.updatedBy && ctx.updatedBy !== 'user' ? `最近来自 ${ctx.updatedBy} · ` : '';
        reviewContextText.textContent = `📋 已载入共享上下文（${who}${contextItemCount} 项），评审专家将自动读取`;
      } else {
        reviewContextText.textContent = '📋 暂无共享上下文 — 点击补充或让 Gemini 调用 sync_design_context';
      }
    }
    if (contextModal && !contextModal.classList.contains('hidden')) {
      fillContextModalMetaAndEntries(state);
    }

    if (reviewProgressList) {
      const statusLabel = (s: string): string =>
        s === 'queued'
          ? '排队中'
          : s === 'running'
            ? '评审中…'
            : s === 'done' || s === 'completed'
              ? '已完成'
              : s === 'error'
                ? '失败'
                : s;
      const entries = Object.values(state.reviewProgress);
      reviewProgressList.innerHTML = entries
        .map((ev) => {
          const detail =
            ev.status === 'error'
              ? `<div class="review-progress-error">${escapeHtml(ev.error ?? '执行失败')}</div>`
              : ev.summary
                ? `<div class="review-progress-detail">${escapeHtml(ev.summary)}</div>`
                : '';
          const noteSuffix = ev.noteCount !== undefined ? `（${ev.noteCount} 条）` : '';
          return `
          <div class="review-progress-item" data-review-status="${escapeHtml(ev.status)}">
            <div class="review-progress-head">
              <span>${escapeHtml(ev.agent)}</span>
              <span class="muted-text">${escapeHtml(statusLabel(ev.status))}${noteSuffix}</span>
            </div>
            ${detail}
          </div>`;
        })
        .join('');
    }

    // Dry-Run Player
    if (dryRunPlayer && dryRunStepCounter && dryRunStepCard) {
      const hasSteps = state.dryRunSteps.length > 0;
      dryRunPlayer.classList.toggle('hidden', !hasSteps);
      if (hasSteps && state.dryRunActiveIndex >= 0) {
        const step = state.dryRunSteps[state.dryRunActiveIndex];
        dryRunStepCounter.textContent = `${state.dryRunActiveIndex + 1} / ${state.dryRunSteps.length}`;
        dryRunStepCard.innerHTML = step
          ? `<strong>${escapeHtml(step.title)}</strong><div class="muted-text">${escapeHtml(step.explanation)}</div>`
          : '';
      }
    }

    // Thread selector & Chat Stream
    if (threadSelect) {
      const threads = state.threads;
      if (threads.length === 0) {
        threadSelect.innerHTML = '<option value="">当前对话</option>';
      } else {
        const hasActiveInList =
          state.activeThreadId !== null && threads.some((t) => t.id === state.activeThreadId);
        const options: string[] = [];
        if (!hasActiveInList) {
          options.push('<option value="">当前对话（新）</option>');
        }
        for (const t of threads) {
          const selected = t.id === state.activeThreadId ? ' selected' : '';
          options.push(
            `<option value="${escapeHtml(t.id)}"${selected}>${escapeHtml(t.title)} (${t.messageCount})</option>`,
          );
        }
        threadSelect.innerHTML = options.join('');
      }
    }
    deleteThreadBtn?.classList.toggle('hidden', !state.activeThreadId);

    if (chatCount && chatLog) {
      const roleLabel = (role: string): string =>
        role === 'user'
          ? '我'
          : role === 'assistant'
            ? '助手'
            : role === 'system'
              ? '系统'
              : role === 'error'
                ? '错误'
                : role;
      chatCount.textContent = String(state.chatMessages.length);
      if (state.chatMessages.length === 0) {
        chatLog.innerHTML = `<div class="chat-welcome"><div class="chat-welcome-title">直接对话，自动驱动画布协作</div><div class="chat-welcome-desc">不用切模式：想聊架构直接问，需要改图会自动生成虚线草稿，要求评审会贴上批注，也能对比多页或推演流程。</div><div class="quick-prompts"><button type="button" class="quick-prompt-chip" data-quick-prompt="先聊聊这套架构里最容易出问题的瓶颈在哪">聊聊架构瓶颈</button><button type="button" class="quick-prompt-chip" data-quick-prompt="帮我把高可用和限流容灾方案直接画成草稿补丁">画成草稿补丁</button><button type="button" class="quick-prompt-chip" data-quick-prompt="请全面评审当前架构并在图上标出风险批注">评审标出风险</button><button type="button" class="quick-prompt-chip" data-quick-prompt="按步骤推演 5000 人同时断线重连的请求路径">推演重连流程</button></div></div>`;
        chatLog.querySelectorAll<HTMLButtonElement>('[data-quick-prompt]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const prompt = btn.dataset.quickPrompt;
            if (prompt && chatPromptInput) {
              chatPromptInput.value = prompt;
              chatPromptInput.focus();
            }
          });
        });
      } else {
        const actionBadgeLabel = (action?: string): string => {
          switch (action) {
            case 'propose_patch':
              return '✦ 已生成草稿';
            case 'review_notes':
              return '✎ 已添加评审批注';
            case 'compare_pages':
              return '⚖ 方案对比';
            case 'dry_run':
              return '▶ 流程推演';
            default:
              return '';
          }
        };
        chatLog.innerHTML = state.chatMessages
          .map((m) => {
            const actionBadge = m.role === 'assistant' ? actionBadgeLabel(m.detectedAction) : '';
            const modelTag =
              m.role === 'assistant' && m.model
                ? `<span class="chat-model-tag" title="${escapeHtml(m.model)}">· ${escapeHtml(m.model)}</span>`
                : '';
            const bodyHtml =
              m.role === 'assistant'
                ? `<div class="chat-body chat-body-md">${renderChatMarkdown(m.text)}</div>`
                : `<div class="chat-body chat-body-plain">${escapeHtml(m.text)}</div>`;
            return `<div class="chat-bubble role-${escapeHtml(m.role)}"><div class="chat-meta"><span class="chat-meta-left">${escapeHtml(m.agent ?? roleLabel(m.role))}${modelTag}${m.streaming ? ' · 生成中…' : ''}</span>${actionBadge ? `<span class="chat-action-pill">${escapeHtml(actionBadge)}</span>` : ''}</div>${bodyHtml}</div>`;
          })
          .join('');
        chatLog.scrollTop = chatLog.scrollHeight;
      }
    }
  }

  render(controller.getState());
  const unsubscribe = controller.subscribe(render);
  return () => {
    if (bannerTimer) clearTimeout(bannerTimer);
    unsubscribe();
  };
}
