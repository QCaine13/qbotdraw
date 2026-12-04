import crypto from 'node:crypto';
import { z } from 'zod';
import {
  CanvasSnapshot,
  ChatHistoryItem,
  ContextMode,
  DetectedAction,
  DryRunStep,
  EDGE_KIND_CATALOG,
  extractSelectionContext,
  formatHumanOpinionLines,
  formatSnapshotForLlm,
  GraphPatch,
  GraphPatchSchema,
  HITL_NODE_CATALOG,
  HITL_ZONE_CATALOG,
  HUMAN_OPINIONS_LEGEND,
  ReviewSeveritySchema,
  SelectionContext,
} from '@qbotdraw/protocol';
import type { QbotdrawSettings } from '@qbotdraw/protocol';

const COMPARE_INTENT_REGEX = /(对比|比较|差异|优劣|权衡|方案\s*[abAB2]|基础版|另一个页面|哪个好|compare|diff|vs)/i;

const UnifiedProposeActionSchema = z.object({
  action: z.literal('propose_patch'),
  summary: z.string().optional(),
  explanation: z.string().optional(),
  patch: GraphPatchSchema,
});

const UnifiedReviewActionSchema = z.object({
  action: z.literal('review_notes'),
  summary: z.string().optional(),
  notes: z
    .array(
      z.object({
        targetId: z.string().min(1).optional(),
        severity: ReviewSeveritySchema.default('suggestion').optional(),
        title: z.string().optional(),
        body: z.string().min(1),
      }),
    )
    .min(1),
});

const UnifiedCompareActionSchema = z.object({
  action: z.literal('compare_pages'),
  summary: z.string().optional(),
  clonePageName: z.string().min(1).optional(),
});

const UnifiedDryRunActionSchema = z.object({
  action: z.literal('dry_run'),
  summary: z.string().optional(),
  steps: z
    .array(
      z.object({
        title: z.string().min(1),
        explanation: z.string().min(1),
        nodeIds: z.array(z.string()).default([]),
        edgeIds: z.array(z.string()).default([]),
        pageId: z.string().optional(),
        color: z.string().optional(),
      }),
    )
    .min(1),
});

/**
 * User-supplied diagram conventions appended to every AI turn
 * (`settings.systemPromptAppendix`). Empty when unset.
 */
export function buildSettingsPromptAppendix(settings?: QbotdrawSettings): string {
  const appendix = settings?.systemPromptAppendix?.trim();
  if (!appendix) return '';
  return `## User Diagram Conventions\nApply these conventions within the request and its output rules.\n${appendix}`;
}

/**
 * Concise HITL Logic Node & Edge Guide: the 12 HITL `nodeKind`s, the 8 semantic
 * `edgeKind`s, plus the user's custom node/edge presets and the active theme.
 * Injected into every AI turn so proposals use real semantic kinds.
 */
export function buildHitlLogicGuide(settings?: QbotdrawSettings): string {
  const nodeLines = HITL_NODE_CATALOG.map(
    (entry) => `- \`${entry.kind}\` — ${entry.name} / ${entry.nameZh}: ${entry.description}`,
  ).join('\n');
  const zoneLines = HITL_ZONE_CATALOG.map(
    (entry) => `- \`${entry.kind}\` — ${entry.name} / ${entry.nameZh}: ${entry.description}`,
  ).join('\n');
  const edgeLines = EDGE_KIND_CATALOG.map(
    (entry) => `- \`${entry.edgeKind}\` — ${entry.name} / ${entry.nameZh}: ${entry.description}`,
  ).join('\n');

  const sections = [
    '## HITL Logic Node & Edge Guide\n' +
      'Use these exact `kind` values on `add_node` / `update_node` and `edgeKind` values on `add_edge` / `update_edge`. ' +
      'Prefer them over generic kinds whenever a node or edge has a human/AI/agent/tool meaning.\n' +
      `### nodeKind (12)\n${nodeLines}\n` +
      `### zoneKind (4, swimlanes & autonomy boundaries on add_node)\n${zoneLines}\n` +
      `### edgeKind (8)\n${edgeLines}`,
  ];

  if (settings?.diagramTheme) {
    sections.push(`### Active Diagram Theme\n\`${settings.diagramTheme}\` (omit themeId to inherit it).`);
  }

  if (settings?.customNodePresets && settings.customNodePresets.length > 0) {
    const lines = settings.customNodePresets
      .map(({ kind, label, category }) => `- ${JSON.stringify({ kind, label, category })}`)
      .join('\n');
    sections.push(`### Custom Node Presets (reference data)\n${lines}`);
  }

  if (settings?.customEdgePresets && settings.customEdgePresets.length > 0) {
    const lines = settings.customEdgePresets
      .map(({ edgeKind, label }) => `- ${JSON.stringify({ edgeKind, label })}`)
      .join('\n');
    sections.push(`### Custom Edge Presets (reference data)\n${lines}`);
  }

  return sections.join('\n\n');
}

