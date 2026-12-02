import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  applyGraphPatchToXml,
  CanvasSelectionChangedParams,
  CanvasSnapshot,
  CanvasSyncParams,
  createEmptyMxFileXml,
  extractSelectionContext,
  findChildElement,
  findChildElements,
  formatSnapshotForLlm,
  GraphPatch,
  GraphPatchSchema,
  parseMxGraphXml,
  parseXml,
  PatchApplyResult,
  SelectionContext,
  SelectionExtractOptions,
  serializeXml,
} from '@qbotdraw/protocol';
import { renderFallbackSvg } from './fallback-svg.js';

export interface HistoryEntry {
  xml: string;
  activePageId: string;
  selectedIds: string[];
  revision: number;
  summary?: string;
}

export interface CanvasStoreOptions {
  initialXml?: string;
  filePath?: string;
  maxHistory?: number;
  docId?: string;
  docTitle?: string;
}

export interface ApplyPatchOptions {
  enforceDraft?: boolean;
  highlightCreated?: boolean;
}

/**
 * Thrown by `applyPatch` when a patch was authored against an older canvas
 * revision (`patch.baseRevision < store.revision`). Nothing has been mutated.
 */
export class RevisionConflictError extends Error {
  readonly serverRevision: number;
  readonly baseRevision: number;

  constructor(serverRevision: number, baseRevision: number) {
    super(
      `Revision conflict: patch baseRevision ${baseRevision} is behind the server revision ${serverRevision}`,
    );
    this.name = 'RevisionConflictError';
    this.serverRevision = serverRevision;
    this.baseRevision = baseRevision;
  }
}

export interface ApplyPatchOutcome {
  patch: GraphPatch;
  result: PatchApplyResult;
  snapshot: CanvasSnapshot;
  revision: number;
  highlightCreated: boolean;
}

export interface UndoRedoOutcome {
  ok: boolean;
  revision: number;
  xml: string;
  snapshot: CanvasSnapshot;
  canUndo: boolean;
  canRedo: boolean;
}

export interface ReviewNoteItem {
  id: string;
  pageId: string;
  layerId: string;
  agent: string;
  severity: string;
  targetId?: string;
  label: string;
}

export interface ProposalSummary {
  proposalId: string;
  pageId: string;
  agent?: string;
  summary?: string;
  nodeIds: string[];
  edgeIds: string[];
}

export interface SaveAsOptions {
  switchTarget?: boolean;
  overwrite?: boolean;
  xml?: string;
}

export interface SaveAsResult {
  ok: boolean;
  filePath: string;
  docTitle?: string;
  switched?: boolean;
  exists?: boolean;
  error?: string;
}

