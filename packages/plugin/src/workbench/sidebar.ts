import { getAgentReviewTheme, GraphNode } from '@qbotdraw/protocol';
import { buildMcpConfigSnippets, getActivePage } from '../shared/xml-helpers.js';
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
      const stroke = isHighlighted ? hlColor : isDraft ? '#7c3aed' : '#64748b';
      const dash = isDraft || e.isReviewConnector ? 'stroke-dasharray="6 4"' : '';
      const strokeWidth = isHighlighted ? 3 : 1.75;
      const midX = (x1 + x2) / 2;
      const midY = (y1 + y2) / 2;
      return `
        <g data-cell-id="${escapeHtml(e.id)}" style="cursor:pointer">
          <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${strokeWidth}" ${dash} />
          ${e.label ? `<text x="${midX}" y="${midY - 6}" text-anchor="middle" font-size="11" fill="currentColor">${escapeHtml(e.label)}</text>` : ''}
        </g>`;
    })
    .join('');

  const nodeSvg = visibleNodes
    .map((n) => {
      const pos = nodePos.get(n.id)!;
      const isSelected = selectedSet.has(n.id);
      const isHighlighted = hlNodes.has(n.id);
      const isDraft = Boolean(n.isProposal || n.metadata.status === 'draft');
      const isReview = Boolean(n.isReviewNote);
      const reviewTheme = isReview ? getAgentReviewTheme(n.metadata.agent ?? 'review') : null;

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
      const label = n.label.length > 36 ? `${n.label.slice(0, 35)}…` : n.label;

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
): () => void {
  const sidebarEl = byId<HTMLElement>(doc, 'ai-sidebar');
  const expandBtn = byId<HTMLButtonElement>(doc, 'btn-expand-sidebar');
  const collapseBtn = byId<HTMLButtonElement>(doc, 'btn-collapse-sidebar');
  const themeBtn = byId<HTMLButtonElement>(doc, 'btn-theme-toggle');
  const wsBadge = byId<HTMLElement>(doc, 'ws-status-badge');
  const wsStatusText = byId<HTMLElement>(doc, 'ws-status-text');
  const docTitleEl = byId<HTMLElement>(doc, 'doc-title');
  const pageSelect = byId<HTMLSelectElement>(doc, 'page-select');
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

  const conflictSection = byId<HTMLElement>(doc, 'conflict-section');
  const conflictRevBadge = byId<HTMLElement>(doc, 'conflict-rev-badge');
  const conflictMessage = byId<HTMLElement>(doc, 'conflict-message');
  const conflictAcceptRemoteBtn = byId<HTMLButtonElement>(doc, 'btn-conflict-accept-remote');
  const conflictForceLocalBtn = byId<HTMLButtonElement>(doc, 'btn-conflict-force-local');

  const contextModeSelect = byId<HTMLSelectElement>(doc, 'context-mode-select');
  const clearSelectionBtn = byId<HTMLButtonElement>(doc, 'btn-clear-selection');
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

  const chatCount = byId<HTMLElement>(doc, 'chat-count');
  const chatLog = byId<HTMLElement>(doc, 'chat-log');

  const mcpModal = byId<HTMLElement>(doc, 'mcp-modal');
  const mcpUrlDisplay = byId<HTMLElement>(doc, 'mcp-url-display');
  const mcpJsonPre = byId<HTMLElement>(doc, 'mcp-json-pre');
  const mcpTomlPre = byId<HTMLElement>(doc, 'mcp-toml-pre');
  const closeMcpModalBtn = byId<HTMLButtonElement>(doc, 'btn-close-mcp-modal');
  const copyMcpJsonBtn = byId<HTMLButtonElement>(doc, 'btn-copy-mcp-json');
  const copyMcpTomlBtn = byId<HTMLButtonElement>(doc, 'btn-copy-mcp-toml');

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
      toggleOfflineBtn.textContent = state.offlineFallback ? '在线画布' : '离线画布';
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

    if (docTitleEl) docTitleEl.textContent = state.docTitle;
    if (undoCount) undoCount.textContent = String(state.undoStackDepth);
    if (bannerNotice) {
      bannerNotice.classList.toggle('hidden', !state.bannerNotice);
      bannerNotice.textContent = state.bannerNotice ?? '';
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
      return node?.label || edge?.label || id;
    });

    if (agentSelectionBanner) {
      if (resolvedLabels.length === 0) {
        agentSelectionBanner.className = 'agent-sync-banner empty';
        agentSelectionBanner.textContent = '已同步给 Agent：暂无选中节点';
      } else {
        const preview =
          resolvedLabels.length <= 3
            ? resolvedLabels.join('、')
            : `${resolvedLabels.slice(0, 3).join('、')} 等 ${resolvedLabels.length} 项`;
        const neighborCount =
          state.contextMode === 'selection'
            ? (state.selectionContext?.neighborNodes.length ?? 0)
            : 0;
        const neighborSuffix = neighborCount > 0 ? `（附带 ${neighborCount} 个相邻节点）` : '';
        if (state.connectionStatus === 'connected') {
          agentSelectionBanner.className = 'agent-sync-banner synced';
          agentSelectionBanner.textContent = `已同步给 Agent：${preview}${neighborSuffix}`;
        } else {
          agentSelectionBanner.className = 'agent-sync-banner local';
          agentSelectionBanner.textContent = `本地已选（未连 Bridge）：${preview}${neighborSuffix}`;
        }
      }
    }

    if (selectionSyncNote) {
      selectionSyncNote.textContent = state.nativePluginActive
        ? '原生插件模式：在左侧画布点选图形会自动同步给 Agent。'
        : state.offlineFallback
          ? '离线画布模式：点击左侧图形或在下方点选节点，均会同步给 Agent。'
          : '当前为 Draw.io 嵌入模式：点击左侧图形不会自动同步选区，请在下方点选节点以同步给 Agent。';
    }

    const selectedNodes: GraphNode[] = state.selectionContext?.primaryNodes ?? [];
    if (selectionChips) {
      if (state.selectedIds.length === 0) {
        selectionChips.innerHTML =
          state.nativePluginActive || state.offlineFallback
            ? '<span class="muted-text">未选中元素 — 可在下方勾选节点或在画布中点击。</span>'
            : '<span class="muted-text">未选中节点 — 请在下方点击节点以同步给 Agent。</span>';
      } else {
        selectionChips.innerHTML = state.selectedIds
          .map((id) => {
            const node = activePage?.nodes.find((n) => n.id === id);
            const edge = activePage?.edges.find((e) => e.id === id);
            const label = node?.label || edge?.label || id;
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
            <strong>${escapeHtml(n.label)}</strong>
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
      const nodes = activePage?.nodes.filter((n) => !n.isReviewNote) ?? [];
      const selectedSet = new Set(state.selectedIds);
      if (nodes.length === 0) {
        nodePickerList.innerHTML = '<span class="muted-text">画布中还没有节点。</span>';
      } else {
        nodePickerList.innerHTML = nodes
          .map((n) => {
            const active = selectedSet.has(n.id) ? ' chip-active' : '';
            const draft = n.isProposal ? ' chip-draft' : '';
            const title = [n.metadata.code_ref, n.metadata.status, n.metadata.spec]
              .filter(Boolean)
              .join(' · ');
            return `<button type="button" class="chip${active}${draft}" data-pick-id="${escapeHtml(n.id)}" title="${escapeHtml(title)}">${escapeHtml(n.label || n.id)}</button>`;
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

    // Dry-Run entry node selector
    if (dryRunEntrySelect) {
      const nodes = activePage?.nodes.filter((n) => !n.isReviewNote) ?? [];
      const currentVal = dryRunEntrySelect.value || state.selectedIds[0] || '';
      dryRunEntrySelect.innerHTML = [
        '<option value="">（自动：优先选中节点 / 首个节点）</option>',
        ...nodes.map(
          (n) =>
            `<option value="${escapeHtml(n.id)}" ${n.id === currentVal ? 'selected' : ''}>${escapeHtml(n.label || n.id)}</option>`,
        ),
      ].join('');
    }

    // Draft Proposal Inbox
    if (proposalCount && proposalList) {
      proposalCount.textContent = String(state.pendingProposals.length);
      if (state.pendingProposals.length === 0) {
        proposalList.innerHTML = '<span class="muted-text">暂无待处理的草稿提案。</span>';
      } else {
        proposalList.innerHTML = state.pendingProposals
          .map((group, idx) => {
            const headline = group.purpose || group.summaryLabel;
            const totalItems = group.nodeIds.length + group.edgeIds.length;
            const labelsPreview =
              group.itemLabels.length > 0
                ? group.itemLabels.length <= 3
                  ? group.itemLabels.join('、')
                  : `${group.itemLabels.slice(0, 3).join('、')} 等 ${totalItems} 项`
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

    // Review Layer Toggles
    if (reviewLayerCount && reviewLayerList) {
      reviewLayerCount.textContent = String(state.reviewLayers.length);
      if (state.reviewLayers.length === 0) {
        reviewLayerList.innerHTML = '<span class="muted-text">暂无 Agent 评审图层。</span>';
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

    // Workflow Mode Panels & Agent Selector
    doc.querySelectorAll<HTMLButtonElement>('.mode-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === state.workflowMode);
    });
    singleAgentBar?.classList.toggle('hidden', state.workflowMode === 'parallel_review');
    byId(doc, 'panel-chat-patch')?.classList.toggle('hidden', state.workflowMode !== 'chat_patch');
    byId(doc, 'panel-parallel-review')?.classList.toggle('hidden', state.workflowMode !== 'parallel_review');
    byId(doc, 'panel-roundtable')?.classList.toggle('hidden', state.workflowMode !== 'roundtable');
    byId(doc, 'panel-dry-run')?.classList.toggle('hidden', state.workflowMode !== 'dry_run');

    if (agentSelect) {
      const providerTypeLabel = (provider: string): string =>
        provider === 'llm' ? '模型' : provider === 'acp' ? 'ACP' : provider;
      agentSelect.innerHTML = state.providers
        .map((p) => {
          const status = p.available ? '●' : '○';
          const label = p.id === 'acp' && p.label === 'ACP Agent' ? 'ACP 代理' : p.label;
          return `<option value="${escapeHtml(p.id)}" ${p.id === state.selectedAgentId ? 'selected' : ''}>${status} ${escapeHtml(label)} (${escapeHtml(providerTypeLabel(p.provider))})</option>`;
        })
        .join('');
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

    // Chat & Activity Stream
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
        chatLog.innerHTML = '<span class="muted-text">发送指令或通过 MCP 接入 Agent 即可开始协作。</span>';
      } else {
        chatLog.innerHTML = state.chatMessages
          .map(
            (m) => `
            <div class="chat-bubble role-${escapeHtml(m.role)}">
              <div class="chat-meta">${escapeHtml(m.agent ?? roleLabel(m.role))}${m.streaming ? ' · 生成中…' : ''}</div>
              <div>${escapeHtml(m.text)}</div>
            </div>`,
          )
          .join('');
        chatLog.scrollTop = chatLog.scrollHeight;
      }
    }
  }

  render(controller.getState());
  return controller.subscribe(render);
}
