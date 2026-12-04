import {
  AgentTarget,
  applyGraphPatchToXml,
  BridgeStatusEventSchema,
  CanvasApplyPatchParamsSchema,
  CanvasConflictEvent,
  CanvasConflictEventSchema,
  CanvasExportParams,
  CanvasExportParamsSchema,
  CanvasExportResult,
  CanvasHighlightParams,
  CanvasHighlightParamsSchema,
  CanvasSelectionChangedParamsSchema,
  CanvasSelectParamsSchema,
  CanvasSetLayerVisibilityParamsSchema,
  CanvasSnapshot,
  CanvasSyncParamsSchema,
  ChatActionMode,
  ChatCompleteEventSchema,
  ChatDeltaEventSchema,
  ChatErrorEventSchema,
  ChatThreadSchema,
  ChatThreadSummary,
  ChatThreadSummarySchema,
  ContextMode,
  createEmptyDesignContext,
  createEmptyMxFileXml,
  DEFAULT_QBOTDRAW_SETTINGS,
  DesignContextDocument,
  DesignContextDocumentSchema,
  DesignContextEntryKind,
  DesignContextUpdatedEventSchema,
  DetectedAction,
  DiagramTemplate,
  DiagramTemplateSchema,
  DryRunStep,
  extractSelectionContext,
  getNodePreset,
  GraphPatch,
  GraphPatchOp,
  HITL_NODE_CATALOG,
  HUMAN_ANNOTATION_OPEN_STATES,
  HumanAnnotationInfo,
  HumanAnnotationState,
  listHumanAnnotationInfos,
  NodeMetadata,
  parseMxGraphXml,
  ProposalDecisionParamsSchema,
  ProviderInfo,
  ProviderInfoSchema,
  QbotApprovalDecisionParams,
  QbotApprovalDecisionParamsSchema,
  QbotApprovalRequestEvent,
  QbotApprovalRequestEventSchema,
  QbotdrawSettings,
  QbotdrawSettingsSchema,
  ReviewProgressEvent,
  ReviewProgressEventSchema,
  RPC_METHODS,
  SelectionContext,
  serializeStyle,
  SettingsUpdatedEventSchema,
  WelcomeResult,
} from '@qbotdraw/protocol';
import { BridgeWsClient, ConnectionStatus } from '../shared/ws-client.js';
import { enabledLibraryPaths } from './library-config.js';
import {
  buildCanvasExportResult,
  findPageBackground,
  PageExportObservation,
} from '../shared/export-helpers.js';
import {
  clearReviewLayerInXml,
  createDemoArchitectureXml,
  DraftProposalGroup,
  getActivePage,
  HumanAnnotationSummary,
  injectProposalSpotlightInXml,
  listHumanAnnotations,
  listPendingProposals,
  listReviewLayers,
  ReviewLayerSummary,
  setLayerVisibilityInXml,
  stripHtmlForDisplay,
  stripTransientSpotlightFromXml,
} from '../shared/xml-helpers.js';

export type WorkflowMode = 'chat_patch' | 'parallel_review' | 'roundtable' | 'dry_run';
export type ThemeMode = 'dark' | 'light';

export interface ChatMessageEntry {
  id: string;
  requestId?: string;
  role: 'user' | 'assistant' | 'system' | 'error';
  agent?: string;
  model?: string;
  detectedAction?: DetectedAction;
  text: string;
  streaming?: boolean;
  timestamp: number;
}

const AI_RPC_TIMEOUT_MS = 210_000;

export interface WorkbenchState {
  connectionStatus: ConnectionStatus;
  connectionDetail?: string;
  bridgeHttpUrl: string;
  mcpEndpoint: string;
  docTitle: string;
  filePath: string | null;
  activePageId: string;
  revision: number;
  xml: string;
  snapshot: CanvasSnapshot | null;
  selectedIds: string[];
  selectionContext: SelectionContext | null;
  providers: ProviderInfo[];
  settings: QbotdrawSettings;
  designContext: DesignContextDocument;
  templates: DiagramTemplate[];
  selectedAgentId: string;
  selectedModel: string;
  multiReviewAgentIds: string[];
  workflowMode: WorkflowMode;
  chatSubMode: Extract<ChatActionMode, 'propose' | 'ask'>;
  contextMode: ContextMode;
  reviewLayers: ReviewLayerSummary[];
  humanAnnotations: HumanAnnotationSummary[];
  reviewRunning: boolean;
  reviewProgress: Record<string, ReviewProgressEvent>;
  pendingProposals: DraftProposalGroup[];
  inspectedProposalId: string | null;
  syncConflict: CanvasConflictEvent | null;
  pendingApprovals: QbotApprovalRequestEvent[];
  dryRunSteps: DryRunStep[];
  dryRunActiveIndex: number;
  activeHighlight: CanvasHighlightParams | null;
  undoStackDepth: number;
  threads: ChatThreadSummary[];
  activeThreadId: string | null;
  chatMessages: ChatMessageEntry[];
  sidebarCollapsed: boolean;
  theme: ThemeMode;
  offlineFallback: boolean;
  nativePluginActive: boolean;
  lastExportPreview: string | null;
  bannerNotice: string | null;
}

export interface CanvasSyncBridge {
  loadXml: (xml: string) => void;
  showTemporaryXml?: (xml: string) => void;
  highlightCells?: (params: CanvasHighlightParams) => void;
  selectCells?: (ids: string[], center?: boolean) => void;
  setLayerVisibility?: (layerId: string, visible: boolean) => void;
  requestExport?: (format?: 'png' | 'svg') => Promise<string>;
  /** Renders one page with the live Draw.io editor for the Bridge's `canvas.export`. */
  requestPageExport?: (
    format: 'png' | 'svg',
    pageId: string,
    options?: { background?: string },
  ) => Promise<PageExportObservation>;
  requestXml?: () => Promise<string | null>;
  insertHitlNode?: (kind: string, label?: string, nearNodeId?: string) => void;
  /** Called with the enabled custom library `urlOrPath`s whenever settings change. */
  refreshLibraries?: (customLibraryPaths?: string[]) => void;
  /**
   * Tells the native Draw.io plugin (when present) that a card changed state so
   * it can track in-flight `sending` cards; the XML is pushed separately.
   */
  updateAnnotationState?: (params: {
    noteId: string;
    state: HumanAnnotationState;
    agentReply?: string;
    agentName?: string;
  }) => void;
}

/** Last non-`sending` state of an annotation card, kept so a send can be undone / threaded. */
interface AnnotationThreadMemo {
  state: HumanAnnotationState;
  agentReply?: string;
  replyAgent?: string;
}

export type NodeSemanticsUpdate = NodeMetadata & {
  label?: string;
  kind?: string;
  metadata?: NodeMetadata;
};

export type EdgeSemanticsUpdate = NodeMetadata & {
  label?: string;
  edgeKind?: string;
  metadata?: NodeMetadata;
};

export interface WorkbenchControllerOptions {
  bridgeHttpUrl?: string;
  bridgeToken?: string;
  initialXml?: string;
  docTitle?: string;
  wsClient?: BridgeWsClient | null;
  canvasBridge?: CanvasSyncBridge | null;
  fetchFn?: typeof fetch | null;
  maxUndoHistory?: number;
}

const DEFAULT_FALLBACK_PROVIDERS: ProviderInfo[] = [
  { id: 'cli:claude', provider: 'cli', vendor: 'claude', label: 'Claude Code (本机)', models: [], available: false, reason: '尚未从 Bridge 检测' },
  { id: 'cli:agy', provider: 'cli', vendor: 'agy', label: 'Antigravity (本机)', models: [], available: false, reason: '尚未从 Bridge 检测' },
  { id: 'cli:bailian', provider: 'cli', vendor: 'bailian', label: '阿里云百炼 (本机)', models: [], available: false, reason: '尚未从 Bridge 检测' },
  { id: 'cli:codex', provider: 'cli', vendor: 'codex', label: 'Codex (本机)', models: [], available: false, reason: '尚未从 Bridge 检测' },
  { id: 'cli:kimi', provider: 'cli', vendor: 'kimi', label: 'Kimi Code (本机)', models: [], available: false, reason: '尚未从 Bridge 检测' },
  { id: 'cli:pi', provider: 'cli', vendor: 'pi', label: 'Pi (本机)', models: [], available: false, reason: '尚未从 Bridge 检测' },
  { id: 'qbot', provider: 'qbot', label: 'qbot', models: [], available: false },
  { id: 'acp', provider: 'acp', label: 'ACP 代理', models: [], available: false },
];

type StateListener = (state: Readonly<WorkbenchState>) => void;

export interface ChatSendOptions {
  /** Single human annotation card this turn answers. */
  annotationId?: string;
  /** Every human annotation card this turn answers (batch send). */
  annotationIds?: string[];
  selectedIds?: string[];
  skipEmbedFlush?: boolean;
}

