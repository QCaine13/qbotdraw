import { getAgentReviewTheme, GraphNode, HUMAN_ANNOTATION_THEME } from '@qbotdraw/protocol';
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
          <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${strokeWidth}" ${dash} />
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

      return `
        <g data-cell-id="${escapeHtml(n.id)}" style="cursor:pointer">
          <rect x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="8" ry="8"
            fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" ${dash} />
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

  let pickerOpen = false;
  let annotatePopoverOpen = false;
  let overwriteConfirmPending = false;
  let lastBannerNotice: string | null = null;
  let bannerTimer: ReturnType<typeof setTimeout> | null = null;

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
      await controller.sendChatPrompt(text);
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
      await controller.runParallelReview(reviewFocusInput?.value);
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
      multiAgentGrid.innerHTML = state.providers
        .map(
          (p) => {
            const label = p.id === 'acp' && p.label === 'ACP Agent' ? 'ACP 代理' : p.label;
            return `
          <label class="agent-check-item">
            <input type="checkbox" data-review-agent="${escapeHtml(p.id)}" ${checkedSet.has(p.id) ? 'checked' : ''} />
            <span>${escapeHtml(label)}</span>
          </label>`;
          },
        )
        .join('');
      multiAgentGrid.querySelectorAll<HTMLInputElement>('[data-review-agent]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const id = cb.dataset.reviewAgent;
          if (id) controller.toggleMultiReviewAgent(id);
        });
      });
    }

    if (reviewProgressList) {
      const statusLabel = (s: string): string =>
        s === 'queued'
          ? '排队中'
          : s === 'running'
            ? '评审中…'
            : s === 'completed'
              ? '已完成'
              : s === 'error'
                ? '失败'
                : s;
      const entries = Object.values(state.reviewProgress);
      reviewProgressList.innerHTML = entries
        .map(
          (ev) => `
          <div class="item-row">
            <span>${escapeHtml(ev.agent)}</span>
            <span class="muted-text">${escapeHtml(statusLabel(ev.status))}${ev.noteCount !== undefined ? `（${ev.noteCount} 条）` : ''}</span>
          </div>`,
        )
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