export interface UnifiedTurnPromptResult {
  promptText: string;
  activePageId: string;
  selectionContext?: SelectionContext;
}

export interface UnifiedParsedOutcome {
  text: string;
  detectedAction: DetectedAction;
  patch?: GraphPatch;
  dryRunSteps?: DryRunStep[];
}

function slugifyAgent(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'agent'
  );
}

const UNIFIED_AUTO_INSTRUCTIONS = `You are a senior software architect collaborating directly with the user on a live Draw.io diagram in qbotdraw.
Based on the user's message, conversation history, and canvas context, automatically choose ONE best response mode:

1. **Discussion / Q&A / Exploration (Default when user is asking, clarifying, or brainstorming)**:
   - Reply directly in clear, concise natural language (Chinese if the user writes in Chinese). Do NOT output any action block and do NOT modify the canvas.

2. **Modify or Add to Diagram (When user asks to draw, add, split, connect, redesign, or apply suggestions on the diagram)**:
   - Write a brief human explanation first, then append ONE fenced block \`\`\`qbotdraw-action ... \`\`\` containing JSON:
   {
     "action": "propose_patch",
     "summary": "short Chinese summary of the draft purpose",
     "patch": {
       "schemaVersion": "1.0",
       "patchId": "patch-<short-id>",
       "author": "<agent>",
       "summary": "<same short summary>",
       "mode": "draft",
         "ops": [
           // Allowed ops: add_node, update_node, delete_node, add_edge, update_edge, delete_edge, add_page
           // NEVER emit raw Draw.io XML. Only reference real IDs or IDs created earlier in ops.
         ]
       }
     }
   - **Background Partitions / Zones**: When drawing shaded zone or partition blocks around existing nodes, use \`kind: "group"\` (or \`"container"\`) with \`"zOrder": "back"\` and a light/translucent fill (e.g. pastel \`fillColor\` or \`fillOpacity=30\`, optionally \`pointerEvents=0\`) so they stay behind nodes and edges. Regular elements (\`service\`, \`database\`, \`generic\`, \`note\`, etc.) remain on top by default; use \`"zOrder": "back" | "front"\` on \`add_node\` / \`update_node\` when explicit stacking order is needed.

3. **Architecture Risk Review (When user asks to review, audit, find bugs/SPOFs, or annotate risks directly on the diagram)**:
   - Write a concise summary in prose, then append ONE \`\`\`qbotdraw-action ... \`\`\` block:
   {
     "action": "review_notes",
     "summary": "overall review summary",
     "notes": [
       { "targetId": "<existing node id>", "severity": "info|suggestion|warning|blocker", "title": "...", "body": "..." }
     ]
   }

4. **Multi-Page Comparison or New Option Tab (When user compares two pages/versions or asks to create an alternative Option B page)**:
   - Write the Markdown comparison table & trade-off recommendation directly in prose. If the user explicitly asks to clone/create a new comparison tab, also append:
   { "action": "compare_pages", "summary": "...", "clonePageName": "<new tab name>" }

5. **Step-by-Step Walkthrough / Dry-Run (When user asks to trace, simulate, or walk through a request/failure scenario step by step)**:
   - Explain the trace clearly in prose, then append ONE \`\`\`qbotdraw-action ... \`\`\` block using real nodeIds and edgeIds from the canvas:
   {
     "action": "dry_run",
     "summary": "walkthrough summary",
     "steps": [
       { "title": "Step title", "explanation": "What happens here", "nodeIds": ["<id>"], "edgeIds": ["<id>"] }
     ]
   }

Important: Output at most ONE \`\`\`qbotdraw-action ... \`\`\` block at the very end when a diagram action is actually needed; otherwise reply purely in prose.

Human Annotations:
- Any nodes marked \`HUMAN_OPINION\` or \`tags=[human_opinion]\` (listed under \`### Human Opinions / User Annotations\` or \`## Human Opinions Pinned on This Page\`) represent explicit feedback/questions pinned by the human user directly onto the canvas (often with a draggable arrow pointing at a specific target node). Always recognize, address, and respect these user opinions carefully when answering or proposing diagram changes.
- Each item carries \`state=\`. Only \`state=draft\` and \`state=feedback\` items are waiting for you (\`feedback\` means an agent already replied — see \`agent_reply\` — and the human may have followed up). Items with \`state=resolved\`, \`state=proposed\` (a draft proposal is awaiting the human's accept/reject) or \`state=sending\` (another agent turn is handling it) are context only: do NOT redo or re-propose them.
- Never create, delete or restyle human annotation cards yourself; the Bridge updates their state after your turn.`;