function hasCanvasContent(snapshot: CanvasSnapshot | null): boolean {
  if (!snapshot) return false;
  if (snapshot.pages.length > 1) return true;
  return snapshot.pages.some(
    (p) => p.nodes.length > 0 || p.edges.length > 0 || p.layers.length > 1,
  );
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Pure, framework-free reactive state controller for the Local Embed Workbench.
 * Owns canvas snapshots, selection-as-context, multi-agent review layers,
 * draft proposal accept/reject, Roundtable page comparison, Dry-Run playback,
 * undo history, and qbot approval banners.
 */
export class WorkbenchStateController {
  private state: WorkbenchState;
  private readonly listeners = new Set<StateListener>();
  private readonly wsClient: BridgeWsClient | null;
  private readonly canvasBridge: CanvasSyncBridge | null;
  private readonly fetchFn: typeof fetch | null;
  private readonly bridgeToken?: string;
  private readonly maxUndoHistory: number;
  private readonly undoStack: string[] = [];
  private readonly cleanups: Array<() => void> = [];
  private hasHydratedFromBridge = false;
  private preInspectSelection: { pageId: string; selectedIds: string[] } | null = null;
  /**
   * Annotation id → last state/reply seen while NOT `sending`. Moving a card to
   * `sending` clears its reply in the XML, so this is where the previous agent
   * answer (for the prompt) and the pre-send state (for a rollback) live.
   */
  private readonly annotationThreads = new Map<string, AnnotationThreadMemo>();

  constructor(options: WorkbenchControllerOptions = {}) {
    const bridgeHttpUrl = (options.bridgeHttpUrl ?? 'http://127.0.0.1:17734').replace(/\/+$/, '');
    const initialXml = options.initialXml ?? createEmptyMxFileXml('Page-1', 'page-1');
    const docTitle = options.docTitle ?? '未命名.drawio';

    this.wsClient = options.wsClient ?? null;
    this.canvasBridge = options.canvasBridge ?? null;
    this.fetchFn = options.fetchFn !== undefined
      ? options.fetchFn
      : (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    this.bridgeToken = options.bridgeToken;
    this.maxUndoHistory = options.maxUndoHistory ?? 30;

    let initialSnapshot: CanvasSnapshot | null = null;
    try {
      initialSnapshot = parseMxGraphXml(initialXml, { docTitle, revision: 0 });
    } catch {
      initialSnapshot = null;
    }

    const activePageId = initialSnapshot?.activePageId ?? 'page-1';

    this.state = {
      connectionStatus: 'disconnected',
      bridgeHttpUrl,
      mcpEndpoint: `${bridgeHttpUrl}/mcp`,
      docTitle,
      filePath: null,
      activePageId,
      revision: 0,
      xml: initialXml,
      snapshot: initialSnapshot,
      selectedIds: [],
      selectionContext: initialSnapshot ? extractSelectionContext(initialSnapshot, []) : null,
      providers: DEFAULT_FALLBACK_PROVIDERS,
      settings: QbotdrawSettingsSchema.parse(DEFAULT_QBOTDRAW_SETTINGS),
      designContext: createEmptyDesignContext(),
      templates: [],
      selectedAgentId: 'cli:claude',
      selectedModel: '',
      multiReviewAgentIds: ['cli:claude', 'cli:agy', 'cli:kimi'],
      workflowMode: 'chat_patch',
      chatSubMode: 'propose',
      contextMode: 'selection',
      reviewLayers: listReviewLayers(initialSnapshot, activePageId),
      humanAnnotations: this.listAnnotationsAndRemember(initialSnapshot, activePageId),
      reviewRunning: false,
      reviewProgress: {},
      pendingProposals: listPendingProposals(initialSnapshot, activePageId),
      inspectedProposalId: null,
      syncConflict: null,
      pendingApprovals: [],
      dryRunSteps: [],
      dryRunActiveIndex: -1,
      activeHighlight: null,
      undoStackDepth: 0,
      threads: [],
      activeThreadId: null,
      chatMessages: [],
      sidebarCollapsed: false,
      theme: 'dark',
      offlineFallback: false,
      nativePluginActive: false,
      lastExportPreview: null,
      bannerNotice: null,
    };

    if (this.wsClient) {
      this.bindWsClient(this.wsClient);
    }
  }

  destroy(): void {
    for (const fn of this.cleanups) fn();
    this.cleanups.length = 0;
    this.listeners.clear();
  }

  getState(): Readonly<WorkbenchState> {
    return this.state;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private apiHeaders(contentType = false): Record<string, string> {
    return {
      Accept: 'application/json',
      ...(contentType ? { 'Content-Type': 'application/json' } : {}),
      ...(this.bridgeToken ? { Authorization: `Bearer ${this.bridgeToken}` } : {}),
    };
  }

  private async readApiError(res: Response, fallback: string): Promise<Error> {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    return new Error(body.error ?? body.message ?? fallback);
  }

  // -------------------------------------------------------------------------
  // UI Preferences & Mode Controls
  // -------------------------------------------------------------------------

  setWorkflowMode(mode: WorkflowMode): void {
    this.patchState({ workflowMode: mode });
  }

  setChatSubMode(subMode: Extract<ChatActionMode, 'propose' | 'ask'>): void {
    this.patchState({ chatSubMode: subMode });
  }

  setContextMode(mode: ContextMode): void {
    this.patchState({ contextMode: mode });
  }

  setTheme(theme: ThemeMode): void {
    this.patchState({ theme });
  }

  toggleTheme(): void {
    this.patchState({ theme: this.state.theme === 'dark' ? 'light' : 'dark' });
  }

  toggleSidebar(force?: boolean): void {
    this.patchState({ sidebarCollapsed: force ?? !this.state.sidebarCollapsed });
  }

  setOfflineFallback(offline: boolean, notice?: string): void {
    this.patchState({
      offlineFallback: offline,
      bannerNotice: notice ?? this.state.bannerNotice,
    });
  }

  setNativePluginActive(active: boolean): void {
    this.patchState({ nativePluginActive: active });
  }

  setBannerNotice(notice: string | null): void {
    this.patchState({ bannerNotice: notice });
  }

  setActivePage(pageId: string): void {
    if (!this.state.snapshot) return;
    if (!this.state.snapshot.pages.some((p) => p.id === pageId)) return;
    const nextSnapshot: CanvasSnapshot = {
      ...this.state.snapshot,
      activePageId: pageId,
    };
    this.patchState({
      activePageId: pageId,
      snapshot: nextSnapshot,
      selectedIds: [],
      selectionContext: extractSelectionContext(nextSnapshot, [], { pageId }),
      reviewLayers: listReviewLayers(nextSnapshot, pageId),
      humanAnnotations: this.listAnnotationsAndRemember(nextSnapshot, pageId),
      pendingProposals: listPendingProposals(nextSnapshot, pageId),
    });
  }

  async fetchFileInfo(): Promise<{
    filePath: string | null;
    docTitle: string;
    suggestedSaveAsPath: string;
  }> {
    const fallbackTitle = this.state.docTitle || 'architecture.drawio';
    const fallbackSuggestion = fallbackTitle.endsWith('.drawio')
      ? fallbackTitle.replace(/\.drawio$/i, '-v2.drawio')
      : `${fallbackTitle}.drawio`;
    if (!this.fetchFn) {
      return {
        filePath: this.state.filePath,
        docTitle: this.state.docTitle,
        suggestedSaveAsPath: fallbackSuggestion,
      };
    }
    const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/file`, {
      headers: this.apiHeaders(),
    });
    if (!res.ok) {
      return {
        filePath: this.state.filePath,
        docTitle: this.state.docTitle,
        suggestedSaveAsPath: fallbackSuggestion,
      };
    }
    const data = (await res.json()) as {
      filePath?: string | null;
      docTitle?: string;
      suggestedSaveAsPath?: string;
    };
    const filePath = data.filePath ?? null;
    const docTitle = data.docTitle ?? this.state.docTitle;
    this.patchState({ filePath, docTitle });
    return {
      filePath,
      docTitle,
      suggestedSaveAsPath: data.suggestedSaveAsPath ?? fallbackSuggestion,
    };
  }

  async saveAsFile(params: {
    targetPath: string;
    switchTarget?: boolean;
    overwrite?: boolean;
  }): Promise<{
    ok: boolean;
    filePath: string;
    docTitle?: string;
    switched?: boolean;
    exists?: boolean;
    error?: string;
  }> {
    if (!this.fetchFn) {
      return { ok: false, filePath: '', error: '当前运行环境不支持保存到本机 Bridge' };
    }
    if (this.canvasBridge?.requestXml) {
      await this.syncLatestCanvasFromEmbed();
    }
    const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/file/save-as`, {
      method: 'POST',
      headers: this.apiHeaders(true),
      body: JSON.stringify({
        path: params.targetPath,
        switchTarget: params.switchTarget ?? true,
        overwrite: params.overwrite ?? false,
        xml: this.state.xml,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      filePath?: string;
      docTitle?: string;
      switched?: boolean;
      exists?: boolean;
      error?: string;
    };
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        filePath: data.filePath ?? params.targetPath,
        exists: data.exists,
        error: data.error ?? '另存为失败',
      };
    }
    if (data.switched !== false && data.filePath) {
      this.patchState({
        filePath: data.filePath,
        docTitle: data.docTitle ?? this.state.docTitle,
        bannerNotice: `已另存为并切换到 ${data.docTitle ?? data.filePath}`,
      });
    } else if (data.filePath) {
      this.setBannerNotice(`已另存副本到 ${data.filePath}`);
    }
    return {
      ok: true,
      filePath: data.filePath ?? params.targetPath,
      docTitle: data.docTitle,
      switched: data.switched,
    };
  }

  private listAnnotationsAndRemember(
    snapshot: CanvasSnapshot | null,
    pageId?: string,
  ): HumanAnnotationSummary[] {
    const items = listHumanAnnotations(snapshot, pageId);
    for (const item of items) {
      if (item.humanState === 'sending') continue;
      this.annotationThreads.set(item.id, {
        state: item.humanState,
        ...(item.agentReply ? { agentReply: item.agentReply } : {}),
        ...(item.replyAgent ? { replyAgent: item.replyAgent } : {}),
      });
    }
    return items;
  }

  /**
   * Applies one local `set_human_annotation_state` patch (synced to the Bridge
   * and pushed to the canvas) and mirrors each change to the native plugin.
   */
  private setHumanAnnotationStates(
    changes: Array<{
      id: string;
      state: HumanAnnotationState;
      agentReply?: string;
      agent?: string;
    }>,
  ): void {
    if (changes.length === 0) return;
    if (this.state.nativePluginActive) {
      for (const c of changes) {
        this.canvasBridge?.updateAnnotationState?.({
          noteId: c.id,
          state: c.state,
          ...(c.agentReply !== undefined ? { agentReply: c.agentReply } : {}),
          ...(c.agent ? { agentName: c.agent } : {}),
        });
      }
    }
    const result = applyGraphPatchToXml(
      this.state.xml,
      {
        schemaVersion: '1.0',
        patchId: makeId('human-state'),
        author: 'user',
        mode: 'direct',
        ops: changes.map((c) => ({
          op: 'set_human_annotation_state' as const,
          pageId: this.state.activePageId,
          id: c.id,
          state: c.state,
          ...(c.agentReply !== undefined ? { agentReply: c.agentReply } : {}),
          ...(c.agent ? { agent: c.agent } : {}),
        })),
      },
      { activePageId: this.state.activePageId },
    );
    this.updateCanvasXml(result.xml, {
      pushUndo: false,
      syncToBridge: true,
      pushToCanvas: true,
    });
  }

  /** Puts cards back to the state they had before a send that never reached the Bridge. */
  private restoreHumanAnnotationStates(ids: string[]): void {
    this.setHumanAnnotationStates(
      ids.map((id) => {
        const memo = this.annotationThreads.get(id);
        const state = memo && memo.state !== 'sending' ? memo.state : 'draft';
        return {
          id,
          state,
          ...(memo?.agentReply ? { agentReply: memo.agentReply } : {}),
          ...(memo?.replyAgent ? { agent: memo.replyAgent } : {}),
        };
      }),
    );
  }

  addHumanAnnotation(params: { targetId?: string; text: string; tag?: string }): string {
    const patchId = makeId('human');
    const noteId = makeId('human-note');
    const result = applyGraphPatchToXml(
      this.state.xml,
      {
        schemaVersion: '1.0',
        patchId,
        author: 'user',
        mode: 'direct',
        ops: [
          {
            op: 'add_human_annotation',
            pageId: this.state.activePageId,
            id: noteId,
            ...(params.targetId ? { targetId: params.targetId } : {}),
            text: params.text,
            tag: params.tag ?? 'human_opinion',
            author: 'user',
          },
        ],
      },
      { activePageId: this.state.activePageId },
    );

    const createdNoteId = result.createdIds[0] ?? noteId;
    this.updateCanvasXml(result.xml, {
      pushUndo: true,
      syncToBridge: true,
      pushToCanvas: true,
      selectedIds: [createdNoteId],
    });
    this.setBannerNotice(
      params.targetId
        ? '已添加用户意见标注并绑定到目标节点（可直接拖动箭头改绑其他节点）'
        : '已在画布添加用户意见标注，可直接拖动箭头指向或绑定节点',
    );
    return createdNoteId;
  }

  deleteHumanAnnotation(noteId: string): void {
    const result = applyGraphPatchToXml(
      this.state.xml,
      {
        schemaVersion: '1.0',
        patchId: makeId('human-del'),
        author: 'user',
        mode: 'direct',
        ops: [
          {
            op: 'delete_node',
            pageId: this.state.activePageId,
            id: noteId,
            cascadeEdges: true,
          },
        ],
      },
      { activePageId: this.state.activePageId },
    );
    this.updateCanvasXml(result.xml, {
      pushUndo: true,
      syncToBridge: true,
      pushToCanvas: true,
    });
    this.setBannerNotice('已移除该条标注意见');
  }

  loadDemoDiagram(): void {
    const demoXml = createDemoArchitectureXml();
    this.updateCanvasXml(demoXml, {
      pushUndo: true,
      syncToBridge: true,
      pushToCanvas: true,
      docTitle: 'qbotdraw-demo.drawio',
    });
    this.setBannerNotice('已加载示例架构图');
  }

  // -------------------------------------------------------------------------
  // Settings, Templates & Semantic Editing
  // -------------------------------------------------------------------------

  async fetchSettings(): Promise<QbotdrawSettings> {
    if (!this.fetchFn) return this.state.settings;
    const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/settings`, {
      headers: this.apiHeaders(),
    });
    if (!res.ok) throw await this.readApiError(res, '读取定制设置失败');
    const body = (await res.json()) as { settings?: unknown } | unknown;
    const raw =
      typeof body === 'object' && body !== null && 'settings' in body
        ? (body as { settings: unknown }).settings
        : body;
    const settings = QbotdrawSettingsSchema.parse(raw);
    this.patchState({ settings });
    return settings;
  }

  async saveSettings(next: QbotdrawSettings): Promise<QbotdrawSettings> {
    const settings = QbotdrawSettingsSchema.parse(next);
    let saved = settings;
    if (this.fetchFn) {
      const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/settings`, {
        method: 'PUT',
        headers: this.apiHeaders(true),
        body: JSON.stringify({ settings }),
      });
      if (!res.ok) throw await this.readApiError(res, '保存定制设置失败');
      const body = (await res.json().catch(() => ({}))) as { settings?: unknown };
      if (body.settings !== undefined) saved = QbotdrawSettingsSchema.parse(body.settings);
    }
    this.patchState({ settings: saved, bannerNotice: '定制设置已保存' });
    // Always refresh: the host updates the Draw.io `configure` library list in
    // both embed and native modes, and only messages the plugin when native.
    this.refreshCanvasLibraries(saved);
    return saved;
  }

  private refreshCanvasLibraries(settings: QbotdrawSettings): void {
    this.canvasBridge?.refreshLibraries?.(enabledLibraryPaths(settings.customLibraries));
  }

  async fetchDesignContext(): Promise<DesignContextDocument> {
    if (!this.fetchFn) return this.state.designContext;
    const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/context`, {
      headers: this.apiHeaders(),
    });
    if (!res.ok) throw await this.readApiError(res, '读取共享设计上下文失败');
    const body = (await res.json()) as { context?: unknown } | unknown;
    const raw =
      typeof body === 'object' && body !== null && 'context' in body
        ? (body as { context: unknown }).context
        : body;
    const designContext = DesignContextDocumentSchema.parse(raw);
    this.patchState({ designContext });
    return designContext;
  }

  async saveDesignContext(payload: {
    documentBrief?: string;
    pageNotes?: Record<string, string>;
    pageId?: string;
    pageNote?: string;
    entry?: {
      kind?: DesignContextEntryKind;
      scope?: 'document' | 'page';
      title?: string;
      content: string;
    };
    source?: string;
  }): Promise<DesignContextDocument> {
    let saved = this.state.designContext;
    if (this.fetchFn) {
      const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/context`, {
        method: 'PUT',
        headers: this.apiHeaders(true),
        body: JSON.stringify({
          ...payload,
          ...(payload.source ? {} : { updatedBy: 'user' }),
        }),
      });
      if (!res.ok) throw await this.readApiError(res, '保存共享设计上下文失败');
      const body = (await res.json()) as { context?: unknown };
      if (body.context !== undefined) {
        saved = DesignContextDocumentSchema.parse(body.context);
      }
    } else {
      const now = Date.now();
      const nextPageNotes = { ...(saved.pageNotes ?? {}) };
      if (payload.pageNotes) {
        for (const [k, v] of Object.entries(payload.pageNotes)) {
          if (v.trim()) nextPageNotes[k] = v;
          else delete nextPageNotes[k];
        }
      }
      if (payload.pageNote !== undefined && payload.pageId) {
        if (payload.pageNote.trim()) nextPageNotes[payload.pageId] = payload.pageNote;
        else delete nextPageNotes[payload.pageId];
      }
      const nextEntries = [...saved.entries];
      if (payload.entry) {
        const scope = payload.entry.scope ?? (payload.pageId ? 'page' : 'document');
        nextEntries.push({
          id: makeId('ctx'),
          scope,
          ...(scope === 'page' && payload.pageId ? { pageId: payload.pageId } : {}),
          kind: payload.entry.kind ?? 'note',
          ...(payload.entry.title?.trim() ? { title: payload.entry.title.trim() } : {}),
          content: payload.entry.content.trim(),
          source: payload.source?.trim() || 'user',
          createdAt: now,
          updatedAt: now,
        });
      }
      saved = DesignContextDocumentSchema.parse({
        ...saved,
        documentBrief: payload.documentBrief ?? saved.documentBrief,
        pageNotes: nextPageNotes,
        entries: nextEntries.slice(-100),
        updatedAt: now,
        updatedBy: payload.source?.trim() || 'user',
      });
    }
    this.patchState({ designContext: saved, bannerNotice: '共享设计上下文已保存' });
    return saved;
  }

  async deleteDesignContextEntry(entryId: string): Promise<DesignContextDocument> {
    if (this.fetchFn) {
      const res = await this.fetchFn(
        `${this.state.bridgeHttpUrl}/api/context/entries/${encodeURIComponent(entryId)}`,
        {
          method: 'DELETE',
          headers: this.apiHeaders(),
        },
      );
      if (!res.ok) throw await this.readApiError(res, '删除上下文条目失败');
      const body = (await res.json()) as { context?: unknown };
      if (body.context !== undefined) {
        const designContext = DesignContextDocumentSchema.parse(body.context);
        this.patchState({ designContext });
        return designContext;
      }
    }
    const next = DesignContextDocumentSchema.parse({
      ...this.state.designContext,
      entries: this.state.designContext.entries.filter((e) => e.id !== entryId),
      updatedAt: Date.now(),
    });
    this.patchState({ designContext: next });
    return next;
  }

  async clearDesignContext(): Promise<DesignContextDocument> {
    if (this.fetchFn) {
      const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/context`, {
        method: 'DELETE',
        headers: this.apiHeaders(),
      });
      if (!res.ok) throw await this.readApiError(res, '清空共享设计上下文失败');
      const body = (await res.json()) as { context?: unknown };
      if (body.context !== undefined) {
        const designContext = DesignContextDocumentSchema.parse(body.context);
        this.patchState({ designContext, bannerNotice: '已清空共享设计上下文' });
        return designContext;
      }
    }
    const cleared = {
      ...createEmptyDesignContext(),
      updatedAt: Date.now(),
      updatedBy: 'user',
    };
    this.patchState({ designContext: cleared, bannerNotice: '已清空共享设计上下文' });
    return cleared;
  }

  async fetchTemplates(): Promise<DiagramTemplate[]> {
    if (!this.fetchFn) return this.state.templates;
    const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/templates`, {
      headers: this.apiHeaders(),
    });
    if (!res.ok) throw await this.readApiError(res, '读取模板库失败');
    const body = (await res.json()) as { templates?: unknown } | unknown;
    const raw = Array.isArray(body)
      ? body
      : typeof body === 'object' && body !== null && 'templates' in body
        ? (body as { templates: unknown }).templates
        : [];
    if (!Array.isArray(raw)) throw new Error('模板库响应格式无效');
    const templates = raw.map((item) => DiagramTemplateSchema.parse(item));
    this.patchState({ templates });
    return templates;
  }

  private instantiateTemplateOps(template: DiagramTemplate, pageId: string): GraphPatchOp[] {
    const page = getActivePage(this.state.snapshot, pageId);
    const existingIds = new Set([
      ...(page?.nodes.map((node) => node.id) ?? []),
      ...(page?.edges.map((edge) => edge.id) ?? []),
    ]);
    const idMap = new Map<string, string>();
    for (const op of template.ops) {
      if (op.op === 'add_node' && op.id && existingIds.has(op.id)) {
        const nextId = makeId('node');
        idMap.set(op.id, nextId);
        existingIds.add(nextId);
      }
    }
    return template.ops.flatMap((op): GraphPatchOp[] => {
      if (op.op === 'add_page') return [];
      if (op.op === 'add_node') {
        const id = op.id ? (idMap.get(op.id) ?? op.id) : undefined;
        if (op.nearNodeId) idMap.set(op.nearNodeId, idMap.get(op.nearNodeId) ?? op.nearNodeId);
        return [{
          ...op,
          pageId,
          ...(id ? { id } : {}),
          ...(op.nearNodeId ? { nearNodeId: idMap.get(op.nearNodeId) ?? op.nearNodeId } : {}),
        } as GraphPatchOp];
      }
      if (op.op === 'add_edge') {
        const id = op.id && existingIds.has(op.id) ? makeId('edge') : op.id;
        if (id) existingIds.add(id);
        return [{
          ...op,
          pageId,
          ...(id ? { id } : {}),
          source: idMap.get(op.source) ?? op.source,
          target: idMap.get(op.target) ?? op.target,
        } as GraphPatchOp];
      }
      return [{ ...op, pageId } as GraphPatchOp];
    });
  }

  async applyTemplate(
    template: DiagramTemplate,
    mode: 'current-page' | 'new-page',
  ): Promise<string> {
    const validated = DiagramTemplateSchema.parse(template);
    const targetPageId = mode === 'new-page' ? makeId('page') : this.state.activePageId;
    const ops: GraphPatchOp[] = mode === 'new-page'
      ? [
          { op: 'add_page', id: targetPageId, name: validated.name },
          ...this.instantiateTemplateOps(validated, targetPageId),
        ]
      : this.instantiateTemplateOps(validated, targetPageId);
    const result = applyGraphPatchToXml(
      this.state.xml,
      {
        schemaVersion: '1.0',
        patchId: makeId('template'),
        author: 'user',
        mode: 'direct',
        themeId: validated.themeId ?? this.state.settings.diagramTheme,
        ops,
      },
      { activePageId: this.state.activePageId },
    );
    this.updateCanvasXml(result.xml, {
      pushUndo: true,
      syncToBridge: true,
      pushToCanvas: true,
      ...(mode === 'new-page' ? { activePageId: targetPageId } : {}),
    });
    if (mode === 'new-page') this.setActivePage(targetPageId);
    this.setBannerNotice(
      mode === 'new-page' ? `已新建页面并导入「${validated.name}」` : `已将「${validated.name}」套用到当前页`,
    );
    return targetPageId;
  }

  async saveCurrentPageAsTemplate(meta: {
    name: string;
    category: string;
    description?: string;
  }): Promise<DiagramTemplate> {
    const page = getActivePage(this.state.snapshot, this.state.activePageId);
    if (!page || (page.nodes.length === 0 && page.edges.length === 0)) {
      throw new Error('当前页没有可保存为模板的图元');
    }
    const ops: GraphPatchOp[] = [
      ...page.nodes.map((node): GraphPatchOp => ({
        op: 'add_node',
        id: node.id,
        label: node.label,
        kind: node.kind,
        layerId: '1',
        parentId: '1',
        ...(node.geometry ? { position: { x: node.geometry.x, y: node.geometry.y }, size: { width: node.geometry.width, height: node.geometry.height } } : {}),
        ...(node.style ? { style: node.style } : {}),
        metadata: { ...node.metadata, status: 'confirmed' },
      })),
      ...page.edges.map((edge): GraphPatchOp => ({
        op: 'add_edge',
        id: edge.id,
        source: edge.source,
        target: edge.target,
        ...(edge.label !== undefined ? { label: edge.label } : {}),
        ...(edge.edgeKind ? { edgeKind: edge.edgeKind } : {}),
        layerId: '1',
        parentId: '1',
        ...(edge.waypoints ? { waypoints: edge.waypoints } : {}),
        ...(edge.style ? { style: edge.style } : {}),
        metadata: { ...edge.metadata, status: 'confirmed' },
      })),
    ];
    let template = DiagramTemplateSchema.parse({
      id: makeId('template'),
      name: meta.name.trim(),
      category: meta.category.trim() || '自定义',
      description: meta.description?.trim() ?? '',
      builtIn: false,
      themeId: this.state.settings.diagramTheme,
      ops,
    });
    if (this.fetchFn) {
      const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/templates`, {
        method: 'POST',
        headers: this.apiHeaders(true),
        body: JSON.stringify({
          id: template.id,
          name: template.name,
          category: template.category,
          description: template.description,
          builtIn: false,
          themeId: template.themeId,
          ops: template.ops,
        }),
      });
      if (!res.ok) throw await this.readApiError(res, '保存模板失败');
      const body = (await res.json().catch(() => ({}))) as { template?: unknown };
      if (body.template !== undefined) template = DiagramTemplateSchema.parse(body.template);
    }
    this.patchState({
      templates: [...this.state.templates.filter((item) => item.id !== template.id), template],
      bannerNotice: `当前页已存为模板「${template.name}」`,
    });
    return template;
  }

  async deleteTemplate(id: string): Promise<void> {
    const existing = this.state.templates.find((template) => template.id === id);
    if (existing?.builtIn) throw new Error('内置模板不可删除');
    if (this.fetchFn) {
      const res = await this.fetchFn(
        `${this.state.bridgeHttpUrl}/api/templates/${encodeURIComponent(id)}`,
        { method: 'DELETE', headers: this.apiHeaders() },
      );
      if (!res.ok) throw await this.readApiError(res, '删除模板失败');
    }
    this.patchState({
      templates: this.state.templates.filter((template) => template.id !== id),
      bannerNotice: '模板已删除',
    });
  }

  insertHitlNode(kind: string, label?: string, nearNodeId?: string): string | null {
    const entry = HITL_NODE_CATALOG.find((candidate) => candidate.kind === kind);
    const custom = this.state.settings.customNodePresets.find((preset) => preset.kind === kind);
    if (!entry && !custom) throw new Error(`未知图元类型：${kind}`);
    const resolvedNearNodeId = nearNodeId ?? this.state.selectedIds.find((id) =>
      getActivePage(this.state.snapshot, this.state.activePageId)?.nodes.some((node) => node.id === id),
    );
    if (entry && this.state.nativePluginActive && this.canvasBridge?.insertHitlNode) {
      this.canvasBridge.insertHitlNode(kind, label, resolvedNearNodeId);
      return null;
    }

    const id = makeId('hitl');
    const preset = custom
      ? {
          style: serializeStyle({
            shape: custom.shape,
            rounded: '1',
            whiteSpace: 'wrap',
            html: '1',
            fillColor: custom.fillColor,
            strokeColor: custom.strokeColor,
            fontColor: custom.fontColor,
            strokeWidth: '1.5',
            qbotdrawKind: custom.kind,
          }),
          width: custom.width,
          height: custom.height,
        }
      : getNodePreset(kind, this.state.settings.diagramTheme);
    const actorRole = custom?.defaultActorRole ??
      (entry?.defaultActorRole === 'human' || entry?.defaultActorRole === 'ai'
        ? entry.defaultActorRole
        : entry?.defaultActorRole === 'team'
          ? 'hybrid'
          : 'system');
    const hitlPolicy = custom?.defaultHitlPolicy ??
      (entry?.defaultHitlPolicy === 'required'
        ? 'approve_required'
        : entry?.defaultHitlPolicy === 'optional'
          ? 'confirm'
          : 'auto');
    const result = applyGraphPatchToXml(
      this.state.xml,
      {
        schemaVersion: '1.0',
        patchId: makeId('hitl-insert'),
        author: 'user',
        mode: 'direct',
        themeId: this.state.settings.diagramTheme,
        ops: [{
          op: 'add_node',
          id,
          label: label?.trim() || custom?.label || entry?.nameZh || kind,
          kind,
          ...(resolvedNearNodeId ? { nearNodeId: resolvedNearNodeId } : {}),
          style: preset.style,
          size: { width: preset.width, height: preset.height },
          metadata: { status: 'confirmed', actor_role: actorRole, hitl_policy: hitlPolicy },
        }],
      },
      { activePageId: this.state.activePageId },
    );
    const createdId = result.createdIds[0] ?? id;
    this.updateCanvasXml(result.xml, {
      pushUndo: true,
      syncToBridge: true,
      pushToCanvas: true,
      selectedIds: [createdId],
    });
    this.setBannerNotice(`已插入${custom?.label ?? entry?.nameZh ?? '自定义'}图元`);
    return createdId;
  }

  updateNodeSemantics(nodeId: string, changes: NodeSemanticsUpdate): void {
    const { label, kind, metadata: baseMetadata, ...fields } = changes;
    const metadata: NodeMetadata = { ...baseMetadata };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) (metadata as Record<string, unknown>)[key] = value;
    }
    const custom = kind
      ? this.state.settings.customNodePresets.find((preset) => preset.kind === kind)
      : undefined;
    const style = custom
      ? serializeStyle({
          shape: custom.shape,
          rounded: '1',
          whiteSpace: 'wrap',
          html: '1',
          fillColor: custom.fillColor,
          strokeColor: custom.strokeColor,
          fontColor: custom.fontColor,
          qbotdrawKind: custom.kind,
        })
      : kind
        ? getNodePreset(kind, this.state.settings.diagramTheme).style
        : undefined;
    const result = applyGraphPatchToXml(
      this.state.xml,
      {
        schemaVersion: '1.0',
        patchId: makeId('semantic-node'),
        author: 'user',
        mode: 'direct',
        ops: [{
          op: 'update_node',
          pageId: this.state.activePageId,
          id: nodeId,
          ...(label !== undefined ? { label } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(style ? { style } : {}),
          metadata,
        }],
      },
      { activePageId: this.state.activePageId },
    );
    this.updateCanvasXml(result.xml, {
      pushUndo: true,
      syncToBridge: true,
      pushToCanvas: true,
      selectedIds: [nodeId],
    });
    this.setBannerNotice('节点语义属性已保存');
  }

  updateEdgeSemantics(edgeId: string, changes: EdgeSemanticsUpdate): void {
    const { label, edgeKind, metadata: baseMetadata, ...fields } = changes;
    const metadata: NodeMetadata = { ...baseMetadata };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) (metadata as Record<string, unknown>)[key] = value;
    }
    const result = applyGraphPatchToXml(
      this.state.xml,
      {
        schemaVersion: '1.0',
        patchId: makeId('semantic-edge'),
        author: 'user',
        mode: 'direct',
        themeId: this.state.settings.diagramTheme,
        ops: [{
          op: 'update_edge',
          pageId: this.state.activePageId,
          id: edgeId,
          ...(label !== undefined ? { label } : {}),
          ...(edgeKind !== undefined ? { edgeKind } : {}),
          metadata,
        }],
      },
      { activePageId: this.state.activePageId },
    );
    this.updateCanvasXml(result.xml, {
      pushUndo: true,
      syncToBridge: true,
      pushToCanvas: true,
      selectedIds: [edgeId],
    });
    this.setBannerNotice('连线语义属性已保存');
  }

  // -------------------------------------------------------------------------
  // Agent Discovery & Selection
  // -------------------------------------------------------------------------

  async refreshAgents(): Promise<ProviderInfo[]> {
    if (!this.fetchFn) return this.state.providers;
    try {
      const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/agents`, {
        headers: this.apiHeaders(),
      });
      if (!res.ok) return this.state.providers;
      const body: unknown = await res.json();
      const rawList = Array.isArray(body)
        ? body
        : typeof body === 'object' && body !== null && 'agents' in body && Array.isArray((body as { agents: unknown }).agents)
          ? (body as { agents: unknown[] }).agents
          : typeof body === 'object' && body !== null && 'providers' in body && Array.isArray((body as { providers: unknown }).providers)
            ? (body as { providers: unknown[] }).providers
            : [];

      const parsed: ProviderInfo[] = [];
      for (const item of rawList) {
        const check = ProviderInfoSchema.safeParse(item);
        if (check.success) parsed.push(check.data);
      }

      if (parsed.length > 0) {
        this.applyProviders(parsed);
        return parsed;
      }
    } catch {
      // Offline or bridge not started yet; keep current fallback list.
    }
    return this.state.providers;
  }

  setSelectedAgent(agentId: string): void {
    this.patchState({
      selectedAgentId: agentId,
      ...(agentId !== this.state.selectedAgentId ? { selectedModel: '' } : {}),
    });
  }

  setSelectedModel(model: string): void {
    this.patchState({ selectedModel: model });
  }

  toggleMultiReviewAgent(agentId: string): void {
    const provider = this.state.providers.find((p) => p.id === agentId);
    if (provider && !provider.available) return;
    const current = new Set(this.state.multiReviewAgentIds);
    if (current.has(agentId)) {
      if (current.size > 1) current.delete(agentId);
    } else {
      current.add(agentId);
    }
    this.patchState({ multiReviewAgentIds: Array.from(current) });
  }

  buildAgentTarget(agentId = this.state.selectedAgentId): AgentTarget {
    const info = this.state.providers.find((p) => p.id === agentId);
    if (!info) {
      return {
        provider: 'llm',
        vendor: agentId,
        label: agentId,
      };
    }
    const qbotBotId =
      info.provider === 'qbot'
        ? (info.models[0] ?? (info.id !== 'qbot' ? info.id : undefined))
        : undefined;
    const cliId =
      info.provider === 'cli'
        ? (info.vendor ?? info.id.replace(/^cli:/, ''))
        : undefined;
    const explicitModel =
      agentId === this.state.selectedAgentId ? (this.state.selectedModel.trim() || undefined) : undefined;
    const resolvedModel =
      explicitModel ??
      (info.provider !== 'qbot' && info.provider !== 'cli' ? info.models[0] : undefined);
    return {
      provider: info.provider,
      ...(cliId ? { cliId } : {}),
      ...(info.vendor ? { vendor: info.vendor } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(qbotBotId ? { botId: qbotBotId } : {}),
      ...(info.provider === 'acp' ? { agentId: info.id } : {}),
      label: info.label,
    };
  }

  // -------------------------------------------------------------------------
  // Canvas XML & Selection-as-Context
  // -------------------------------------------------------------------------

  async syncLatestCanvasFromEmbed(): Promise<string> {
    try {
      const rawXml = await this.canvasBridge?.requestXml?.();
      if (rawXml && rawXml.trim().length > 0) {
        const cleanFresh = stripTransientSpotlightFromXml(rawXml);
        if (cleanFresh && cleanFresh !== this.state.xml) {
          this.updateCanvasXml(cleanFresh, {
            pushUndo: false,
            syncToBridge: true,
            pushToCanvas: false,
          });
        }
      }
    } catch {
      // Fall back silently to latest known XML snapshot
    }
    return this.state.xml;
  }

  /**
   * Updates local XML snapshot (from Draw.io `autosave`/`save`, remote patch, or local edit).
   */
  updateCanvasXml(
    xml: string,
    options: {
      pushUndo?: boolean;
      syncToBridge?: boolean;
      pushToCanvas?: boolean;
      revision?: number;
      docTitle?: string;
      filePath?: string | null;
      activePageId?: string;
      selectedIds?: string[];
    } = {},
  ): void {
    const cleanXml = stripTransientSpotlightFromXml(xml);
    const prevRevision = this.state.revision;
    if (options.pushUndo && this.state.xml && this.state.xml !== cleanXml) {
      this.undoStack.push(this.state.xml);
      if (this.undoStack.length > this.maxUndoHistory) {
        this.undoStack.shift();
      }
    }

    const nextRevision = options.revision ?? this.state.revision + 1;
    const docTitle = options.docTitle ?? this.state.docTitle;
    const desiredPageId = options.activePageId ?? this.state.activePageId;
    const desiredSelection = options.selectedIds ?? this.state.selectedIds;

    let snapshot: CanvasSnapshot | null = null;
    try {
      snapshot = parseMxGraphXml(cleanXml, {
        selectedIds: desiredSelection,
        activePageId: desiredPageId,
        docTitle,
        revision: nextRevision,
      });
    } catch {
      snapshot = this.state.snapshot;
    }

    const activePageId = snapshot?.activePageId ?? desiredPageId;
    const activePage = getActivePage(snapshot, activePageId);
    const validIds = new Set<string>([
      ...(activePage?.nodes.map((n) => n.id) ?? []),
      ...(activePage?.edges.map((e) => e.id) ?? []),
    ]);
    const filteredSelection = desiredSelection.filter((id) => validIds.has(id));

    const selectionContext = snapshot
      ? extractSelectionContext(snapshot, filteredSelection, { pageId: activePageId })
      : null;

    const nextProposals = listPendingProposals(snapshot, activePageId);
    const keepInspected =
      this.state.inspectedProposalId !== null &&
      nextProposals.some((p) => p.proposalId === this.state.inspectedProposalId);

    this.patchState({
      xml: cleanXml,
      docTitle,
      ...(options.filePath !== undefined ? { filePath: options.filePath } : {}),
      revision: nextRevision,
      snapshot,
      activePageId,
      selectedIds: filteredSelection,
      selectionContext,
      reviewLayers: listReviewLayers(snapshot, activePageId),
      humanAnnotations: this.listAnnotationsAndRemember(snapshot, activePageId),
      pendingProposals: nextProposals,
      ...(keepInspected ? {} : { inspectedProposalId: null }),
      undoStackDepth: this.undoStack.length,
    });

    if (options.pushToCanvas) {
      this.canvasBridge?.loadXml(cleanXml);
    }

    const shouldDeferEmptySync = !this.hasHydratedFromBridge && !hasCanvasContent(snapshot);
    if (
      options.syncToBridge &&
      this.wsClient?.isConnected() &&
      !shouldDeferEmptySync &&
      this.state.syncConflict === null
    ) {
      this.wsClient.notify(RPC_METHODS.CANVAS_SYNC, {
        docTitle,
        xml: cleanXml,
        activePageId,
        selectedIds: filteredSelection,
        revision: nextRevision,
        baseRevision: prevRevision,
      });
    }
  }

  /**
   * Selection reported by the Draw.io canvas itself. A report that matches the
   * current state is the echo of a selection we just pushed into the canvas
   * (e.g. mirrored from another frontend) and must not be re-broadcast, or two
   * connected Workbenches bounce it between each other forever.
   */
  setSelectionFromCanvas(selectedIds: string[], pageId?: string): boolean {
    const pageSwitched =
      typeof pageId === 'string' &&
      pageId.length > 0 &&
      pageId !== this.state.activePageId &&
      Boolean(this.state.snapshot?.pages.some((p) => p.id === pageId));
    if (pageSwitched && pageId) {
      this.setActivePage(pageId);
    }
    const deduped = Array.from(new Set(selectedIds));
    const current = this.state.selectedIds;
    const selectionUnchanged =
      deduped.length === current.length && deduped.every((id) => current.includes(id));
    if (!pageSwitched && selectionUnchanged) {
      return false;
    }
    this.setSelection(deduped, { notifyBridge: true, pushToCanvas: false });
    return true;
  }

  setSelection(
    selectedIds: string[],
    options: { notifyBridge?: boolean; pushToCanvas?: boolean; center?: boolean } = {},
  ): void {
    const deduped = Array.from(new Set(selectedIds));
    const snapshot = this.state.snapshot;
    const selectionContext = snapshot
      ? extractSelectionContext(snapshot, deduped, { pageId: this.state.activePageId })
      : null;

    this.patchState({
      selectedIds: deduped,
      selectionContext,
    });

    if (options.pushToCanvas) {
      this.canvasBridge?.selectCells?.(deduped, options.center ?? true);
    }

    if ((options.notifyBridge ?? true) && this.wsClient?.isConnected()) {
      this.wsClient.notify(RPC_METHODS.CANVAS_SELECTION_CHANGED, {
        pageId: this.state.activePageId,
        selectedIds: deduped,
        revision: this.state.revision,
      });
    }
  }

  toggleSelectionId(cellId: string): void {
    if (this.state.inspectedProposalId !== null) {
      this.preInspectSelection = null;
    }
    const set = new Set(this.state.selectedIds);
    if (set.has(cellId)) {
      set.delete(cellId);
    } else {
      set.add(cellId);
    }
    this.setSelection(Array.from(set), { notifyBridge: true, pushToCanvas: this.state.nativePluginActive });
  }

  clearSelection(): void {
    this.clearProposalInspection({ restoreSelection: false });
    this.setSelection([], { notifyBridge: true, pushToCanvas: this.state.nativePluginActive });
  }

  // -------------------------------------------------------------------------
  // Review Layers (Toggle Visibility & Clear)
  // -------------------------------------------------------------------------

  toggleReviewLayerVisibility(
    layerId: string,
    explicitVisible?: boolean,
    options: { syncToBridge?: boolean } = {},
  ): void {
    const target = this.state.reviewLayers.find((l) => l.id === layerId);
    const nextVisible = explicitVisible ?? !(target?.visible ?? true);

    const { xml, changed } = setLayerVisibilityInXml(
      this.state.xml,
      layerId,
      nextVisible,
      this.state.activePageId,
    );

    if (this.state.nativePluginActive) {
      this.canvasBridge?.setLayerVisibility?.(layerId, nextVisible);
    }

    if (changed) {
      this.updateCanvasXml(xml, {
        pushUndo: false,
        syncToBridge: options.syncToBridge ?? true,
        pushToCanvas: !this.state.nativePluginActive,
      });
    }
  }

  clearReviewLayer(layerId: string): number {
    const { xml, removedCount } = clearReviewLayerInXml(
      this.state.xml,
      layerId,
      this.state.activePageId,
    );
    if (removedCount > 0) {
      this.updateCanvasXml(xml, {
        pushUndo: true,
        syncToBridge: true,
        pushToCanvas: true,
      });
      this.setBannerNotice(`已清空评审图层（移除 ${removedCount} 项）`);
    }
    return removedCount;
  }

  // -------------------------------------------------------------------------
  // Draft Proposal Inbox (Inspect / Accept / Reject)
  // -------------------------------------------------------------------------

  inspectProposal(group: DraftProposalGroup): void {
    if (this.state.inspectedProposalId === group.proposalId) {
      this.clearProposalInspection({ restoreSelection: true });
      return;
    }

    if (this.state.inspectedProposalId === null) {
      this.preInspectSelection = {
        pageId: this.state.activePageId,
        selectedIds: [...this.state.selectedIds],
      };
    }

    const targetIds = Array.from(new Set([...group.nodeIds, ...group.edgeIds]));
    this.setSelection(targetIds, {
      notifyBridge: true,
      pushToCanvas: true,
    });

    const highlight: CanvasHighlightParams = {
      nodeIds: group.nodeIds,
      edgeIds: group.edgeIds,
      pageId: this.state.activePageId,
      title: group.purpose || group.summaryLabel,
      color: '#f59e0b',
      clearPrevious: true,
    };

    this.patchState({
      inspectedProposalId: group.proposalId,
      activeHighlight: highlight,
    });

    this.canvasBridge?.highlightCells?.(highlight);
    if (!this.state.nativePluginActive && !this.state.offlineFallback) {
      const spotlightXml = injectProposalSpotlightInXml(
        this.state.xml,
        group,
        this.state.activePageId,
      );
      this.canvasBridge?.showTemporaryXml?.(spotlightXml);
    }
  }

  clearProposalInspection(options: { restoreSelection?: boolean } = {}): void {
    const savedSelection = this.preInspectSelection;
    this.preInspectSelection = null;

    const wasInspecting =
      this.state.inspectedProposalId !== null || this.state.activeHighlight !== null;
    if (wasInspecting) {
      this.patchState({
        inspectedProposalId: null,
        activeHighlight: null,
      });
      this.canvasBridge?.highlightCells?.({
        nodeIds: [],
        edgeIds: [],
        color: '#f59e0b',
        clearPrevious: true,
      });
      if (!this.state.nativePluginActive && !this.state.offlineFallback) {
        this.canvasBridge?.showTemporaryXml?.(this.state.xml);
      }
    }

    if (options.restoreSelection !== false && savedSelection) {
      const targetPageId =
        savedSelection.pageId &&
        this.state.snapshot?.pages.some((p) => p.id === savedSelection.pageId)
          ? savedSelection.pageId
          : this.state.activePageId;
      if (targetPageId !== this.state.activePageId) {
        this.setActivePage(targetPageId);
      }
      const page = getActivePage(this.state.snapshot, targetPageId);
      const validIds = new Set<string>([
        ...(page?.nodes.map((n) => n.id) ?? []),
        ...(page?.edges.map((e) => e.id) ?? []),
      ]);
      const restoredIds = savedSelection.selectedIds.filter((id) => validIds.has(id));
      this.setSelection(restoredIds, {
        notifyBridge: true,
        pushToCanvas: this.state.nativePluginActive,
      });
    }
  }

  async acceptProposal(group: DraftProposalGroup): Promise<void> {
    this.clearProposalInspection();
    const params = ProposalDecisionParamsSchema.parse({
      pageId: this.state.activePageId,
      ...(group.isSyntheticId
        ? { ids: [...group.nodeIds, ...group.edgeIds] }
        : { proposalId: group.proposalId }),
    });

    if (this.wsClient?.isConnected()) {
      const res = await this.wsClient.request<{ xml?: string; resultingXml?: string; revision?: number }>(
        RPC_METHODS.PROPOSAL_ACCEPT,
        params,
      );
      const nextXml = res?.resultingXml ?? res?.xml;
      if (typeof nextXml === 'string' && nextXml.length > 0) {
        this.updateCanvasXml(nextXml, {
          pushUndo: true,
          syncToBridge: false,
          pushToCanvas: true,
          revision: res?.revision,
        });
      }
      return;
    }

    // Offline / standalone fallback: apply deterministic protocol patch locally
    const patch: GraphPatch = {
      schemaVersion: '1.0',
      patchId: makeId('accept'),
      mode: 'direct',
      ops: [
        {
          op: 'accept_proposal',
          pageId: params.pageId,
          ...(params.proposalId ? { proposalId: params.proposalId } : {}),
          ...(params.ids ? { ids: params.ids } : {}),
        },
      ],
    };
    const result = applyGraphPatchToXml(this.state.xml, patch);
    this.updateCanvasXml(result.xml, { pushUndo: true, syncToBridge: false, pushToCanvas: true });
  }

  async rejectProposal(group: DraftProposalGroup): Promise<void> {
    this.clearProposalInspection();
    const params = ProposalDecisionParamsSchema.parse({
      pageId: this.state.activePageId,
      ...(group.isSyntheticId
        ? { ids: [...group.nodeIds, ...group.edgeIds] }
        : { proposalId: group.proposalId }),
    });

    if (this.wsClient?.isConnected()) {
      const res = await this.wsClient.request<{ xml?: string; resultingXml?: string; revision?: number }>(
        RPC_METHODS.PROPOSAL_REJECT,
        params,
      );
      const nextXml = res?.resultingXml ?? res?.xml;
      if (typeof nextXml === 'string' && nextXml.length > 0) {
        this.updateCanvasXml(nextXml, {
          pushUndo: true,
          syncToBridge: false,
          pushToCanvas: true,
          revision: res?.revision,
        });
      }
      return;
    }

    const patch: GraphPatch = {
      schemaVersion: '1.0',
      patchId: makeId('reject'),
      mode: 'direct',
      ops: [
        {
          op: 'reject_proposal',
          pageId: params.pageId,
          ...(params.proposalId ? { proposalId: params.proposalId } : {}),
          ...(params.ids ? { ids: params.ids } : {}),
        },
      ],
    };
    const result = applyGraphPatchToXml(this.state.xml, patch);
    this.updateCanvasXml(result.xml, { pushUndo: true, syncToBridge: false, pushToCanvas: true });
  }

  // -------------------------------------------------------------------------
  // Undo AI Patch
  // -------------------------------------------------------------------------

  async undoAiPatch(): Promise<boolean> {
    this.clearProposalInspection();
    if (this.wsClient?.isConnected()) {
      try {
        const res = await this.wsClient.request<{
          ok?: boolean;
          xml?: string;
          resultingXml?: string;
          revision?: number;
          canUndo?: boolean;
          canRedo?: boolean;
        }>('canvas.undo', {});
        const nextXml = res?.resultingXml ?? res?.xml;
        if (res?.ok !== false && typeof nextXml === 'string' && nextXml.length > 0) {
          this.undoStack.pop();
          this.updateCanvasXml(nextXml, {
            pushUndo: false,
            syncToBridge: false,
            pushToCanvas: true,
            revision: res?.revision,
          });
          this.setBannerNotice('已撤销上一次 AI 补丁');
          return true;
        }
      } catch {
        // Fall back to local undo ring buffer if bridge has no undo entry or fails
      }
    }

    const previousXml = this.undoStack.pop();
    if (!previousXml) {
      this.setBannerNotice('没有可撤销的修改');
      return false;
    }

    this.updateCanvasXml(previousXml, {
      pushUndo: false,
      syncToBridge: true,
      pushToCanvas: true,
    });
    this.setBannerNotice('已撤销上一次 AI 补丁（本地历史）');
    return true;
  }

  // -------------------------------------------------------------------------
  // Optimistic Sync Conflict Resolution
  // -------------------------------------------------------------------------

  acceptRemoteConflict(): void {
    const conflict = this.state.syncConflict;
    if (!conflict) return;
    this.patchState({ syncConflict: null });
    this.hasHydratedFromBridge = true;
    this.updateCanvasXml(conflict.serverXml, {
      pushUndo: true,
      syncToBridge: false,
      pushToCanvas: true,
      revision: conflict.serverRevision,
      docTitle: conflict.docTitle,
      activePageId: conflict.activePageId,
      selectedIds: conflict.selectedIds,
    });
    this.setBannerNotice(`已拉取共享画布最新版（v${conflict.serverRevision}）`);
  }

  forcePushLocalConflict(): void {
    const conflict = this.state.syncConflict;
    if (!conflict) return;
    const nextRevision = Math.max(this.state.revision + 1, conflict.serverRevision + 1);
    this.patchState({
      syncConflict: null,
      revision: nextRevision,
    });
    this.hasHydratedFromBridge = true;
    if (this.wsClient?.isConnected()) {
      this.wsClient.notify(RPC_METHODS.CANVAS_SYNC, {
        docTitle: this.state.docTitle,
        xml: this.state.xml,
        activePageId: this.state.activePageId,
        selectedIds: this.state.selectedIds,
        revision: nextRevision,
        baseRevision: conflict.serverRevision,
        force: true,
      });
    }
    this.setBannerNotice(`已将本地修改同步为共享画布最新版（v${nextRevision}）`);
  }

  // -------------------------------------------------------------------------
  // AI Workflows: Chat/Patch, Parallel Review, Roundtable, Dry-Run
  // -------------------------------------------------------------------------

  async sendChatPrompt(
    prompt: string,
    explicitMode?: ChatActionMode,
    options?: ChatSendOptions,
  ): Promise<string> {
    return (await this.dispatchChatPrompt(prompt, explicitMode, options)).requestId;
  }

  /**
   * Shared body of `sendChatPrompt`. `delivered` is false when the turn never
   * reached the Bridge (no WebSocket connection), so callers that pre-marked
   * annotation cards as `sending` can roll them back.
   */
  private async dispatchChatPrompt(
    prompt: string,
    explicitMode?: ChatActionMode,
    options?: ChatSendOptions,
  ): Promise<{ requestId: string; delivered: boolean }> {
    const trimmed = prompt.trim();
    if (!trimmed) throw new Error('提示词不能为空');

    const requestId = makeId('req');
    const target = this.buildAgentTarget();
    const history = this.state.chatMessages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.streaming && m.text.trim().length > 0)
      .slice(-6)
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        text: m.text,
      }));

    this.appendChatMessage({
      id: makeId('msg'),
      requestId,
      role: 'user',
      text: trimmed,
      timestamp: Date.now(),
    });

    if (!this.wsClient?.isConnected()) {
      this.appendChatMessage({
        id: makeId('msg'),
        requestId,
        role: 'error',
        text: '尚未连接到 @qbotdraw/bridge WebSocket，请先启动本地 Bridge 服务后重试。',
        timestamp: Date.now(),
      });
      return { requestId, delivered: false };
    }

    if (this.canvasBridge?.requestXml && !options?.skipEmbedFlush) {
      await this.syncLatestCanvasFromEmbed();
    }

    this.appendChatMessage({
      id: makeId('msg'),
      requestId,
      role: 'assistant',
      agent: target.label ?? target.vendor ?? target.provider,
      text: '',
      streaming: true,
      timestamp: Date.now(),
    });

    const annotationIds = options?.annotationIds?.filter((id) => id.length > 0) ?? [];
    await this.wsClient.request(
      RPC_METHODS.CHAT_SEND,
      {
        requestId,
        prompt: trimmed,
        target,
        contextMode: this.state.contextMode,
        mode: explicitMode ?? 'auto',
        pageId: this.state.activePageId,
        selectedIds: options?.selectedIds ?? this.state.selectedIds,
        xml: this.state.xml,
        ...(options?.annotationId ? { annotationId: options.annotationId } : {}),
        ...(annotationIds.length > 0 ? { annotationIds } : {}),
        ...(this.state.activeThreadId ? { threadId: this.state.activeThreadId } : {}),
        ...(history.length > 0 ? { history } : {}),
      },
      AI_RPC_TIMEOUT_MS,
    );

    return { requestId, delivered: true };
  }

  /** `指向节点 [id]「label」` / free-pointing description used in annotation prompts. */
  private describeAnnotationTarget(targetId: string | undefined): string {
    if (!targetId) return '画布上的自由指向标注';
    const activePage = getActivePage(this.state.snapshot, this.state.activePageId);
    const targetNode = activePage?.nodes.find((n) => n.id === targetId);
    return `指向节点 [${targetId}]${targetNode ? `「${stripHtmlForDisplay(targetNode.label || targetNode.id, 36)}」` : ''}`;
  }

  async sendHumanAnnotationToAgent(params: {
    noteId: string;
    targetId?: string;
    text: string;
    xml?: string;
  }): Promise<string> {
    // Read the pre-send thread before the plugin's XML (already `sending`, reply cleared) lands.
    const previous = this.annotationThreads.get(params.noteId);
    if (params.xml && params.xml.trim().length > 0) {
      const clean = stripTransientSpotlightFromXml(params.xml);
      if (clean && clean !== this.state.xml) {
        this.updateCanvasXml(clean, {
          pushUndo: false,
          syncToBridge: true,
          pushToCanvas: false,
        });
      }
    }

    const targetDesc = this.describeAnnotationTarget(params.targetId);
    const thread =
      previous?.state === 'feedback' && previous.agentReply
        ? `\n\n这是在你上一轮回复之后的跟进。你${previous.replyAgent ? `（${previous.replyAgent}）` : ''}上次的回复是：“${previous.agentReply}”`
        : '';
    const prompt = `针对我在图上新增的用户标注意见 [${params.noteId}]（${targetDesc}）：\n“${params.text.trim()}”${thread}\n\n如果可以直接改图解决，请直接生成草稿补丁；如果还需要和我确认取舍或补充说明，请直接回复你的建议和问题。`;

    let delivered = false;
    try {
      const result = await this.dispatchChatPrompt(prompt, 'auto', {
        annotationId: params.noteId,
        selectedIds: params.targetId ? [params.targetId] : [params.noteId],
        skipEmbedFlush: Boolean(params.xml),
      });
      delivered = result.delivered;
      return result.requestId;
    } finally {
      if (!delivered) this.restoreHumanAnnotationStates([params.noteId]);
    }
  }

  /**
   * Sends every open (`draft` / `feedback`), non-empty annotation on the active
   * page to the agent in ONE chat turn: marks them `sending`, enumerates exactly
   * those cards in the prompt and passes `annotationIds` so the Bridge updates
   * each card afterwards. Returns the request id, or null when nothing is open.
   * Cards are put back to their previous state if the turn never reaches the Bridge.
   */
  async sendOpenHumanAnnotationsToAgent(): Promise<string | null> {
    if (this.canvasBridge?.requestXml) {
      await this.syncLatestCanvasFromEmbed();
    }
    const snapshot = this.state.snapshot;
    const open: HumanAnnotationInfo[] = snapshot
      ? listHumanAnnotationInfos(snapshot, {
          pageId: this.state.activePageId,
          states: HUMAN_ANNOTATION_OPEN_STATES,
        })
      : [];
    if (open.length === 0) {
      this.setBannerNotice('当前页没有待处理的标注意见（已处理、处理中或待确认的标注不会重复发送）');
      return null;
    }

    const ids = open.map((info) => info.id);
    // Refresh the memo from this exact snapshot so a rollback restores these replies.
    for (const info of open) {
      this.annotationThreads.set(info.id, {
        state: info.state,
        ...(info.agentReply ? { agentReply: info.agentReply } : {}),
        ...(info.replyAgent ? { replyAgent: info.replyAgent } : {}),
      });
    }

    const lines = open.map((info) => {
      const line = `- [${info.id}] → ${this.describeAnnotationTarget(info.targetId)}: "${info.text.replace(/"/g, "'")}"`;
      if (info.state === 'feedback' && info.agentReply) {
        const who = info.replyAgent ? `（${info.replyAgent}）` : '';
        return `${line}\n  你${who}上一轮的回复: "${info.agentReply.replace(/"/g, "'")}"（这是用户的跟进）`;
      }
      return line;
    });
    const prompt = [
      `请逐条处理我在当前页留下的 ${open.length} 条未处理用户标注意见（只处理下面列出的这些）：`,
      ...lines,
      '',
      '能直接改图解决的请生成草稿补丁；需要和我确认取舍或补充说明的，请针对对应标注 id 直接回复你的建议和问题。',
    ].join('\n');

    const selectedIds = Array.from(
      new Set(open.flatMap((info) => (info.targetId ? [info.targetId, info.id] : [info.id]))),
    );

    this.setHumanAnnotationStates(ids.map((id) => ({ id, state: 'sending' as const })));

    let delivered = false;
    try {
      const result = await this.dispatchChatPrompt(prompt, 'auto', {
        annotationIds: ids,
        selectedIds,
        skipEmbedFlush: true,
      });
      delivered = result.delivered;
      return result.requestId;
    } finally {
      if (!delivered) this.restoreHumanAnnotationStates(ids);
    }
  }

  async refreshThreads(): Promise<ChatThreadSummary[]> {
    if (!this.fetchFn) return this.state.threads;
    try {
      const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/threads`, {
        headers: this.apiHeaders(),
      });
      if (!res.ok) return this.state.threads;
      const body = (await res.json()) as { threads?: unknown };
      const parsed: ChatThreadSummary[] = [];
      if (Array.isArray(body.threads)) {
        for (const item of body.threads) {
          const check = ChatThreadSummarySchema.safeParse(item);
          if (check.success) parsed.push(check.data);
        }
      }
      this.patchState({ threads: parsed });
      return parsed;
    } catch {
      return this.state.threads;
    }
  }

  async selectThread(threadId: string): Promise<void> {
    if (!this.fetchFn || !threadId) return;
    try {
      const res = await this.fetchFn(
        `${this.state.bridgeHttpUrl}/api/threads/${encodeURIComponent(threadId)}`,
        { headers: this.apiHeaders() },
      );
      if (!res.ok) return;
      const body = (await res.json()) as { thread?: unknown };
      const parsed = ChatThreadSchema.safeParse(body.thread);
      if (!parsed.success) return;
      this.patchState({
        activeThreadId: parsed.data.id,
        chatMessages: parsed.data.messages.map((m) => ({
          id: m.id,
          requestId: m.requestId,
          role: m.role,
          agent: m.agent,
          model: m.model,
          detectedAction: m.detectedAction,
          text: m.text,
          streaming: false,
          timestamp: m.timestamp,
        })),
      });
    } catch {
      // Ignore fetch failure cleanly
    }
  }

  async createNewThread(): Promise<void> {
    if (!this.fetchFn) {
      this.patchState({ activeThreadId: null, chatMessages: [] });
      return;
    }
    try {
      const res = await this.fetchFn(`${this.state.bridgeHttpUrl}/api/threads`, {
        method: 'POST',
        headers: this.apiHeaders(true),
        body: JSON.stringify({}),
      });
      if (!res.ok) return;
      const body = (await res.json()) as { thread?: unknown; threads?: unknown };
      const parsedThread = ChatThreadSchema.safeParse(body.thread);
      const threads: ChatThreadSummary[] = [];
      if (Array.isArray(body.threads)) {
        for (const item of body.threads) {
          const check = ChatThreadSummarySchema.safeParse(item);
          if (check.success) threads.push(check.data);
        }
      }
      if (parsedThread.success) {
        this.patchState({
          activeThreadId: parsedThread.data.id,
          threads,
          chatMessages: [],
        });
      }
    } catch {
      this.patchState({ activeThreadId: null, chatMessages: [] });
    }
  }

  async deleteActiveThread(): Promise<void> {
    const id = this.state.activeThreadId;
    if (!id) return;
    if (!this.fetchFn) {
      this.patchState({ activeThreadId: null, chatMessages: [] });
      return;
    }
    try {
      const res = await this.fetchFn(
        `${this.state.bridgeHttpUrl}/api/threads/${encodeURIComponent(id)}`,
        { method: 'DELETE', headers: this.apiHeaders() },
      );
      if (!res.ok) return;
      const body = (await res.json()) as { threads?: unknown; activeThread?: unknown };
      const threads: ChatThreadSummary[] = [];
      if (Array.isArray(body.threads)) {
        for (const item of body.threads) {
          const check = ChatThreadSummarySchema.safeParse(item);
          if (check.success) threads.push(check.data);
        }
      }
      const nextActive = body.activeThread
        ? ChatThreadSchema.safeParse(body.activeThread)
        : null;
      if (nextActive && nextActive.success) {
        this.patchState({
          threads,
          activeThreadId: nextActive.data.id,
          chatMessages: nextActive.data.messages.map((m) => ({ ...m, streaming: false })),
        });
      } else {
        this.patchState({
          threads,
          activeThreadId: null,
          chatMessages: [],
        });
      }
    } catch {
      // Ignore error
    }
  }

  async runParallelReview(focusPrompt?: string): Promise<string> {
    const requestId = makeId('rev');
    if (this.state.reviewRunning) return requestId;

    if (!this.wsClient?.isConnected()) {
      this.setBannerNotice('请先连接 Bridge 再发起并行评审');
      return requestId;
    }

    const usingLiveProviders = this.state.providers !== DEFAULT_FALLBACK_PROVIDERS;
    const providerMap = new Map(this.state.providers.map((p) => [p.id, p]));
    const activeIds = usingLiveProviders
      ? this.state.multiReviewAgentIds.filter((id) => providerMap.get(id)?.available === true)
      : this.state.multiReviewAgentIds;
    if (activeIds.length === 0) {
      this.setBannerNotice('请至少勾选 1 个本机已安装/已配置的可用 Agent');
      return requestId;
    }

    const targets = activeIds.map((id) => this.buildAgentTarget(id));
    const initialProgress: Record<string, ReviewProgressEvent> = {};
    for (const t of targets) {
      const label = t.label ?? t.vendor ?? t.provider;
      initialProgress[label] = {
        requestId,
        agent: label,
        status: 'queued',
      };
    }

    const activePageName =
      getActivePage(this.state.snapshot, this.state.activePageId)?.name ?? this.state.activePageId;
    this.patchState({
      reviewRunning: true,
      reviewProgress: initialProgress,
      bannerNotice: `正在对「${activePageName}」发起 ${targets.length} 个 Agent 并行评审…`,
    });

    try {
      if (this.canvasBridge?.requestXml) {
        await this.syncLatestCanvasFromEmbed();
      }

      const res = await this.wsClient.request<{
        requestId?: string;
        results?: Array<{
          agent: string;
          status: 'done' | 'error';
          layerId?: string;
          noteCount?: number;
          summary?: string;
          error?: string;
        }>;
      }>(
        RPC_METHODS.REVIEW_RUN_MULTI,
        {
          requestId,
          targets,
          contextMode: this.state.contextMode,
          ...(focusPrompt?.trim() ? { focusPrompt: focusPrompt.trim() } : {}),
          pageId: this.state.activePageId,
          selectedIds: this.state.selectedIds,
        },
        AI_RPC_TIMEOUT_MS,
      );

      const items = Array.isArray(res?.results) ? res.results : [];
      if (items.length > 0) {
        const merged = { ...this.state.reviewProgress };
        for (const item of items) {
          merged[item.agent] = {
            requestId,
            agent: item.agent,
            status: item.status,
            ...(item.layerId ? { layerId: item.layerId } : {}),
            ...(item.noteCount !== undefined ? { noteCount: item.noteCount } : {}),
            ...(item.summary ? { summary: item.summary } : {}),
            ...(item.error ? { error: item.error } : {}),
          };
        }
        const okItems = items.filter((item) => item.status === 'done');
        const errItems = items.filter((item) => item.status === 'error');
        const summaryLines = items.map((item) =>
          item.status === 'done'
            ? `- **${item.agent}**：已完成（${item.noteCount ?? 0} 条评审）${item.summary ? ` — ${item.summary}` : ''}`
            : `- **${item.agent}**：失败 — ${item.error ?? '未知错误'}`,
        );
        this.appendChatMessage({
          id: makeId('msg'),
          requestId,
          role: errItems.length === items.length ? 'error' : 'assistant',
          agent: '多 Agent 评审',
          text: `针对「${activePageName}」(${this.state.activePageId}) 的评审结果（成功 ${okItems.length} / 失败 ${errItems.length}）：\n${summaryLines.join('\n')}`,
          timestamp: Date.now(),
        });
        this.patchState({
          reviewProgress: merged,
          bannerNotice:
            errItems.length > 0
              ? `评审完成（${activePageName}）：${okItems.length} 成功，${errItems.length} 失败`
              : `评审完成（${activePageName}）：${okItems.length} 个 Agent 已写入评审图层`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '并行评审执行失败';
      const failed = { ...this.state.reviewProgress };
      for (const [key, ev] of Object.entries(failed)) {
        if (ev.status === 'queued' || ev.status === 'running') {
          failed[key] = { ...ev, status: 'error', error: msg };
        }
      }
      this.appendChatMessage({
        id: makeId('msg'),
        requestId,
        role: 'error',
        agent: '多 Agent 评审',
        text: `并行评审失败：${msg}`,
        timestamp: Date.now(),
      });
      this.patchState({
        reviewProgress: failed,
        bannerNotice: `并行评审失败：${msg}`,
      });
      throw err;
    } finally {
      this.patchState({ reviewRunning: false });
    }

    return requestId;
  }

  cloneActivePageForRoundtable(newPageName: string): string {
    const name = newPageName.trim() || `方案 ${(this.state.snapshot?.pages.length ?? 1) + 1}`;
    const newPageId = `page-${Date.now().toString(36)}`;
    const patch: GraphPatch = {
      schemaVersion: '1.0',
      patchId: makeId('page'),
      mode: 'direct',
      ops: [
        {
          op: 'add_page',
          id: newPageId,
          name,
          cloneFromPageId: this.state.activePageId,
        },
      ],
    };
    const res = applyGraphPatchToXml(this.state.xml, patch);
    this.updateCanvasXml(res.xml, { pushUndo: true, syncToBridge: true, pushToCanvas: true });
    this.setActivePage(newPageId);
    this.setBannerNotice(`已克隆当前页为「${name}」`);
    return newPageId;
  }

  async comparePages(pageIdA: string, pageIdB: string, criteria?: string): Promise<string> {
    const requestId = makeId('cmp');
    const target = this.buildAgentTarget();

    this.appendChatMessage({
      id: makeId('msg'),
      requestId,
      role: 'user',
      text: `对比页面 ${pageIdA} 与 ${pageIdB}${criteria ? `：${criteria}` : ''}`,
      timestamp: Date.now(),
    });

    if (!this.wsClient?.isConnected()) {
      this.setBannerNotice('请先连接 Bridge 再进行多页方案对比');
      return requestId;
    }

    await this.wsClient.request(
      RPC_METHODS.PAGES_COMPARE,
      {
        requestId,
        target,
        pageIdA,
        pageIdB,
        ...(criteria?.trim() ? { criteria: criteria.trim() } : {}),
      },
      AI_RPC_TIMEOUT_MS,
    );

    return requestId;
  }

  async startDryRun(scenarioPrompt: string, entryNodeId?: string): Promise<string> {
    const trimmed = scenarioPrompt.trim();
    if (!trimmed) throw new Error('推演场景不能为空');

    const requestId = makeId('dry');
    const target = this.buildAgentTarget();
    const resolvedEntry = entryNodeId || this.state.selectedIds[0];

    this.patchState({ dryRunSteps: [], dryRunActiveIndex: -1 });

    if (!this.wsClient?.isConnected()) {
      this.setBannerNotice('请先连接 Bridge 再运行流程推演');
      return requestId;
    }

    await this.wsClient.request(
      RPC_METHODS.DRYRUN_START,
      {
        requestId,
        target,
        ...(resolvedEntry ? { entryNodeId: resolvedEntry } : {}),
        scenarioPrompt: trimmed,
        pageId: this.state.activePageId,
      },
      AI_RPC_TIMEOUT_MS,
    );

    return requestId;
  }

  setDryRunSteps(steps: DryRunStep[], startIndex = 0): void {
    const bounded = steps.length > 0 ? Math.max(0, Math.min(startIndex, steps.length - 1)) : -1;
    this.patchState({
      dryRunSteps: steps,
      dryRunActiveIndex: bounded,
    });
    if (bounded >= 0) {
      this.applyDryRunStepHighlight(steps[bounded]!);
    }
  }

  stepDryRun(delta: number): void {
    const { dryRunSteps, dryRunActiveIndex } = this.state;
    if (dryRunSteps.length === 0) return;
    const nextIdx = Math.max(0, Math.min(dryRunSteps.length - 1, dryRunActiveIndex + delta));
    this.patchState({ dryRunActiveIndex: nextIdx });
    this.applyDryRunStepHighlight(dryRunSteps[nextIdx]!);
  }

  async stopDryRun(): Promise<void> {
    this.patchState({
      dryRunSteps: [],
      dryRunActiveIndex: -1,
      activeHighlight: null,
    });
    this.canvasBridge?.highlightCells?.({
      nodeIds: [],
      edgeIds: [],
      color: '#f59e0b',
      clearPrevious: true,
    });
    if (this.wsClient?.isConnected()) {
      try {
        await this.wsClient.request(RPC_METHODS.DRYRUN_STOP, {});
      } catch {
        // Ignore stop error if no active run on bridge
      }
    }
  }

  async exportCanvasPng(): Promise<string | null> {
    if (!this.canvasBridge?.requestExport) return null;
    const dataUrl = await this.canvasBridge.requestExport('png');
    this.patchState({ lastExportPreview: dataUrl });
    return dataUrl;
  }

  // -------------------------------------------------------------------------
  // qbot Approval Banner Flow
  // -------------------------------------------------------------------------

  enqueueQbotApproval(event: QbotApprovalRequestEvent): void {
    const parsed = QbotApprovalRequestEventSchema.parse(event);
    const exists = this.state.pendingApprovals.some((a) => a.toolCallId === parsed.toolCallId);
    if (exists) return;
    this.patchState({
      pendingApprovals: [...this.state.pendingApprovals, parsed],
    });
  }

  async decideQbotApproval(params: QbotApprovalDecisionParams): Promise<void> {
    const validated = QbotApprovalDecisionParamsSchema.parse(params);

    if (this.wsClient?.isConnected()) {
      await this.wsClient.request(RPC_METHODS.QBOT_APPROVAL_DECIDE, validated);
    }

    this.patchState({
      pendingApprovals: this.state.pendingApprovals.filter(
        (a) => a.toolCallId !== validated.toolCallId,
      ),
    });
  }

  // -------------------------------------------------------------------------
  // Inbound Bridge RPC / Notification Handling
  // -------------------------------------------------------------------------

  private bindWsClient(ws: BridgeWsClient): void {
    this.cleanups.push(
      ws.onStatusChange((status, detail) => {
        this.patchState({ connectionStatus: status, connectionDetail: detail });
      }),
    );

    this.cleanups.push(
      ws.onWelcome((welcome: WelcomeResult) => {
        if (welcome.providers.length > 0) {
          this.applyProviders(welcome.providers);
        }
        if (welcome.mcpEndpoint) {
          this.patchState({ mcpEndpoint: welcome.mcpEndpoint });
        }
        if (welcome.designContext) {
          this.patchState({ designContext: welcome.designContext });
        }
        if (welcome.threads || welcome.activeThread) {
          const activeThread = welcome.activeThread;
          this.patchState({
            ...(welcome.threads ? { threads: welcome.threads } : {}),
            ...(activeThread
              ? {
                  activeThreadId: activeThread.id,
                  chatMessages: activeThread.messages.map((m) => ({
                    ...m,
                    streaming: false,
                  })),
                }
              : {}),
          });
        }
        const remote = welcome.activeCanvas;
        const localHasContent = hasCanvasContent(this.state.snapshot);
        if (remote && (remote.hasContent || remote.revision > 0 || !localHasContent)) {
          this.hasHydratedFromBridge = true;
          this.updateCanvasXml(remote.xml, {
            pushUndo: false,
            syncToBridge: false,
            pushToCanvas: true,
            revision: remote.revision,
            docTitle: remote.docTitle ?? this.state.docTitle,
            ...(remote.filePath !== undefined ? { filePath: remote.filePath ?? null } : {}),
            activePageId: remote.activePageId,
            selectedIds: remote.selectedIds ?? [],
          });
          return;
        }
        this.hasHydratedFromBridge = true;
        if (localHasContent) {
          // Push local non-empty canvas only when Bridge doesn't hold newer content
          ws.notify(RPC_METHODS.CANVAS_SYNC, {
            docTitle: this.state.docTitle,
            xml: this.state.xml,
            activePageId: this.state.activePageId,
            selectedIds: this.state.selectedIds,
            revision: this.state.revision,
            baseRevision: this.state.revision,
          });
        }
      }),
    );

    ws.setRequestHandler(async (method, params) => {
      return this.handleInboundRpc(method, params);
    });

    this.cleanups.push(
      ws.onNotification((method, params) => {
        void this.handleInboundNotification(method, params);
      }),
    );
  }

  /**
   * Answers the Bridge's `canvas.export` with a real Draw.io render of one page.
   * Throws (-> JSON-RPC error -> Bridge falls back to its own preview) whenever the
   * live canvas cannot be shown to match exactly the requested page.
   */
  private async exportPageForBridge(params: CanvasExportParams): Promise<CanvasExportResult> {
    if (!this.canvasBridge?.requestPageExport) {
      throw new Error('Canvas export is unavailable');
    }
    if (this.state.offlineFallback) {
      throw new Error('Draw.io is offline (fallback canvas), so there is no live render');
    }
    if (this.state.inspectedProposalId !== null && !this.state.nativePluginActive) {
      // The iframe currently shows a transient proposal spotlight, not the saved canvas.
      throw new Error('A proposal preview is on screen, so the live canvas is not the saved one');
    }
    if (this.state.snapshot && !this.state.snapshot.pages.some((p) => p.id === params.pageId)) {
      throw new Error(`The open diagram has no page "${params.pageId}"`);
    }
    const background = findPageBackground(this.state.xml, params.pageId);
    const observed = await this.canvasBridge.requestPageExport(
      params.format,
      params.pageId,
      background ? { background } : {},
    );
    return buildCanvasExportResult(params, observed);
  }

  async handleInboundRpc(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case RPC_METHODS.CANVAS_GET_SNAPSHOT: {
        return {
          xml: this.state.xml,
          activePageId: this.state.activePageId,
          selectedIds: this.state.selectedIds,
          revision: this.state.revision,
          ...(this.state.snapshot ? { snapshot: this.state.snapshot } : {}),
        };
      }

      case RPC_METHODS.CANVAS_EXPORT: {
        return this.exportPageForBridge(CanvasExportParamsSchema.parse(params));
      }

      case RPC_METHODS.CANVAS_APPLY_PATCH: {
        const parsed = CanvasApplyPatchParamsSchema.parse(params);
        const nextXml =
          parsed.resultingXml ?? applyGraphPatchToXml(this.state.xml, parsed.patch).xml;
        this.updateCanvasXml(nextXml, {
          pushUndo: true,
          syncToBridge: false,
          pushToCanvas: true,
          revision: parsed.revision,
        });
        return { ok: true, revision: this.state.revision };
      }

      case RPC_METHODS.CANVAS_HIGHLIGHT: {
        const parsed = CanvasHighlightParamsSchema.parse(params);
        this.patchState({ activeHighlight: parsed });
        this.canvasBridge?.highlightCells?.(parsed);
        return { ok: true };
      }

      case RPC_METHODS.CANVAS_SELECT: {
        const parsed = CanvasSelectParamsSchema.parse(params);
        if (parsed.pageId) this.setActivePage(parsed.pageId);
        this.setSelection(parsed.ids, { notifyBridge: false, pushToCanvas: true });
        return { ok: true };
      }

      case RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY: {
        const parsed = CanvasSetLayerVisibilityParamsSchema.parse(params);
        this.toggleReviewLayerVisibility(parsed.layerId, parsed.visible, { syncToBridge: false });
        return { ok: true };
      }

      default:
        throw new Error(`Unhandled plugin RPC method: ${method}`);
    }
  }

  handleInboundNotification(method: string, params: unknown): void {
    switch (method) {
      case RPC_METHODS.CANVAS_SYNC: {
        const parsed = CanvasSyncParamsSchema.safeParse(params);
        if (!parsed.success) return;
        this.hasHydratedFromBridge = true;
        if (this.state.syncConflict !== null) {
          this.patchState({
            syncConflict: {
              ...this.state.syncConflict,
              serverRevision: parsed.data.revision,
              serverXml: parsed.data.xml,
              ...(parsed.data.docId ? { docId: parsed.data.docId } : {}),
              ...(parsed.data.docTitle ? { docTitle: parsed.data.docTitle } : {}),
              ...(parsed.data.activePageId ? { activePageId: parsed.data.activePageId } : {}),
              selectedIds: parsed.data.selectedIds ?? [],
            },
          });
          return;
        }
        this.updateCanvasXml(parsed.data.xml, {
          pushUndo: false,
          syncToBridge: false,
          pushToCanvas: true,
          revision: parsed.data.revision,
          docTitle: parsed.data.docTitle,
          ...(parsed.data.filePath !== undefined ? { filePath: parsed.data.filePath ?? null } : {}),
          activePageId: parsed.data.activePageId,
          selectedIds: parsed.data.selectedIds,
        });
        break;
      }

      case RPC_METHODS.CANVAS_CONFLICT: {
        const parsed = CanvasConflictEventSchema.safeParse(params);
        if (!parsed.success) return;
        this.hasHydratedFromBridge = true;
        this.patchState({
          syncConflict: parsed.data,
          ...(parsed.data.clientBaseRevision !== undefined
            ? { revision: parsed.data.clientBaseRevision }
            : {}),
          bannerNotice: `共享画布已更新（v${parsed.data.serverRevision}），已保留你的本地修改`,
        });
        break;
      }

      case RPC_METHODS.CANVAS_SELECTION_CHANGED: {
        const parsed = CanvasSelectionChangedParamsSchema.safeParse(params);
        if (!parsed.success) return;
        if (
          parsed.data.pageId !== this.state.activePageId &&
          this.state.snapshot?.pages.some((p) => p.id === parsed.data.pageId)
        ) {
          this.setActivePage(parsed.data.pageId);
        }
        // Mirror another frontend's selection, but never move this viewport for it:
        // re-centering on every remote click yanks the canvas away mid-drag.
        this.setSelection(parsed.data.selectedIds, {
          notifyBridge: false,
          pushToCanvas: this.state.nativePluginActive,
          center: false,
        });
        break;
      }

      case RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY: {
        const parsed = CanvasSetLayerVisibilityParamsSchema.safeParse(params);
        if (!parsed.success) return;
        this.toggleReviewLayerVisibility(parsed.data.layerId, parsed.data.visible, {
          syncToBridge: false,
        });
        break;
      }

      case RPC_METHODS.CANVAS_APPLY_PATCH: {
        const parsed = CanvasApplyPatchParamsSchema.safeParse(params);
        if (!parsed.success) return;
        const nextXml =
          parsed.data.resultingXml ?? applyGraphPatchToXml(this.state.xml, parsed.data.patch).xml;
        this.updateCanvasXml(nextXml, {
          pushUndo: true,
          syncToBridge: false,
          pushToCanvas: true,
          revision: parsed.data.revision,
        });
        break;
      }

      case RPC_METHODS.CANVAS_HIGHLIGHT: {
        const parsed = CanvasHighlightParamsSchema.safeParse(params);
        if (!parsed.success) return;
        this.patchState({ activeHighlight: parsed.data });
        this.canvasBridge?.highlightCells?.(parsed.data);
        break;
      }

      case RPC_METHODS.CHAT_DELTA: {
        const parsed = ChatDeltaEventSchema.safeParse(params);
        if (!parsed.success) return;
        const { requestId, delta, agent } = parsed.data;
        const msgs = [...this.state.chatMessages];
        const idx = msgs.findIndex((m) => m.requestId === requestId && m.role === 'assistant');
        if (idx !== -1) {
          const existing = msgs[idx]!;
          msgs[idx] = {
            ...existing,
            agent: agent ?? existing.agent,
            text: existing.text + delta,
            streaming: true,
          };
        } else {
          msgs.push({
            id: makeId('msg'),
            requestId,
            role: 'assistant',
            agent,
            text: delta,
            streaming: true,
            timestamp: Date.now(),
          });
        }
        this.patchState({ chatMessages: msgs });
        break;
      }

      case RPC_METHODS.CHAT_COMPLETE: {
        const parsed = ChatCompleteEventSchema.safeParse(params);
        if (!parsed.success) return;
        const { requestId, threadId, text, agent, model, detectedAction, dryRunSteps } = parsed.data;
        const msgs = [...this.state.chatMessages];
        const idx = msgs.findIndex((m) => m.requestId === requestId && m.role === 'assistant');
        if (idx !== -1) {
          msgs[idx] = {
            ...msgs[idx]!,
            agent: agent ?? msgs[idx]!.agent,
            model: model ?? msgs[idx]!.model,
            detectedAction: detectedAction ?? msgs[idx]!.detectedAction,
            text: text || msgs[idx]!.text,
            streaming: false,
          };
        } else {
          msgs.push({
            id: makeId('msg'),
            requestId,
            role: 'assistant',
            agent,
            model,
            detectedAction,
            text,
            streaming: false,
            timestamp: Date.now(),
          });
        }
        this.patchState({
          chatMessages: msgs,
          ...(threadId ? { activeThreadId: threadId } : {}),
        });
        if (threadId) {
          void this.refreshThreads();
        }
        if (dryRunSteps && dryRunSteps.length > 0) {
          this.setDryRunSteps(dryRunSteps, 0);
        }
        break;
      }

      case RPC_METHODS.CHAT_ERROR: {
        const parsed = ChatErrorEventSchema.safeParse(params);
        if (!parsed.success) return;
        const { requestId, message, agent } = parsed.data;
        const cleaned = this.state.chatMessages
          .filter(
            (m) =>
              !(
                m.requestId === requestId &&
                m.role === 'assistant' &&
                m.streaming &&
                m.text.length === 0
              ),
          )
          .map((m) =>
            m.requestId === requestId && m.role === 'assistant' && m.streaming
              ? { ...m, streaming: false }
              : m,
          );
        this.patchState({
          chatMessages: [
            ...cleaned,
            {
              id: makeId('msg'),
              requestId,
              role: 'error',
              agent,
              text: message,
              timestamp: Date.now(),
            },
          ],
        });
        break;
      }

      case RPC_METHODS.REVIEW_PROGRESS: {
        const parsed = ReviewProgressEventSchema.safeParse(params);
        if (!parsed.success) return;
        this.patchState({
          reviewProgress: {
            ...this.state.reviewProgress,
            [parsed.data.agent]: parsed.data,
          },
        });
        break;
      }

      case RPC_METHODS.BRIDGE_STATUS: {
        const parsed = BridgeStatusEventSchema.safeParse(params);
        if (!parsed.success) return;
        if (parsed.data.providers.length > 0) {
          this.applyProviders(parsed.data.providers);
        }
        break;
      }

      case RPC_METHODS.SETTINGS_UPDATED: {
        const parsed = SettingsUpdatedEventSchema.safeParse(params);
        if (!parsed.success) return;
        const librariesChanged =
          JSON.stringify(enabledLibraryPaths(parsed.data.settings.customLibraries)) !==
          JSON.stringify(enabledLibraryPaths(this.state.settings.customLibraries));
        this.patchState({ settings: parsed.data.settings });
        if (librariesChanged) this.refreshCanvasLibraries(parsed.data.settings);
        break;
      }

      case RPC_METHODS.DESIGN_CONTEXT_UPDATED: {
        const parsed = DesignContextUpdatedEventSchema.safeParse(params);
        if (!parsed.success) return;
        const updatedBy = parsed.data.context.updatedBy?.trim();
        const isExternal = Boolean(updatedBy && updatedBy !== 'user' && updatedBy !== 'manual');
        this.patchState({
          designContext: parsed.data.context,
          ...(isExternal ? { bannerNotice: `已同步来自 ${updatedBy} 的共享设计上下文` } : {}),
        });
        break;
      }

      case RPC_METHODS.QBOT_APPROVAL_REQUESTED: {
        const parsed = QbotApprovalRequestEventSchema.safeParse(params);
        if (!parsed.success) return;
        this.enqueueQbotApproval(parsed.data);
        break;
      }

      default:
        break;
    }
  }

  private applyProviders(providers: ProviderInfo[]): void {
    const availableFirst = providers.find((p) => p.available);
    const current = providers.find((p) => p.id === this.state.selectedAgentId);
    const selectedAgentId =
      current && (current.available || !availableFirst)
        ? current.id
        : (availableFirst?.id ?? providers[0]?.id ?? this.state.selectedAgentId);

    const existingMulti = this.state.multiReviewAgentIds.filter((id) =>
      providers.some((p) => p.id === id && p.available),
    );
    const availableMulti = providers
      .filter((p) => p.available)
      .slice(0, 3)
      .map((p) => p.id);
    const multiReviewAgentIds =
      existingMulti.length > 0
        ? existingMulti
        : availableMulti.length > 0
          ? availableMulti
          : providers.slice(0, Math.min(3, providers.length)).map((p) => p.id);

    const agentChanged = selectedAgentId !== this.state.selectedAgentId;
    this.patchState({
      providers,
      selectedAgentId,
      ...(agentChanged ? { selectedModel: '' } : {}),
      multiReviewAgentIds,
    });
  }

  private applyDryRunStepHighlight(step: DryRunStep): void {
    const highlight: CanvasHighlightParams = {
      stepIndex: step.stepIndex,
      totalSteps: step.totalSteps,
      nodeIds: step.nodeIds,
      edgeIds: step.edgeIds,
      pageId: step.pageId ?? this.state.activePageId,
      title: step.title,
      explanation: step.explanation,
      color: step.color ?? '#f59e0b',
      clearPrevious: true,
    };
    this.patchState({ activeHighlight: highlight });
    this.canvasBridge?.highlightCells?.(highlight);
  }

  private appendChatMessage(entry: ChatMessageEntry): void {
    this.patchState({
      chatMessages: [...this.state.chatMessages, entry],
    });
  }

  private patchState(partial: Partial<WorkbenchState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }
}
