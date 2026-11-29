import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  ChatThread,
  ChatThreadSchema,
  ChatThreadSummary,
  PersistedChatMessage,
} from '@qbotdraw/protocol';

const ThreadStoreFileSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  threads: z.array(ChatThreadSchema).default([]),
});

export interface ThreadStoreOptions {
  filePath?: string;
  persist?: boolean;
  maxThreads?: number;
}

const DEFAULT_THREAD_TITLE = '新对话';

function deriveTitleFromMessage(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return DEFAULT_THREAD_TITLE;
  return cleaned.length > 24 ? `${cleaned.slice(0, 23)}…` : cleaned;
}

export function resolveDefaultThreadStorePath(
  canvasFilePath?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const dataDir =
    env.QBOTDRAW_DATA_DIR?.trim() || path.join(env.HOME ?? os.homedir(), '.qbotdraw');
  const key = canvasFilePath ? path.resolve(canvasFilePath) : 'default-workbench';
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(dataDir, 'threads', `${hash}.json`);
}

/**
 * Lightweight file-backed persistence for Workbench chat threads (`0700` dir, `0600` file).
 */
export class ThreadStore {
  private readonly filePath?: string;
  private readonly persist: boolean;
  private readonly maxThreads: number;
  private readonly threads = new Map<string, ChatThread>();

  constructor(options: ThreadStoreOptions = {}) {
    this.persist = options.persist ?? Boolean(options.filePath);
    this.filePath = options.filePath ? path.resolve(options.filePath) : undefined;
    this.maxThreads = Math.max(1, options.maxThreads ?? 50);

    if (this.persist && this.filePath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = ThreadStoreFileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      for (const thread of parsed.data.threads) {
        this.threads.set(thread.id, thread);
      }
    } catch {
      // Ignore corrupt or unreadable store file rather than crashing Bridge startup.
    }
  }

  private saveToDisk(): void {
    if (!this.persist || !this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ordered = Array.from(this.threads.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    const payload = JSON.stringify(
      {
        schemaVersion: '1.0',
        threads: ordered.slice(0, this.maxThreads),
      },
      null,
      2,
    );
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }

  private pruneOldestIfNeeded(): void {
    if (this.threads.size <= this.maxThreads) return;
    const ordered = Array.from(this.threads.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    const keep = new Set(ordered.slice(0, this.maxThreads).map((t) => t.id));
    for (const id of this.threads.keys()) {
      if (!keep.has(id)) {
        this.threads.delete(id);
      }
    }
  }

  listSummaries(): ChatThreadSummary[] {
    return Array.from(this.threads.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => ({
        id: t.id,
        title: t.title,
        messageCount: t.messages.length,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      }));
  }

  getThread(id: string): ChatThread | undefined {
    const t = this.threads.get(id);
    if (!t) return undefined;
    return { ...t, messages: [...t.messages] };
  }

  getLatestThread(): ChatThread | undefined {
    const latest = Array.from(this.threads.values()).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return latest ? { ...latest, messages: [...latest.messages] } : undefined;
  }

  createThread(title?: string): ChatThread {
    const now = Date.now();
    const id = `thread-${crypto.randomUUID().slice(0, 8)}`;
    const thread: ChatThread = {
      id,
      title: title?.trim() || DEFAULT_THREAD_TITLE,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    this.threads.set(id, thread);
    this.pruneOldestIfNeeded();
    this.saveToDisk();
    return { ...thread, messages: [] };
  }

  deleteThread(id: string): boolean {
    const deleted = this.threads.delete(id);
    if (deleted) {
      this.saveToDisk();
    }
    return deleted;
  }

  appendMessage(threadId: string | undefined, message: PersistedChatMessage): ChatThread {
    let target = threadId ? this.threads.get(threadId) : undefined;
    const now = message.timestamp || Date.now();

    if (!target) {
      const id = threadId?.trim() || `thread-${crypto.randomUUID().slice(0, 8)}`;
      target = {
        id,
        title:
          message.role === 'user' ? deriveTitleFromMessage(message.text) : DEFAULT_THREAD_TITLE,
        createdAt: now,
        updatedAt: now,
        messages: [],
      };
      this.threads.set(id, target);
    }

    if (target.title === DEFAULT_THREAD_TITLE && message.role === 'user') {
      target.title = deriveTitleFromMessage(message.text);
    }

    target.messages.push(message);
    target.updatedAt = Math.max(target.updatedAt, now);
    this.pruneOldestIfNeeded();
    this.saveToDisk();
    return { ...target, messages: [...target.messages] };
  }
}
