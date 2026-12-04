import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createEmptyDesignContext,
  DesignContextDocument,
  DesignContextDocumentSchema,
  DesignContextEntry,
  DesignContextEntryKind,
  DesignContextScope,
  formatDesignContextForLlm,
  FormatDesignContextOptions,
} from '@qbotdraw/protocol';
import { z } from 'zod';

const ContextStoreFileSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  context: DesignContextDocumentSchema,
});

export interface ContextStoreOptions {
  filePath?: string;
  persist?: boolean;
  maxEntries?: number;
}

export interface SyncFromAgentInput {
  source?: string;
  documentBrief?: string;
  pageId?: string;
  pageNote?: string;
  entry?: {
    kind?: DesignContextEntryKind;
    scope?: DesignContextScope;
    title?: string;
    content: string;
  };
  replaceEntries?: boolean;
}

export interface UpdateContextInput {
  documentBrief?: string;
  pageNotes?: Record<string, string>;
  entries?: DesignContextEntry[];
  updatedBy?: string;
}

export function resolveDefaultContextStorePath(
  canvasFilePath?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const dataDir =
    env.QBOTDRAW_DATA_DIR?.trim() || path.join(env.HOME ?? os.homedir(), '.qbotdraw');
  const key = canvasFilePath ? path.resolve(canvasFilePath) : 'default-workbench';
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(dataDir, 'context', `${hash}.json`);
}

/**
 * Lightweight file-backed persistence for Shared Design Context (`0700` dir, `0600` file).
 * Synchronizes background/goals/decisions between external MCP agents and QbotDraw.
 */
export class ContextStore extends EventEmitter {
  private readonly filePath?: string;
  private readonly persist: boolean;
  private readonly maxEntries: number;
  private context: DesignContextDocument = createEmptyDesignContext();

  constructor(options: ContextStoreOptions = {}) {
    super();
    this.persist = options.persist ?? Boolean(options.filePath);
    this.filePath = options.filePath ? path.resolve(options.filePath) : undefined;
    this.maxEntries = Math.max(1, Math.min(100, options.maxEntries ?? 100));

    if (this.persist && this.filePath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = ContextStoreFileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      this.context = parsed.data.context;
    } catch {
      // Ignore corrupt or unreadable store file rather than crashing Bridge startup.
    }
  }

  private saveToDisk(): void {
    if (!this.persist || !this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify(
      {
        schemaVersion: '1.0',
        context: this.context,
      },
      null,
      2,
    );
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }

  private commit(updated: DesignContextDocument): DesignContextDocument {
    this.context = DesignContextDocumentSchema.parse({
      ...updated,
      entries: updated.entries.slice(-this.maxEntries),
    });
    this.saveToDisk();
    const cloned = structuredClone(this.context);
    this.emit('updated', cloned);
    return cloned;
  }

  getContext(): DesignContextDocument {
    return structuredClone(this.context);
  }

  updateContext(input: UpdateContextInput): DesignContextDocument {
    const next: DesignContextDocument = structuredClone(this.context);
    if (input.documentBrief !== undefined) {
      next.documentBrief = input.documentBrief;
    }
    if (input.pageNotes !== undefined) {
      const cleaned: Record<string, string> = {};
      for (const [pageId, note] of Object.entries(input.pageNotes)) {
        if (note.trim().length > 0) {
          cleaned[pageId] = note;
        }
      }
      next.pageNotes = cleaned;
    }
    if (input.entries !== undefined) {
      next.entries = input.entries.slice(-this.maxEntries);
    }
    next.updatedAt = Date.now();
    next.updatedBy = input.updatedBy?.trim() || 'user';
    return this.commit(next);
  }

  syncFromAgent(input: SyncFromAgentInput): {
    context: DesignContextDocument;
    addedEntry?: DesignContextEntry;
  } {
    const now = Date.now();
    const source = input.source?.trim() || 'external-agent';
    const next: DesignContextDocument = structuredClone(this.context);

    if (input.documentBrief !== undefined) {
      next.documentBrief = input.documentBrief;
    }

    if (input.pageNote !== undefined && input.pageId) {
      const trimmed = input.pageNote.trim();
      if (trimmed.length === 0) {
        delete next.pageNotes[input.pageId];
      } else {
        next.pageNotes[input.pageId] = input.pageNote;
      }
    }

    if (input.replaceEntries) {
      next.entries = [];
    }

    let addedEntry: DesignContextEntry | undefined;
    if (input.entry) {
      const scope: DesignContextScope = input.entry.scope ?? (input.pageId ? 'page' : 'document');
      const pageId = scope === 'page' ? input.pageId : undefined;
      addedEntry = {
        id: `ctx-${crypto.randomUUID().slice(0, 8)}`,
        scope,
        ...(pageId ? { pageId } : {}),
        kind: input.entry.kind ?? 'note',
        ...(input.entry.title?.trim() ? { title: input.entry.title.trim() } : {}),
        content: input.entry.content.trim(),
        source,
        createdAt: now,
        updatedAt: now,
      };
      next.entries.push(addedEntry);
      if (next.entries.length > this.maxEntries) {
        next.entries = next.entries.slice(-this.maxEntries);
      }
    }

    next.updatedAt = now;
    next.updatedBy = source;
    const saved = this.commit(next);
    return {
      context: saved,
      ...(addedEntry ? { addedEntry: structuredClone(addedEntry) } : {}),
    };
  }

  upsertReviewSummary(params: {
    pageId: string;
    pageName?: string;
    summary: string;
    source?: string;
  }): DesignContextEntry {
    const now = Date.now();
    const source = params.source?.trim() || '多Agent评审';
    const next: DesignContextDocument = structuredClone(this.context);
    next.entries = next.entries.filter(
      (entry) => !(entry.kind === 'review_summary' && entry.pageId === params.pageId),
    );
    const title = params.pageName ? `多Agent评审汇总 · ${params.pageName}` : '多Agent评审汇总';
    const added: DesignContextEntry = {
      id: `ctx-${crypto.randomUUID().slice(0, 8)}`,
      scope: 'page',
      pageId: params.pageId,
      kind: 'review_summary',
      title,
      content: params.summary.trim().slice(0, 7800),
      source,
      createdAt: now,
      updatedAt: now,
    };
    next.entries.push(added);
    if (next.entries.length > this.maxEntries) {
      next.entries = next.entries.slice(-this.maxEntries);
    }
    next.updatedAt = now;
    next.updatedBy = source;
    this.commit(next);
    return structuredClone(added);
  }

  deleteEntry(id: string): boolean {
    const next: DesignContextDocument = structuredClone(this.context);
    const filtered = next.entries.filter((entry) => entry.id !== id);
    if (filtered.length === next.entries.length) {
      return false;
    }
    next.entries = filtered;
    next.updatedAt = Date.now();
    this.commit(next);
    return true;
  }

  clearContext(): DesignContextDocument {
    return this.commit({
      ...createEmptyDesignContext(),
      updatedAt: Date.now(),
      updatedBy: 'user',
    });
  }

  formatForLlm(options: FormatDesignContextOptions = {}): string {
    return formatDesignContextForLlm(this.context, options);
  }
}