export function buildUnifiedTurnPrompt(options: {
  snapshot: CanvasSnapshot;
  pageId?: string;
  selectedIds?: string[];
  contextMode: ContextMode;
  prompt: string;
  history?: ChatHistoryItem[];
  agentLabel?: string;
  /** Active user settings (theme, custom presets, prompt appendix). */
  settings?: QbotdrawSettings;
  /** Shared Design Context formatted Markdown section (from external/user discussions). */
  designContextText?: string;
}): UnifiedTurnPromptResult {
  const activePageId = options.pageId ?? options.snapshot.activePageId;
  const selectionContext =
    options.selectedIds && options.selectedIds.length > 0
      ? extractSelectionContext(options.snapshot, options.selectedIds, {
          pageId: activePageId,
          hops: 1,
          includeReviewNotes: true,
        })
      : undefined;

  const activeDiagramSummary =
    options.contextMode === 'selection' && selectionContext && selectionContext.primaryNodes.length > 0
      ? selectionContext.summary
      : formatSnapshotForLlm(options.snapshot, {
          pageId: activePageId,
          allPages: options.contextMode === 'full',
        });

  const sections: string[] = [UNIFIED_AUTO_INSTRUCTIONS];

  if (options.settings) {
    sections.push(buildHitlLogicGuide(options.settings));
    const appendix = buildSettingsPromptAppendix(options.settings);
    if (appendix) sections.push(appendix);
  }

  if (options.designContextText?.trim()) {
    sections.push(options.designContextText.trim());
  }

  sections.push(`## Active Page Context (${activePageId})\n${activeDiagramSummary}`);

  if (options.contextMode === 'selection' && selectionContext && selectionContext.primaryNodes.length > 0) {
    const activePage =
      options.snapshot.pages.find((p) => p.id === activePageId) ?? options.snapshot.pages[0];
    if (activePage) {
      const lines = formatHumanOpinionLines(options.snapshot, { pageId: activePage.id });
      if (lines.length > 0) {
        sections.push(
          `## Human Opinions Pinned on This Page\n${HUMAN_OPINIONS_LEGEND}\n${lines.join('\n')}`,
        );
      }
    }
  }

  if (options.snapshot.pages.length > 1) {
    const pageIndex = options.snapshot.pages
      .map(
        (p) =>
          `- ${p.id === activePageId ? '[ACTIVE] ' : ''}"${p.name}" (id=${p.id}, ${p.nodes.length} nodes, ${p.edges.length} edges)`,
      )
      .join('\n');
    sections.push(`## Document Pages\n${pageIndex}`);

    if (options.contextMode !== 'full' && COMPARE_INTENT_REGEX.test(options.prompt)) {
      const otherPages = options.snapshot.pages
        .filter((p) => p.id !== activePageId)
        .slice(0, 3)
        .map((p) => formatSnapshotForLlm(options.snapshot, { pageId: p.id }))
        .join('\n\n');
      if (otherPages) {
        sections.push(`## Other Pages for Comparison\n${otherPages}`);
      }
    }
  }

  if (options.history && options.history.length > 0) {
    const recent = options.history
      .slice(-6)
      .map((item) => `${item.role === 'user' ? 'User' : 'Assistant'}: ${item.text.slice(0, 600)}`)
      .join('\n');
    sections.push(`## Recent Conversation\n${recent}`);
  }

  sections.push(`## User Message\n${options.prompt}`);
  return {
    promptText: sections.join('\n\n'),
    activePageId,
    selectionContext,
  };
}

export function extractJsonFromText(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fenced / balanced block extraction
  }

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // keep trying
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      // ignore
    }
  }

  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    } catch {
      // ignore
    }
  }

  return undefined;
}

function extractActionPayload(rawText: string): { prose: string; payload?: unknown } {
  const actionFenceRe = /```(?:qbotdraw-action|json)\s*([\s\S]*?)```/i;
  const match = actionFenceRe.exec(rawText);
  if (match) {
    const candidate = match[1]?.trim();
    if (candidate) {
      try {
        const parsed = JSON.parse(candidate) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && ('action' in parsed || 'patch' in parsed)) {
          const prose = (
            rawText.slice(0, match.index) + rawText.slice(match.index + match[0].length)
          ).trim();
          return { prose, payload: parsed };
        }
      } catch {
        // Ignore malformed fenced JSON and treat as plain prose
      }
    }
  }

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const rawJson = extractJsonFromText(trimmed);
    if (rawJson && typeof rawJson === 'object' && ('action' in (rawJson as object) || 'patch' in (rawJson as object))) {
      return { prose: '', payload: rawJson };
    }
  }

  return { prose: rawText.trim() };
}