export function suggestSaveAsPath(
  currentFilePath?: string,
  docTitle?: string,
  cwd = process.cwd(),
): string {
  const dir = currentFilePath ? path.dirname(currentFilePath) : cwd;
  const rawName = currentFilePath
    ? path.basename(currentFilePath)
    : (docTitle && docTitle !== '未命名.drawio' ? path.basename(docTitle) : 'architecture.drawio');
  const ext = /\.(drawio|xml)$/i.test(rawName) ? path.extname(rawName) : '.drawio';
  const stem = rawName.slice(0, rawName.length - (path.extname(rawName).length || 0)) || 'architecture';

  if (!currentFilePath) {
    const first = path.join(dir, `${stem}${ext}`);
    if (!fs.existsSync(first)) return first;
  }

  for (let i = 2; i < 1000; i++) {
    const candidate = path.join(dir, `${stem}-v${i}${ext}`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

export function snapshotHasContent(snapshot: CanvasSnapshot): boolean {
  if (snapshot.pages.length > 1) return true;
  return snapshot.pages.some(
    (p) => p.nodes.length > 0 || p.edges.length > 0 || p.layers.length > 1,
  );
}

export function decompressMxGraph(encoded: string): string {
  const buf = Buffer.from(encoded, 'base64');
  const inflated = zlib.inflateRawSync(buf).toString('utf8');
  return decodeURIComponent(inflated);
}

export class CanvasStore extends EventEmitter {
  private xml: string;
  private snapshot: CanvasSnapshot;
  private activePageId: string;
  private selectedIds: string[] = [];
  private revision = 0;
  private docId?: string;
  private docTitle?: string;
  private filePath?: string;
  private readonly maxHistory: number;
  private readonly undoStack: HistoryEntry[] = [];
  private readonly redoStack: HistoryEntry[] = [];
  private watcher?: fs.FSWatcher;
  private watchTimer?: ReturnType<typeof setTimeout>;
  private lastWrittenXml?: string;

  constructor(options: CanvasStoreOptions = {}) {
    super();
    this.maxHistory = Math.max(1, options.maxHistory ?? 50);
    this.filePath = options.filePath ? path.resolve(options.filePath) : undefined;
    this.docId = options.docId;
    this.docTitle = options.docTitle ?? (this.filePath ? path.basename(this.filePath) : undefined);

    if (options.initialXml) {
      this.xml = options.initialXml;
    } else if (this.filePath && fs.existsSync(this.filePath)) {
      const content = fs.readFileSync(this.filePath, 'utf8').trim();
      this.xml = content.length > 0 ? content : createEmptyMxFileXml();
    } else {
      this.xml = createEmptyMxFileXml();
    }

    this.snapshot = parseMxGraphXml(this.xml, {
      docId: this.docId,
      docTitle: this.docTitle,
      revision: this.revision,
      decompress: decompressMxGraph,
    });
    this.activePageId = this.snapshot.activePageId;
  }

  hasCanvas(): boolean {
    return this.xml.trim().length > 0;
  }

  hasContent(): boolean {
    return snapshotHasContent(this.snapshot);
  }

  getFilePath(): string | undefined {
    return this.filePath;
  }

  getXml(): string {
    return this.xml;
  }

  getRevision(): number {
    return this.revision;
  }

  getActivePageId(): string {
    return this.activePageId;
  }

  getSelectedIds(): string[] {
    return [...this.selectedIds];
  }

  getSnapshot(): CanvasSnapshot {
    return this.snapshot;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  getState() {
    return {
      xml: this.xml,
      snapshot: this.snapshot,
      activePageId: this.activePageId,
      selectedIds: [...this.selectedIds],
      revision: this.revision,
      docId: this.docId,
      docTitle: this.docTitle,
      filePath: this.filePath,
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
    };
  }

  getSelectionContext(
    selectedIds?: string[],
    options: SelectionExtractOptions = {},
  ): SelectionContext {
    return extractSelectionContext(this.snapshot, selectedIds ?? this.selectedIds, {
      pageId: options.pageId ?? this.activePageId,
      hops: options.hops,
      includeReviewNotes: options.includeReviewNotes,
    });
  }

  getSummaryForLlm(options?: {
    pageId?: string;
    allPages?: boolean;
    includeHiddenLayers?: boolean;
  }): string {
    return formatSnapshotForLlm(this.snapshot, {
      pageId: options?.pageId ?? this.activePageId,
      allPages: options?.allPages,
      includeHiddenLayers: options?.includeHiddenLayers,
    });
  }

  listPages() {
    return this.snapshot.pages.map((page) => ({
      id: page.id,
      name: page.name,
      isActive: page.id === this.activePageId,
      nodeCount: page.nodes.length,
      edgeCount: page.edges.length,
      layerCount: page.layers.length,
    }));
  }

  getReviewNotes(options?: { pageId?: string; agent?: string }): ReviewNoteItem[] {
    const targetPageId = options?.pageId ?? this.activePageId;
    const page =
      this.snapshot.pages.find((p) => p.id === targetPageId) ?? this.snapshot.pages[0];
    if (!page) return [];

    const agentFilter = options?.agent?.trim().toLowerCase();
    const reviewLayerIds = new Set(
      page.layers.filter((l) => l.kind === 'review').map((l) => l.id),
    );

    const notes: ReviewNoteItem[] = [];
    for (const node of page.nodes) {
      if (!node.isReviewNote && !reviewLayerIds.has(node.layerId)) continue;
      const agent = node.metadata.agent ?? 'unknown';
      if (agentFilter && agent.toLowerCase() !== agentFilter) continue;
      notes.push({
        id: node.id,
        pageId: page.id,
        layerId: node.layerId,
        agent,
        severity: node.metadata.severity ?? 'suggestion',
        targetId: node.metadata.target_id,
        label: node.label,
      });
    }
    return notes;
  }

  getProposals(pageId?: string): ProposalSummary[] {
    const targetPageId = pageId ?? this.activePageId;
    const page =
      this.snapshot.pages.find((p) => p.id === targetPageId) ?? this.snapshot.pages[0];
    if (!page) return [];

    const groups = new Map<string, ProposalSummary>();
    const ensure = (pid: string, agent?: string, summary?: string) => {
      let existing = groups.get(pid);
      if (!existing) {
        existing = {
          proposalId: pid,
          pageId: page.id,
          agent,
          summary,
          nodeIds: [],
          edgeIds: [],
        };
        groups.set(pid, existing);
      } else {
        if (!existing.agent && agent) existing.agent = agent;
        if (!existing.summary && summary) existing.summary = summary;
      }
      return existing;
    };

    for (const node of page.nodes) {
      if (!node.isProposal && node.metadata.status !== 'draft') continue;
      const pid = node.metadata.proposal_id ?? node.id;
      ensure(pid, node.metadata.agent, node.metadata.proposal_summary).nodeIds.push(node.id);
    }

    for (const edge of page.edges) {
      if (!edge.isProposal && edge.metadata.status !== 'draft') continue;
      const pid = edge.metadata.proposal_id ?? edge.id;
      ensure(pid, edge.metadata.agent, edge.metadata.proposal_summary).edgeIds.push(edge.id);
    }

    return Array.from(groups.values());
  }

  private pushUndo(summary?: string): void {
    this.undoStack.push({
      xml: this.xml,
      activePageId: this.activePageId,
      selectedIds: [...this.selectedIds],
      revision: this.revision,
      summary,
    });
    while (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
  }

  private rebuildSnapshot(): void {
    this.snapshot = parseMxGraphXml(this.xml, {
      docId: this.docId,
      docTitle: this.docTitle,
      activePageId: this.activePageId,
      selectedIds: this.selectedIds,
      revision: this.revision,
      capturedAt: new Date().toISOString(),
      decompress: decompressMxGraph,
    });
    this.activePageId = this.snapshot.activePageId;
  }

  syncFromClient(params: CanvasSyncParams): {
    accepted: boolean;
    stale: boolean;
    conflict: boolean;
    emptyOverwrite: boolean;
    changed: boolean;
    revision: number;
    snapshot: CanvasSnapshot;
  } {
    const parsedSnapshot = parseMxGraphXml(params.xml, {
      docId: params.docId ?? this.docId,
      docTitle: params.docTitle ?? this.docTitle,
      activePageId: params.activePageId ?? this.activePageId,
      selectedIds: params.selectedIds ?? [],
      revision: Math.max(params.revision, this.revision + 1),
      capturedAt: new Date().toISOString(),
      decompress: decompressMxGraph,
    });

    const nextActivePageId = parsedSnapshot.activePageId;
    const nextSelectedIds = params.selectedIds ?? [];
    const nextDocTitle = params.docTitle ?? this.docTitle;
    const nextDocId = params.docId ?? this.docId;

    const sameXml = params.xml === this.xml;
    const samePage = nextActivePageId === this.activePageId;
    const sameDocTitle = nextDocTitle === this.docTitle;
    const sameSelection =
      nextSelectedIds.length === this.selectedIds.length &&
      nextSelectedIds.every((id, idx) => id === this.selectedIds[idx]);

    if (sameXml && samePage && sameDocTitle && sameSelection) {
      return {
        accepted: true,
        stale: false,
        conflict: false,
        emptyOverwrite: false,
        changed: false,
        revision: this.revision,
        snapshot: this.snapshot,
      };
    }

    const incomingHasContent = snapshotHasContent(parsedSnapshot);
    const serverHasContent = this.hasContent();
    const isBehind =
      params.baseRevision !== undefined
        ? params.baseRevision < this.revision
        : serverHasContent && params.revision <= this.revision;

    if (!params.force && isBehind) {
      return {
        accepted: false,
        stale: true,
        conflict: incomingHasContent,
        emptyOverwrite: serverHasContent && !incomingHasContent,
        changed: false,
        revision: this.revision,
        snapshot: this.snapshot,
      };
    }

    if (params.xml !== this.xml) {
      this.pushUndo('client-sync');
      this.redoStack.length = 0;
    }

    this.xml = params.xml;
    this.docId = nextDocId;
    this.docTitle = nextDocTitle;
    this.selectedIds = [...nextSelectedIds];
    this.activePageId = nextActivePageId;
    this.revision = Math.max(params.revision, this.revision + 1);
    this.snapshot = { ...parsedSnapshot, revision: this.revision };

    this.saveToFileIfConfigured();
    this.emit('sync', {
      xml: this.xml,
      snapshot: this.snapshot,
      revision: this.revision,
    });

    return {
      accepted: true,
      stale: false,
      conflict: false,
      emptyOverwrite: false,
      changed: true,
      revision: this.revision,
      snapshot: this.snapshot,
    };
  }

  updateSelection(params: CanvasSelectionChangedParams): SelectionContext {
    if (this.snapshot.pages.some((p) => p.id === params.pageId)) {
      this.activePageId = params.pageId;
    }
    this.selectedIds = [...params.selectedIds];
    this.snapshot = {
      ...this.snapshot,
      activePageId: this.activePageId,
      selectedIds: [...this.selectedIds],
    };
    const context = this.getSelectionContext();
    this.emit('selection', {
      pageId: this.activePageId,
      selectedIds: [...this.selectedIds],
      context,
    });
    return context;
  }

  applyPatch(rawPatch: GraphPatch, options: ApplyPatchOptions = {}): ApplyPatchOutcome {
    const parsed = GraphPatchSchema.parse(rawPatch);
    // Revision guard: reject a patch authored against an older canvas BEFORE any
    // XML mutation (and before undo history / file writes) so the caller can
    // rebase instead of silently overwriting newer work.
    if (parsed.baseRevision !== undefined && parsed.baseRevision < this.revision) {
      throw new RevisionConflictError(this.revision, parsed.baseRevision);
    }
    const effectivePatch: GraphPatch = options.enforceDraft
      ? {
          ...parsed,
          mode: 'draft',
          ops: parsed.ops.map((op) => {
            if (op.op === 'add_node' || op.op === 'add_edge') {
              return { ...op, proposal: true };
            }
            return op;
          }),
        }
      : parsed;

    const result = applyGraphPatchToXml(this.xml, effectivePatch, {
      activePageId: this.activePageId,
      decompress: decompressMxGraph,
    });

    const highlightCreated = options.highlightCreated ?? true;

    // A patch that applied nothing (e.g. rejecting an unknown proposal id) must not
    // pollute undo history, bump the revision, rewrite the file, or notify frontends.
    // Detected from the applier's counters rather than by comparing XML strings,
    // because re-serialization may change formatting without changing content.
    const isNoOp =
      result.appliedOps === 0 &&
      result.createdIds.length === 0 &&
      result.deletedIds.length === 0;
    if (isNoOp) {
      return {
        patch: effectivePatch,
        // Report the canonical, unchanged XML so callers echoing `result.xml`
        // never hand clients a re-serialized variant the store did not adopt.
        result: { ...result, xml: this.xml },
        snapshot: this.snapshot,
        revision: this.revision,
        highlightCreated,
      };
    }

    this.pushUndo(effectivePatch.summary ?? effectivePatch.patchId);
    this.redoStack.length = 0;
    this.xml = result.xml;
    this.revision += 1;
    this.rebuildSnapshot();
    this.saveToFileIfConfigured();

    const outcome: ApplyPatchOutcome = {
      patch: effectivePatch,
      result,
      snapshot: this.snapshot,
      revision: this.revision,
      highlightCreated,
    };

    this.emit('patch', outcome);
    return outcome;
  }

  setLayerVisibility(
    layerId: string,
    visible: boolean,
    pageId?: string,
  ): { found: boolean; revision: number; xml: string } {
    const doc = parseXml(this.xml);
    const targetPageId = pageId ?? this.activePageId;
    let found = false;

    const updateModel = (modelEl: ReturnType<typeof findChildElement>) => {
      if (!modelEl) return;
      const rootEl = findChildElement(modelEl, 'root');
      if (!rootEl) return;
      for (const child of rootEl.children) {
        if (child.type !== 'element') continue;
        if (child.name === 'mxCell' && child.attrs.id === layerId) {
          if (visible) {
            delete child.attrs.visible;
          } else {
            child.attrs.visible = '0';
          }
          found = true;
        } else if (
          (child.name === 'object' || child.name === 'UserObject') &&
          child.attrs.id === layerId
        ) {
          const innerCell = findChildElement(child, 'mxCell');
          if (innerCell) {
            if (visible) {
              delete innerCell.attrs.visible;
            } else {
              innerCell.attrs.visible = '0';
            }
            found = true;
          }
        }
      }
    };

    if (doc.root.name === 'mxfile') {
      const diagrams = findChildElements(doc.root, 'diagram');
      const targetDiagram =
        diagrams.find((d, idx) => (d.attrs.id ?? `page-${idx + 1}`) === targetPageId) ??
        diagrams[0];
      if (targetDiagram) {
        updateModel(findChildElement(targetDiagram, 'mxGraphModel'));
      }
    } else if (doc.root.name === 'mxGraphModel') {
      updateModel(doc.root);
    }

    if (found) {
      this.pushUndo(`layer:${layerId}:${visible ? 'show' : 'hide'}`);
      this.redoStack.length = 0;
      this.xml = serializeXml(doc);
      this.revision += 1;
      this.rebuildSnapshot();
      this.saveToFileIfConfigured();
      this.emit('layer_visibility', {
        layerId,
        visible,
        pageId: targetPageId,
        revision: this.revision,
        xml: this.xml,
      });
    }

    return { found, revision: this.revision, xml: this.xml };
  }

  undo(): UndoRedoOutcome {
    const prev = this.undoStack.pop();
    if (!prev) {
      return {
        ok: false,
        revision: this.revision,
        xml: this.xml,
        snapshot: this.snapshot,
        canUndo: false,
        canRedo: this.canRedo(),
      };
    }

    this.redoStack.push({
      xml: this.xml,
      activePageId: this.activePageId,
      selectedIds: [...this.selectedIds],
      revision: this.revision,
      summary: 'undo',
    });

    this.xml = prev.xml;
    this.activePageId = prev.activePageId;
    this.selectedIds = [...prev.selectedIds];
    this.revision += 1;
    this.rebuildSnapshot();
    this.saveToFileIfConfigured();

    const outcome: UndoRedoOutcome = {
      ok: true,
      revision: this.revision,
      xml: this.xml,
      snapshot: this.snapshot,
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
    };
    this.emit('restore', outcome);
    return outcome;
  }

  redo(): UndoRedoOutcome {
    const next = this.redoStack.pop();
    if (!next) {
      return {
        ok: false,
        revision: this.revision,
        xml: this.xml,
        snapshot: this.snapshot,
        canUndo: this.canUndo(),
        canRedo: false,
      };
    }

    this.pushUndo('redo');
    this.xml = next.xml;
    this.activePageId = next.activePageId;
    this.selectedIds = [...next.selectedIds];
    this.revision += 1;
    this.rebuildSnapshot();
    this.saveToFileIfConfigured();

    const outcome: UndoRedoOutcome = {
      ok: true,
      revision: this.revision,
      xml: this.xml,
      snapshot: this.snapshot,
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
    };
    this.emit('restore', outcome);
    return outcome;
  }

  saveToFileIfConfigured(): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.lastWrittenXml = this.xml;
    fs.writeFileSync(this.filePath, this.xml, 'utf8');
  }

  saveAs(rawTargetPath: string, options: SaveAsOptions = {}): SaveAsResult {
    const trimmed = rawTargetPath.trim();
    if (!trimmed) {
      return { ok: false, filePath: '', error: '请输入目标文件路径' };
    }

    let expanded = trimmed;
    if (expanded === '~') {
      expanded = os.homedir();
    } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
      expanded = path.join(os.homedir(), expanded.slice(2));
    }

    const baseDir = this.filePath ? path.dirname(this.filePath) : process.cwd();
    let resolved = path.isAbsolute(expanded)
      ? path.normalize(expanded)
      : path.resolve(baseDir, expanded);

    const ext = path.extname(resolved).toLowerCase();
    if (!ext) {
      resolved = `${resolved}.drawio`;
    } else if (ext !== '.drawio' && ext !== '.xml') {
      return {
        ok: false,
        filePath: resolved,
        error: '仅支持保存为 .drawio 或 .xml 文件',
      };
    }

    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return {
        ok: false,
        filePath: resolved,
        error: '目标路径是一个目录，请指定文件名',
      };
    }

    const isSameAsCurrent = Boolean(this.filePath && path.resolve(this.filePath) === resolved);
    if (!options.overwrite && fs.existsSync(resolved) && !isSameAsCurrent) {
      return {
        ok: false,
        exists: true,
        filePath: resolved,
        error: '目标文件已存在，请确认覆盖或更换文件名',
      };
    }

    const xmlToWrite =
      options.xml && options.xml.trim().length > 0 ? options.xml : this.xml;
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = path.join(
      dir,
      `.qbotdraw-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.drawio`,
    );
    fs.writeFileSync(tmpPath, xmlToWrite, 'utf8');
    fs.renameSync(tmpPath, resolved);

    const switched = options.switchTarget !== false;
    const docTitle = path.basename(resolved);
    if (switched) {
      this.stopWatching();
      if (xmlToWrite !== this.xml) {
        this.xml = xmlToWrite;
        this.revision += 1;
      }
      this.filePath = resolved;
      this.docTitle = docTitle;
      this.lastWrittenXml = xmlToWrite;
      this.rebuildSnapshot();
      this.startWatching();
    }

    return {
      ok: true,
      filePath: resolved,
      docTitle,
      switched,
    };
  }

  reloadFromFile(): boolean {
    if (!this.filePath || !fs.existsSync(this.filePath)) return false;
    const content = fs.readFileSync(this.filePath, 'utf8').trim();
    // Compare trimmed on both sides: Draw.io's XML ends with a newline, so a
    // one-sided trim made the Bridge's own save look like an external edit and
    // reloaded every connected editor after each change.
    if (
      !content ||
      content === this.xml.trim() ||
      content === this.lastWrittenXml?.trim()
    ) {
      return false;
    }
    try {
      const parsed = parseMxGraphXml(content, {
        docId: this.docId,
        docTitle: this.docTitle,
        activePageId: this.activePageId,
        selectedIds: this.selectedIds,
        revision: this.revision + 1,
        decompress: decompressMxGraph,
      });
      this.pushUndo('file-reload');
      this.redoStack.length = 0;
      this.xml = content;
      this.revision += 1;
      this.snapshot = parsed;
      this.activePageId = parsed.activePageId;
      this.emit('file_reload', {
        xml: this.xml,
        snapshot: this.snapshot,
        revision: this.revision,
      });
      return true;
    } catch {
      return false;
    }
  }

  startWatching(): void {
    if (!this.filePath || this.watcher) return;
    const dir = path.dirname(this.filePath);
    const targetName = path.basename(this.filePath);
    if (!fs.existsSync(dir)) return;

    this.watcher = fs.watch(dir, (_eventType, filename) => {
      if (filename && filename !== targetName) return;
      if (this.watchTimer) clearTimeout(this.watchTimer);
      this.watchTimer = setTimeout(() => {
        this.reloadFromFile();
      }, 150);
    });
  }

  stopWatching(): void {
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = undefined;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = undefined;
    }
  }

  /**
   * Renders a lightweight, deterministic SVG preview directly from the
   * current CanvasSnapshot for headless `export_canvas_image` calls.
   */
  renderFallbackSvg(pageId?: string): string {
    return renderFallbackSvg(this.snapshot, pageId ?? this.activePageId);
  }
}
