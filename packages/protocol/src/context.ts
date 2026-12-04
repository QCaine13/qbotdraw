import { z } from 'zod';

/**
 * Shared Design Context exchanged bidirectionally between external MCP agents
 * (e.g., Gemini App, Claude Code, qbot) and QbotDraw's built-in chat &
 * Multi-Agent Review so every participant sees the same business goals,
 * constraints, agreed decisions, and review outcomes.
 *
 * Browser- and Node-compatible (zero Node built-ins).
 */

export const DesignContextEntryKindSchema = z.enum([
  'background',
  'decision',
  'constraint',
  'question',
  'review_summary',
  'note',
]);
export type DesignContextEntryKind = z.infer<typeof DesignContextEntryKindSchema>;

export const DesignContextScopeSchema = z.enum(['document', 'page']);
export type DesignContextScope = z.infer<typeof DesignContextScopeSchema>;

export const DesignContextEntrySchema = z.object({
  id: z.string().min(1),
  scope: DesignContextScopeSchema.default('document'),
  pageId: z.string().optional(),
  kind: DesignContextEntryKindSchema.default('note'),
  title: z.string().max(200).optional(),
  content: z.string().min(1).max(8000),
  source: z.string().min(1).default('user'),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type DesignContextEntry = z.infer<typeof DesignContextEntrySchema>;

export const DesignContextDocumentSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  documentBrief: z.string().max(12000).default(''),
  pageNotes: z.record(z.string(), z.string().max(8000)).default({}),
  entries: z.array(DesignContextEntrySchema).max(100).default([]),
  updatedAt: z.number().int().nonnegative().default(0),
  updatedBy: z.string().optional(),
});
export type DesignContextDocument = z.infer<typeof DesignContextDocumentSchema>;

export function createEmptyDesignContext(): DesignContextDocument {
  return {
    schemaVersion: '1.0',
    documentBrief: '',
    pageNotes: {},
    entries: [],
    updatedAt: 0,
  };
}

export interface FormatDesignContextOptions {
  pageId?: string;
  pageName?: string;
  maxEntries?: number;
  maxChars?: number;
}

/**
 * Formats the Shared Design Context for LLM prompts (built-in chat, parallel
 * review, page comparison, and MCP `get_design_context`). Returns `""` when
 * there is no document brief, no matching page note, and no matching entries.
 */
export function formatDesignContextForLlm(
  context: DesignContextDocument,
  options: FormatDesignContextOptions = {},
): string {
  const maxEntries = Math.max(1, options.maxEntries ?? 12);
  const maxChars = Math.max(200, options.maxChars ?? 8000);

  const brief = context.documentBrief.trim();
  const pageNote = options.pageId ? context.pageNotes[options.pageId]?.trim() : undefined;

  const filteredEntries = context.entries.filter(
    (entry) => entry.scope === 'document' || !options.pageId || entry.pageId === options.pageId,
  );

  if (!brief && !pageNote && filteredEntries.length === 0) {
    return '';
  }

  const lines: string[] = [
    '## Shared Design Context (Synced from External / User Discussions)',
    'Respect these stated goals, constraints, and agreed decisions before suggesting changes or raising review issues.',
  ];

  if (brief) {
    lines.push('', '### Document Brief', brief);
  }

  if (pageNote) {
    const pageLabel = options.pageName
      ? `${options.pageName} (${options.pageId})`
      : options.pageId ?? 'Active Page';
    lines.push('', `### Page Notes (${pageLabel})`, pageNote);
  }

  if (filteredEntries.length > 0) {
    const recent = filteredEntries.slice(-maxEntries);
    lines.push('', '### Synced Context Entries');
    for (const entry of recent) {
      const pageSuffix =
        entry.scope === 'page' && entry.pageId ? ` · page=${entry.pageId}` : '';
      const header = `[${entry.kind} · ${entry.source}${pageSuffix}]`;
      const titlePart = entry.title?.trim() ? ` ${entry.title.trim()}:` : '';
      const cleanContent = entry.content.trim().replace(/\s+/g, ' ');
      lines.push(`- ${header}${titlePart} ${cleanContent}`);
    }
  }

  const text = lines.join('\n');
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 14).trimEnd()}\n...(truncated)`;
}