export function parseUnifiedActionResponse(
  rawText: string,
  agentLabel: string,
  activePageId: string,
  fallbackTargetId?: string,
  settings?: QbotdrawSettings,
): UnifiedParsedOutcome {
  const { prose, payload } = extractActionPayload(rawText);
  if (!payload || typeof payload !== 'object') {
    return {
      text: prose || rawText.trim(),
      detectedAction: 'answer',
    };
  }

  const propose = UnifiedProposeActionSchema.safeParse(payload);
  if (propose.success) {
    const summary =
      propose.data.summary ?? propose.data.patch.summary ?? propose.data.explanation;
    const proposalId = propose.data.patch.patchId || `prop-${crypto.randomUUID().slice(0, 6)}`;
    const patch: GraphPatch = {
      ...propose.data.patch,
      // Proposals inherit the user's selected diagram theme when the model omitted one.
      ...(propose.data.patch.themeId === undefined && settings?.diagramTheme
        ? { themeId: settings.diagramTheme }
        : {}),
      author: propose.data.patch.author ?? agentLabel,
      summary: summary ?? propose.data.patch.summary,
      mode: 'draft',
      ops: propose.data.patch.ops.map((op) => {
        if (op.op === 'add_node' || op.op === 'add_edge') {
          return {
            ...op,
            proposal: true,
            proposalId: op.proposalId ?? proposalId,
            agent: op.agent ?? agentLabel,
            metadata: {
              ...op.metadata,
              status: 'draft',
              proposal_id: op.metadata?.proposal_id ?? op.proposalId ?? proposalId,
              proposal_summary: op.metadata?.proposal_summary ?? summary,
              agent: op.metadata?.agent ?? agentLabel,
            },
          };
        }
        return op;
      }),
    };
    return {
      text: prose || propose.data.explanation || summary || '已生成画布修改草稿。',
      detectedAction: 'propose_patch',
      patch,
    };
  }

  const review = UnifiedReviewActionSchema.safeParse(payload);
  if (review.success) {
    const slug = slugifyAgent(agentLabel);
    const patch: GraphPatch = GraphPatchSchema.parse({
      schemaVersion: '1.0',
      patchId: `review-${slug}-${crypto.randomUUID().slice(0, 6)}`,
      author: agentLabel,
      summary: review.data.summary ?? `${agentLabel} 架构评审`,
      mode: 'direct',
      ops: review.data.notes.map((n) => ({
        op: 'add_review_note',
        pageId: activePageId,
        targetId: n.targetId ?? fallbackTargetId,
        agent: agentLabel,
        severity: n.severity ?? 'suggestion',
        title: n.title,
        body: n.body,
        layerName: `Review: ${agentLabel}`,
      })),
    });
    return {
      text: prose || review.data.summary || `已添加 ${review.data.notes.length} 条评审批注。`,
      detectedAction: 'review_notes',
      patch,
    };
  }

  const compare = UnifiedCompareActionSchema.safeParse(payload);
  if (compare.success) {
    let patch: GraphPatch | undefined;
    if (compare.data.clonePageName) {
      patch = GraphPatchSchema.parse({
        schemaVersion: '1.0',
        patchId: `cmp-${crypto.randomUUID().slice(0, 6)}`,
        author: agentLabel,
        summary: compare.data.summary ?? `新建对比方案页：${compare.data.clonePageName}`,
        mode: 'direct',
        ops: [
          {
            op: 'add_page',
            name: compare.data.clonePageName,
            cloneFromPageId: activePageId,
          },
        ],
      });
    }
    return {
      text: prose || compare.data.summary || '已完成多方案对比。',
      detectedAction: 'compare_pages',
      ...(patch ? { patch } : {}),
    };
  }

  const dryRun = UnifiedDryRunActionSchema.safeParse(payload);
  if (dryRun.success) {
    const totalSteps = dryRun.data.steps.length;
    const steps: DryRunStep[] = dryRun.data.steps.map((s, idx) => ({
      stepIndex: idx,
      totalSteps,
      title: s.title,
      explanation: s.explanation,
      nodeIds: s.nodeIds,
      edgeIds: s.edgeIds,
      pageId: s.pageId ?? activePageId,
      color: s.color ?? '#f59e0b',
    }));
    return {
      text: prose || dryRun.data.summary || `已生成 ${totalSteps} 步流程推演，点击上方播放器可逐步查看。`,
      detectedAction: 'dry_run',
      dryRunSteps: steps,
    };
  }

  return {
    text: prose || rawText.trim(),
    detectedAction: 'answer',
  };
}
