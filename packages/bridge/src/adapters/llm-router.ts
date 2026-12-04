import crypto from 'node:crypto';
import { z } from 'zod';
import {
  AgentTarget,
  CanvasSnapshot,
  ChatActionMode,
  ContextMode,
  DryRunStep,
  DryRunStepSchema,
  extractSelectionContext,
  formatSnapshotForLlm,
  GraphPatch,
  GraphPatchSchema,
  ProviderInfo,
  ReviewProgressEvent,
  ReviewSeveritySchema,
  SelectionContext,
} from '@qbotdraw/protocol';
import type { QbotdrawSettings } from '@qbotdraw/protocol';
import { sanitizeErrorMessage } from '../config.js';
import { buildHitlLogicGuide, buildSettingsPromptAppendix, extractJsonFromText } from './unified-action.js';

export { extractJsonFromText } from './unified-action.js';

export type LlmApiKind = 'openai' | 'anthropic';

export interface LlmVendorProfile {
  vendor: string;
  label: string;
  apiKind: LlmApiKind;
  apiKey?: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
}

export interface LlmRouterOptions {
  env?: Record<string, string | undefined>;
  profiles?: Record<string, Partial<LlmVendorProfile>>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface LlmChatRequest {
  target: AgentTarget;
  prompt: string;
  mode: ChatActionMode;
  contextMode: ContextMode;
  snapshot: CanvasSnapshot;
  pageId?: string;
  selectedIds?: string[];
  onDelta?: (delta: string) => void;
  /** Active user settings (theme, custom presets, prompt appendix). */
  settings?: QbotdrawSettings;
  /** Shared Design Context formatted Markdown section (from external/user discussions). */
  designContextText?: string;
}

export interface LlmChatResult {
  text: string;
  agent: string;
  model?: string;
  patch?: GraphPatch;
  dryRunSteps?: DryRunStep[];
  selectionContext?: SelectionContext;
  fallbackUsed?: boolean;
}

export interface ParallelReviewItemResult {
  target: AgentTarget;
  agent: string;
  status: 'done' | 'error';
  summary?: string;
  patch?: GraphPatch;
  noteCount: number;
  layerId?: string;
  error?: string;
}

export interface ComparePagesRequest {
  target: AgentTarget;
  snapshot: CanvasSnapshot;
  pageIdA: string;
  pageIdB: string;
  criteria?: string;
  designContextText?: string;
  onDelta?: (delta: string) => void;
}

const ReviewNoteDraftSchema = z.object({
  targetId: z.string().min(1).optional(),
  severity: ReviewSeveritySchema.default('suggestion').optional(),
  title: z.string().optional(),
  body: z.string().min(1),
});

const ReviewResponseSchema = z.object({
  summary: z.string().optional(),
  notes: z.array(ReviewNoteDraftSchema).min(1),
});

const ProposeResponseSchema = z.object({
  explanation: z.string().optional(),
  summary: z.string().optional(),
  patch: GraphPatchSchema,
});

const RawDryRunStepSchema = z.object({
  stepIndex: z.number().int().nonnegative().optional(),
  totalSteps: z.number().int().positive().optional(),
  title: z.string().min(1),
  explanation: z.string().min(1),
  nodeIds: z.array(z.string()).default([]),
  edgeIds: z.array(z.string()).default([]),
  pageId: z.string().optional(),
  color: z.string().optional(),
});

const DryRunResponseSchema = z.object({
  summary: z.string().optional(),
  steps: z.array(RawDryRunStepSchema).min(1),
});

const VENDOR_ALIASES: Record<string, string> = {
  chatgpt: 'openai',
  gpt: 'openai',
  claude: 'anthropic',
  moonshot: 'kimi',
  zhipu: 'glm',
};

function cleanEnv(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function slugifyAgent(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'agent'
  );
}

const GRAPH_PATCH_INSTRUCTIONS = `You MUST reply with a single JSON object (no markdown outside JSON) matching:
{
  "explanation": "short summary of your proposed changes",
  "patch": {
    "schemaVersion": "1.0",
    "patchId": "patch-<short-id>",
    "author": "<your agent name>",
    "summary": "<one line summary>",
    "mode": "draft",
    "ops": [
      // Allowed ops:
      // { "op": "add_node", "id": "n-cache", "label": "Redis Cache", "kind": "database|service|queue|actor|decision|note|group|process|generic", "nearNodeId": "<existing-id>", "direction": "right|down|left|up", "zOrder": "back|front", "proposal": true, "proposalId": "prop-1", "metadata": { "status": "draft", "spec": "...", "code_ref": "..." } }
      // { "op": "update_node", "id": "<existing-id>", "label": "...", "zOrder": "back|front", "metadata": { ... } }
      // { "op": "delete_node", "id": "<existing-id>" }
      // { "op": "add_edge", "source": "<id>", "target": "<id>", "label": "...", "proposal": true, "proposalId": "prop-1" }
      // { "op": "update_edge", "id": "<id>", "label": "..." }
      // { "op": "delete_edge", "id": "<id>" }
      // { "op": "add_review_note", "targetId": "<optional-node-id>", "agent": "<agent>", "severity": "info|suggestion|warning|blocker", "title": "...", "body": "..." }
      // { "op": "add_page", "name": "Option B", "cloneFromPageId": "<optional-page-id>" }
    ]
  }
}
For background partitions/zones grouping existing nodes, set "kind": "group" and "zOrder": "back" with a light/translucent fill (e.g. pastel fillColor or fillOpacity=30) so they do not cover nodes/edges.
NEVER emit raw Draw.io XML. Only emit GraphPatch JSON.`;

const REVIEW_INSTRUCTIONS = `You are reviewing a Draw.io architecture diagram. Reply with a single JSON object:
{
  "summary": "concise overall review summary",
  "notes": [
    {
      "targetId": "<existing node id from diagram if applicable>",
      "severity": "info" | "suggestion" | "warning" | "blocker",
      "title": "short critique title",
      "body": "actionable feedback"
    }
  ]
}
If a "Shared Design Context" or "Recent In-App Discussion" section is provided, align your review with its stated business goals, constraints, and agreed decisions — do not contradict explicitly decided premises without strong justification.
Only reference node IDs that exist in the diagram context.`;

const DRY_RUN_INSTRUCTIONS = `Simulate an execution walkthrough on the Draw.io diagram. Reply with a single JSON object:
{
  "summary": "short walkthrough outcome",
  "steps": [
    {
      "title": "Step title",
      "explanation": "What happens at this step",
      "nodeIds": ["<existing-node-id>"],
      "edgeIds": ["<existing-edge-id>"]
    }
  ]
}
Only reference real nodeIds and edgeIds from the diagram context.`;

function joinPromptSections(sections: Array<string | undefined | null>): string {
  return sections.filter((section): section is string => Boolean(section && section.trim())).join('\n\n');
}

/**
 * System prompt for explicit `propose` turns: patch DSL instructions + the HITL
 * node/edge guide + the user's custom presets and prompt appendix.
 */
export function buildPatchPrompt(settings?: QbotdrawSettings): string {
  return joinPromptSections([
    GRAPH_PATCH_INSTRUCTIONS,
    buildHitlLogicGuide(settings),
    buildSettingsPromptAppendix(settings),
  ]);
}

/** System prompt for explicit `review` turns (same HITL/settings injection). */
export function buildReviewPrompt(settings?: QbotdrawSettings): string {
  return joinPromptSections([
    REVIEW_INSTRUCTIONS,
    buildHitlLogicGuide(settings),
    buildSettingsPromptAppendix(settings),
  ]);
}

/** System prompt for explicit `dry_run` turns. */
export function buildDryRunPrompt(settings?: QbotdrawSettings): string {
  return joinPromptSections([DRY_RUN_INSTRUCTIONS, buildSettingsPromptAppendix(settings)]);
}

/** Extra context appended to prompts for adapters that take no system prompt. */
export function buildSettingsPromptAddendum(settings?: QbotdrawSettings): string {
  return joinPromptSections([buildHitlLogicGuide(settings), buildSettingsPromptAppendix(settings)]);
}

export function parsePatchOrFallback(
  rawText: string,
  agentLabel: string,
  pageId: string,
  fallbackTargetId?: string,
  settings?: QbotdrawSettings,
): { text: string; patch: GraphPatch; fallbackUsed: boolean } {
  const parsedJson = extractJsonFromText(rawText);
  const patchId = `patch-${crypto.randomUUID().slice(0, 8)}`;
  const themeFallback = settings ? { themeId: settings.diagramTheme } : {};

  if (parsedJson !== undefined) {
    const wrapped = ProposeResponseSchema.safeParse(parsedJson);
    if (wrapped.success) {
      const patch: GraphPatch = {
        ...wrapped.data.patch,
        ...(wrapped.data.patch.themeId === undefined ? themeFallback : {}),
        author: wrapped.data.patch.author ?? agentLabel,
        mode: 'draft',
      };
      return {
        text: wrapped.data.explanation ?? wrapped.data.summary ?? patch.summary ?? 'Proposed draft patch.',
        patch,
        fallbackUsed: false,
      };
    }

    const direct = GraphPatchSchema.safeParse(parsedJson);
    if (direct.success) {
      const patch: GraphPatch = {
        ...direct.data,
        ...(direct.data.themeId === undefined ? themeFallback : {}),
        author: direct.data.author ?? agentLabel,
        mode: 'draft',
      };
      return {
        text: patch.summary ?? 'Proposed draft patch.',
        patch,
        fallbackUsed: false,
      };
    }
  }

  // Graceful fallback: convert prose/malformed response into a non-destructive review note
  const body = rawText.trim().slice(0, 600) || 'No structured patch returned.';
  const fallbackPatch = GraphPatchSchema.parse({
    schemaVersion: '1.0',
    patchId,
    author: agentLabel,
    summary: `Review note from ${agentLabel}`,
    mode: 'draft',
    ops: [
      {
        op: 'add_review_note',
        pageId,
        targetId: fallbackTargetId,
        agent: agentLabel,
        severity: 'suggestion',
        title: 'AI Proposal Note',
        body,
      },
    ],
  });

  return {
    text: rawText.trim(),
    patch: fallbackPatch,
    fallbackUsed: true,
  };
}

export function parseReviewOrFallback(
  rawText: string,
  agentLabel: string,
  pageId: string,
  fallbackTargetId?: string,
): { summary: string; patch: GraphPatch; noteCount: number; layerId: string } {
  const parsedJson = extractJsonFromText(rawText);
  const layerId = `layer-review-${slugifyAgent(agentLabel)}`;
  const layerName = `review:${slugifyAgent(agentLabel)}`;
  const patchId = `review-${slugifyAgent(agentLabel)}-${crypto.randomUUID().slice(0, 6)}`;

  if (parsedJson !== undefined) {
    const structured = ReviewResponseSchema.safeParse(parsedJson);
    if (structured.success) {
      const ops = structured.data.notes.map((n) => ({
        op: 'add_review_note' as const,
        pageId,
        targetId: n.targetId ?? fallbackTargetId,
        agent: agentLabel,
        severity: n.severity ?? ('suggestion' as const),
        title: n.title,
        body: n.body,
        layerName,
      }));
      const patch = GraphPatchSchema.parse({
        schemaVersion: '1.0',
        patchId,
        author: agentLabel,
        summary: structured.data.summary ?? `Review from ${agentLabel}`,
        mode: 'draft',
        ops,
      });
      return {
        summary: structured.data.summary ?? `${ops.length} review note(s) from ${agentLabel}`,
        patch,
        noteCount: ops.length,
        layerId,
      };
    }

    const directPatch = GraphPatchSchema.safeParse(parsedJson);
    if (directPatch.success) {
      const reviewOps = directPatch.data.ops.filter((op) => op.op === 'add_review_note');
      if (reviewOps.length > 0) {
        const sanitizedOps = reviewOps.map((op) => ({
          ...op,
          pageId: op.pageId ?? pageId,
          agent: agentLabel,
          layerName: op.layerName ?? layerName,
        }));
        const patch = GraphPatchSchema.parse({
          ...directPatch.data,
          author: agentLabel,
          ops: sanitizedOps,
        });
        return {
          summary: patch.summary ?? `${sanitizedOps.length} review note(s) from ${agentLabel}`,
          patch,
          noteCount: sanitizedOps.length,
          layerId,
        };
      }
    }
  }

  const body = rawText.trim().slice(0, 600) || 'No critique returned.';
  const patch = GraphPatchSchema.parse({
    schemaVersion: '1.0',
    patchId,
    author: agentLabel,
    summary: `Review note from ${agentLabel}`,
    mode: 'draft',
    ops: [
      {
        op: 'add_review_note',
        pageId,
        targetId: fallbackTargetId,
        agent: agentLabel,
        severity: 'suggestion',
        title: `${agentLabel} Review`,
        body,
        layerName,
      },
    ],
  });
  return {
    summary: body.slice(0, 140),
    patch,
    noteCount: 1,
    layerId,
  };
}

export function parseDryRunSteps(rawText: string, defaultPageId: string): {
  summary: string;
  steps: DryRunStep[];
} {
  const parsedJson = extractJsonFromText(rawText);
  if (parsedJson !== undefined) {
    const objParsed = DryRunResponseSchema.safeParse(parsedJson);
    if (objParsed.success) {
      const total = objParsed.data.steps.length;
      const steps = objParsed.data.steps.map((s, idx) =>
        DryRunStepSchema.parse({
          ...s,
          stepIndex: s.stepIndex ?? idx,
          totalSteps: s.totalSteps ?? total,
          pageId: s.pageId ?? defaultPageId,
        }),
      );
      return {
        summary: objParsed.data.summary ?? `Dry-run completed with ${steps.length} steps.`,
        steps,
      };
    }

    const arrParsed = z.array(RawDryRunStepSchema).min(1).safeParse(parsedJson);
    if (arrParsed.success) {
      const total = arrParsed.data.length;
      const steps = arrParsed.data.map((s, idx) =>
        DryRunStepSchema.parse({
          ...s,
          stepIndex: s.stepIndex ?? idx,
          totalSteps: s.totalSteps ?? total,
          pageId: s.pageId ?? defaultPageId,
        }),
      );
      return {
        summary: `Dry-run completed with ${steps.length} steps.`,
        steps,
      };
    }
  }

  return {
    summary: rawText.trim() || 'Dry-run produced no structured steps.',
    steps: [
      DryRunStepSchema.parse({
        stepIndex: 0,
        totalSteps: 1,
        title: 'Walkthrough Summary',
        explanation: rawText.trim().slice(0, 600) || 'No steps generated.',
        nodeIds: [],
        edgeIds: [],
        pageId: defaultPageId,
      }),
    ],
  };
}

export class LlmRouter {
  private readonly profiles: Map<string, LlmVendorProfile>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: LlmRouterOptions = {}) {
    const env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;

    const openaiModel = cleanEnv(env.OPENAI_MODEL) ?? 'gpt-4.1';
    const anthropicModel = cleanEnv(env.ANTHROPIC_MODEL) ?? 'claude-sonnet-4-5';
    const deepseekModel = cleanEnv(env.DEEPSEEK_MODEL) ?? 'deepseek-chat';
    const kimiModel = cleanEnv(env.KIMI_MODEL) ?? 'kimi-k2-0905-preview';
    const glmModel = cleanEnv(env.GLM_MODEL) ?? 'glm-4.5';

    const defaults: LlmVendorProfile[] = [
      {
        vendor: 'openai',
        label: 'ChatGPT',
        apiKind: 'openai',
        apiKey: cleanEnv(env.OPENAI_API_KEY),
        baseUrl: (cleanEnv(env.OPENAI_BASE_URL) ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
        defaultModel: openaiModel,
        models: Array.from(new Set([openaiModel, 'gpt-4.1', 'gpt-4o'])),
      },
      {
        vendor: 'anthropic',
        label: 'Claude',
        apiKind: 'anthropic',
        apiKey: cleanEnv(env.ANTHROPIC_API_KEY),
        baseUrl: (cleanEnv(env.ANTHROPIC_BASE_URL) ?? 'https://api.anthropic.com').replace(
          /\/+$/,
          '',
        ),
        defaultModel: anthropicModel,
        models: Array.from(new Set([anthropicModel, 'claude-sonnet-4-5', 'claude-opus-4-1'])),
      },
      {
        vendor: 'deepseek',
        label: 'DeepSeek',
        apiKind: 'openai',
        apiKey: cleanEnv(env.DEEPSEEK_API_KEY),
        baseUrl: (cleanEnv(env.DEEPSEEK_BASE_URL) ?? 'https://api.deepseek.com/v1').replace(
          /\/+$/,
          '',
        ),
        defaultModel: deepseekModel,
        models: Array.from(new Set([deepseekModel, 'deepseek-chat', 'deepseek-reasoner'])),
      },
      {
        vendor: 'kimi',
        label: 'Kimi',
        apiKind: 'openai',
        apiKey: cleanEnv(env.KIMI_API_KEY),
        baseUrl: (cleanEnv(env.KIMI_BASE_URL) ?? 'https://api.moonshot.cn/v1').replace(/\/+$/, ''),
        defaultModel: kimiModel,
        models: Array.from(new Set([kimiModel, 'kimi-k2-0905-preview', 'moonshot-v1-8k'])),
      },
      {
        vendor: 'glm',
        label: 'GLM',
        apiKind: 'openai',
        apiKey: cleanEnv(env.GLM_API_KEY),
        baseUrl: (cleanEnv(env.GLM_BASE_URL) ?? 'https://open.bigmodel.cn/api/paas/v4').replace(
          /\/+$/,
          '',
        ),
        defaultModel: glmModel,
        models: Array.from(new Set([glmModel, 'glm-4.5', 'glm-4-plus'])),
      },
    ];

    this.profiles = new Map();
    for (const profile of defaults) {
      const override = options.profiles?.[profile.vendor];
      this.profiles.set(profile.vendor, override ? { ...profile, ...override } : profile);
    }
    if (options.profiles) {
      for (const [vendor, override] of Object.entries(options.profiles)) {
        if (!this.profiles.has(vendor) && override.baseUrl && override.defaultModel) {
          this.profiles.set(vendor, {
            vendor,
            label: override.label ?? vendor,
            apiKind: override.apiKind ?? 'openai',
            apiKey: override.apiKey,
            baseUrl: override.baseUrl.replace(/\/+$/, ''),
            defaultModel: override.defaultModel,
            models: override.models ?? [override.defaultModel],
          });
        }
      }
    }
  }

  getSecrets(): string[] {
    const keys: string[] = [];
    for (const p of this.profiles.values()) {
      if (p.apiKey) keys.push(p.apiKey);
    }
    return keys;
  }

  listProviders(): ProviderInfo[] {
    return Array.from(this.profiles.values()).map((profile) => ({
      id: `llm:${profile.vendor}`,
      provider: 'llm',
      label: profile.label,
      vendor: profile.vendor,
      models: [...profile.models],
      available: Boolean(profile.apiKey),
      reason: profile.apiKey ? undefined : `Set ${profile.vendor.toUpperCase()}_API_KEY to enable`,
    }));
  }

  resolveProfile(vendorInput?: string): LlmVendorProfile {
    const normalized = (vendorInput ?? 'openai').toLowerCase().trim();
    const mapped = VENDOR_ALIASES[normalized] ?? normalized;
    const profile = this.profiles.get(mapped);
    if (!profile) {
      throw new Error(`Unknown LLM vendor "${vendorInput ?? ''}"`);
    }
    if (!profile.apiKey) {
      throw new Error(`LLM vendor "${profile.vendor}" is not configured (missing API key)`);
    }
    return profile;
  }

  async completeText(
    profile: LlmVendorProfile,
    model: string,
    systemPrompt: string,
    userPrompt: string,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      if (profile.apiKind === 'anthropic') {
        const endpoint = profile.baseUrl.endsWith('/v1/messages')
          ? profile.baseUrl
          : profile.baseUrl.endsWith('/v1')
            ? `${profile.baseUrl}/messages`
            : `${profile.baseUrl}/v1/messages`;

        const res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': profile.apiKey!,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: 4096,
            system: systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(
            sanitizeErrorMessage(
              `Anthropic API error (${res.status}): ${body.slice(0, 300)}`,
              this.getSecrets(),
            ),
          );
        }

        const data = (await res.json()) as {
          content?: Array<{ type?: string; text?: string }>;
        };
        const text = (data.content ?? [])
          .filter((block) => block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text!)
          .join('');
        return text;
      }

      // OpenAI-compatible Chat Completions
      const endpoint = profile.baseUrl.endsWith('/chat/completions')
        ? profile.baseUrl
        : `${profile.baseUrl}/chat/completions`;

      const res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${profile.apiKey!}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(
          sanitizeErrorMessage(
            `LLM API error (${profile.vendor}, ${res.status}): ${body.slice(0, 300)}`,
            this.getSecrets(),
          ),
        );
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      return data.choices?.[0]?.message?.content ?? '';
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, this.getSecrets()));
    } finally {
      clearTimeout(timer);
    }
  }

  private buildDiagramContext(
    snapshot: CanvasSnapshot,
    contextMode: ContextMode,
    pageId?: string,
    selectedIds?: string[],
  ): { contextText: string; selectionContext?: SelectionContext; activePageId: string } {
    const activePageId = pageId ?? snapshot.activePageId;
    const effectiveSelectedIds = selectedIds ?? snapshot.selectedIds;

    if (contextMode === 'selection' && effectiveSelectedIds.length > 0) {
      const sel = extractSelectionContext(snapshot, effectiveSelectedIds, {
        pageId: activePageId,
      });
      return {
        contextText: sel.summary,
        selectionContext: sel,
        activePageId: sel.pageId,
      };
    }

    const fullText = formatSnapshotForLlm(snapshot, {
      pageId: activePageId,
      allPages: contextMode === 'full',
    });
    const sel =
      effectiveSelectedIds.length > 0
        ? extractSelectionContext(snapshot, effectiveSelectedIds, { pageId: activePageId })
        : undefined;

    return {
      contextText: sel ? `${fullText}\n\n${sel.summary}` : fullText,
      selectionContext: sel,
      activePageId,
    };
  }

  async completeRawPrompt(
    target: AgentTarget,
    userPrompt: string,
    onDelta?: (delta: string) => void,
    systemPrompt = 'You are a senior software architect collaborating on a live Draw.io diagram via qbotdraw.',
  ): Promise<{ text: string; agent: string; model: string }> {
    const profile = this.resolveProfile(target.vendor);
    const model = target.model ?? profile.defaultModel;
    const agentLabel = target.label ?? profile.label;
    const text = await this.completeText(profile, model, systemPrompt, userPrompt);
    if (text && onDelta) onDelta(text);
    return { text, agent: agentLabel, model };
  }

  async runChat(req: LlmChatRequest): Promise<LlmChatResult> {
    const profile = this.resolveProfile(req.target.vendor);
    const model = req.target.model ?? profile.defaultModel;
    const agentLabel = req.target.label ?? profile.label;

    const { contextText, selectionContext, activePageId } = this.buildDiagramContext(
      req.snapshot,
      req.contextMode,
      req.pageId,
      req.selectedIds,
    );

    const fallbackTargetId = selectionContext?.selectedNodeIds[0];

    let systemPrompt =
      'You are a senior software architect collaborating on a live Draw.io diagram via qbotdraw.';
    if (req.mode === 'propose') {
      systemPrompt = `${systemPrompt}\n\n${buildPatchPrompt(req.settings)}`;
    } else if (req.mode === 'review') {
      systemPrompt = `${systemPrompt}\n\n${buildReviewPrompt(req.settings)}`;
    } else if (req.mode === 'dry_run') {
      systemPrompt = `${systemPrompt}\n\n${buildDryRunPrompt(req.settings)}`;
    } else {
      systemPrompt = joinPromptSections([systemPrompt, buildSettingsPromptAddendum(req.settings)]);
    }

    const designSection = req.designContextText?.trim() ? `${req.designContextText.trim()}\n\n` : '';
    const userPrompt = `${designSection}## Live Diagram Context\n${contextText}\n\n## User Request\n${req.prompt}`;
    const rawText = await this.completeText(profile, model, systemPrompt, userPrompt);

    if (rawText && req.onDelta) {
      req.onDelta(rawText);
    }

    if (req.mode === 'propose') {
      const parsed = parsePatchOrFallback(
        rawText,
        agentLabel,
        activePageId,
        fallbackTargetId,
        req.settings,
      );
      return {
        text: parsed.text,
        agent: agentLabel,
        model,
        patch: parsed.patch,
        selectionContext,
        fallbackUsed: parsed.fallbackUsed,
      };
    }

    if (req.mode === 'review') {
      const parsed = parseReviewOrFallback(rawText, agentLabel, activePageId, fallbackTargetId);
      return {
        text: parsed.summary,
        agent: agentLabel,
        model,
        patch: parsed.patch,
        selectionContext,
      };
    }

    if (req.mode === 'dry_run') {
      const parsed = parseDryRunSteps(rawText, activePageId);
      return {
        text: parsed.summary,
        agent: agentLabel,
        model,
        dryRunSteps: parsed.steps,
        selectionContext,
      };
    }

    return {
      text: rawText,
      agent: agentLabel,
      model,
      selectionContext,
    };
  }

  async runParallelReview(options: {
    requestId: string;
    targets: AgentTarget[];
    snapshot: CanvasSnapshot;
    contextMode: ContextMode;
    focusPrompt?: string;
    pageId?: string;
    selectedIds?: string[];
    /** Active user settings (theme, custom presets, prompt appendix). */
    settings?: QbotdrawSettings;
    /** Shared Design Context formatted Markdown section. */
    designContextText?: string;
    /** Recent in-app discussion summary Markdown section. */
    recentChatSummary?: string;
    onProgress?: (event: ReviewProgressEvent) => void;
    onResult?: (item: ParallelReviewItemResult) => void;
    runExternalTarget?: (
      target: AgentTarget,
      prompt: string,
      contextText: string,
    ) => Promise<string>;
  }): Promise<ParallelReviewItemResult[]> {
    const { contextText, selectionContext, activePageId } = this.buildDiagramContext(
      options.snapshot,
      options.contextMode,
      options.pageId,
      options.selectedIds,
    );
    const enrichedContext = [
      options.designContextText?.trim(),
      options.recentChatSummary?.trim(),
      contextText,
    ]
      .filter(Boolean)
      .join('\n\n');
    const fallbackTargetId = selectionContext?.selectedNodeIds[0];
    const focus =
      options.focusPrompt ??
      'Review this architecture for reliability, failure modes, security boundaries, and missing components.';

    for (const target of options.targets) {
      const label = target.label ?? target.vendor ?? target.botId ?? target.agentId ?? target.provider;
      options.onProgress?.({
        requestId: options.requestId,
        agent: label,
        status: 'queued',
      });
    }

    const settled = await Promise.allSettled(
      options.targets.map(async (target): Promise<ParallelReviewItemResult> => {
        const label =
          target.label ??
          (target.provider === 'llm'
            ? (this.profiles.get(VENDOR_ALIASES[target.vendor ?? ''] ?? target.vendor ?? '')
                ?.label ??
              target.vendor ??
              'LLM')
            : (target.botId ?? target.agentId ?? target.provider));

        options.onProgress?.({
          requestId: options.requestId,
          agent: label,
          status: 'running',
        });

        try {
          let rawText: string;
          if (target.provider === 'llm') {
            const profile = this.resolveProfile(target.vendor);
            const model = target.model ?? profile.defaultModel;
            const userPrompt = `## Live Diagram Context\n${enrichedContext}\n\n## Review Focus\n${focus}`;
            rawText = await this.completeText(
              profile,
              model,
              buildReviewPrompt(options.settings),
              userPrompt,
            );
          } else if (options.runExternalTarget) {
            rawText = await options.runExternalTarget(
              target,
              `${focus}\n\n${buildReviewPrompt(options.settings)}`,
              enrichedContext,
            );
          } else {
            throw new Error(`No runner available for provider "${target.provider}"`);
          }

          const parsed = parseReviewOrFallback(rawText, label, activePageId, fallbackTargetId);
          const doneResult: ParallelReviewItemResult = {
            target,
            agent: label,
            status: 'done',
            summary: parsed.summary,
            patch: parsed.patch,
            noteCount: parsed.noteCount,
            layerId: parsed.layerId,
          };
          options.onResult?.(doneResult);
          options.onProgress?.({
            requestId: options.requestId,
            agent: label,
            status: 'done',
            layerId: parsed.layerId,
            noteCount: parsed.noteCount,
            summary: parsed.summary,
          });
          return doneResult;
        } catch (err) {
          const message = sanitizeErrorMessage(err, this.getSecrets());
          options.onProgress?.({
            requestId: options.requestId,
            agent: label,
            status: 'error',
            error: message,
          });
          return {
            target,
            agent: label,
            status: 'error',
            noteCount: 0,
            error: message,
          };
        }
      }),
    );

    return settled.map((item, idx) => {
      if (item.status === 'fulfilled') return item.value;
      const target = options.targets[idx]!;
      return {
        target,
        agent: target.label ?? target.vendor ?? target.provider,
        status: 'error',
        noteCount: 0,
        error: sanitizeErrorMessage(item.reason, this.getSecrets()),
      };
    });
  }

  async comparePages(req: ComparePagesRequest): Promise<{ text: string; agent: string }> {
    const profile = this.resolveProfile(req.target.vendor);
    const model = req.target.model ?? profile.defaultModel;
    const agentLabel = req.target.label ?? profile.label;

    const summaryA = formatSnapshotForLlm(req.snapshot, { pageId: req.pageIdA });
    const summaryB = formatSnapshotForLlm(req.snapshot, { pageId: req.pageIdB });

    const systemPrompt =
      'You are comparing two architecture diagram options (Page A vs Page B). Produce a clear Markdown trade-off table covering latency, failure isolation, complexity, and a concrete recommendation.';
    const designSection = req.designContextText?.trim() ? `${req.designContextText.trim()}\n\n` : '';
    const userPrompt = `${designSection}## Option A\n${summaryA}\n\n## Option B\n${summaryB}\n\n## Evaluation Criteria\n${req.criteria ?? 'Latency, reliability, operational complexity, and maintainability.'}`;

    const text = await this.completeText(profile, model, systemPrompt, userPrompt);
    if (text && req.onDelta) req.onDelta(text);
    return { text, agent: agentLabel };
  }
}
