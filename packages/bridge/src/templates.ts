/**
 * Built-in HITL / Agentic diagram templates and the user template store.
 *
 * Templates are pure `GraphPatch` operation lists (never raw mxGraph XML), so
 * applying one is deterministic, theme-aware, and non-destructive.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DiagramTemplateSchema } from '@qbotdraw/protocol';
import type { DiagramTemplate, GraphPatchOp, NodeMetadata } from '@qbotdraw/protocol';

export interface TemplateNodeSpec {
  id: string;
  kind: string;
  label: string;
  x: number;
  y: number;
  metadata: NodeMetadata;
}

export interface TemplateEdgeSpec {
  source: string;
  target: string;
  edgeKind: string;
  label: string;
  waypoints?: Array<{ x: number; y: number }>;
}

function node(spec: TemplateNodeSpec): GraphPatchOp {
  return {
    op: 'add_node',
    id: spec.id,
    kind: spec.kind,
    label: spec.label,
    position: { x: spec.x, y: spec.y },
    metadata: spec.metadata,
  };
}

function edge(spec: TemplateEdgeSpec): GraphPatchOp {
  return {
    op: 'add_edge',
    id: `${spec.source}-to-${spec.target}`,
    source: spec.source,
    target: spec.target,
    edgeKind: spec.edgeKind,
    label: spec.label,
    ...(spec.waypoints ? { waypoints: spec.waypoints } : {}),
  };
}

function buildTemplate(input: {
  id: string;
  name: string;
  category: string;
  description: string;
  themeId: DiagramTemplate['themeId'];
  nodes: TemplateNodeSpec[];
  edges: TemplateEdgeSpec[];
}): DiagramTemplate {
  return DiagramTemplateSchema.parse({
    id: input.id,
    name: input.name,
    category: input.category,
    description: input.description,
    builtIn: true,
    themeId: input.themeId,
    ops: [...input.nodes.map(node), ...input.edges.map(edge)],
  });
}

/** Every built-in card is 200x64; these bands leave at least 36px between rows. */
const COLUMN_GAP = 260;
const MAIN_Y = 120;
const UPPER_BRANCH_Y = 20;
const LOWER_BRANCH_Y = 240;
const AUDIT_Y = 300;

function metadata(
  actor_role: NonNullable<NodeMetadata['actor_role']>,
  hitl_policy: NonNullable<NodeMetadata['hitl_policy']>,
  trigger_type: string,
  fallback_action: string,
  sla: string,
): NodeMetadata {
  return { status: 'confirmed', actor_role, hitl_policy, trigger_type, fallback_action, sla };
}

// ---------------------------------------------------------------------------
// 1. 人机审批流 / HITL approval flow
// ---------------------------------------------------------------------------
const HITL_APPROVAL_FLOW = buildTemplate({
  id: 'hitl-approval-flow',
  name: '人机审批流',
  category: 'HITL',
  description: 'AI 起草、护栏校验、人工审批门放行或驳回后回环修正，最终产出交付物。',
  themeId: 'product-flow',
  nodes: [
    { id: 'approval-trigger', kind: 'trigger', label: '事件触发器', x: 40, y: MAIN_Y, metadata: metadata('system', 'auto', 'business_event', 'Queue the event and alert the flow owner', '30s') },
    { id: 'approval-agent', kind: 'ai_agent', label: 'AI Agent 起草方案', x: 40 + COLUMN_GAP, y: MAIN_Y, metadata: metadata('ai', 'auto', 'event_received', 'Return a draft with uncertainty and request review', '2m') },
    { id: 'approval-guardrail', kind: 'guardrail', label: '安全护栏 / 策略校验', x: 40 + COLUMN_GAP * 2, y: MAIN_Y, metadata: metadata('system', 'auto', 'draft_submitted', 'Block delivery and escalate to the approval gate', '30s') },
    { id: 'approval-gate', kind: 'approval_gate', label: '人工审批门', x: 40 + COLUMN_GAP * 3, y: MAIN_Y, metadata: metadata('human', 'approve_required', 'policy_check_passed', 'Pause delivery and escalate to the on-call approver', '15m') },
    { id: 'approval-artifact', kind: 'artifact_card', label: '交付产物卡', x: 40 + COLUMN_GAP * 4, y: MAIN_Y, metadata: metadata('hybrid', 'confirm', 'approval_passed', 'Return the artifact to the approval gate', '5m') },
    { id: 'approval-feedback', kind: 'feedback_loop', label: '反馈修正回路', x: 40 + COLUMN_GAP * 4, y: LOWER_BRANCH_Y, metadata: metadata('human', 'confirm', 'approval_rejected', 'Escalate unresolved feedback to the flow owner', '30m') },
  ],
  edges: [
    { source: 'approval-trigger', target: 'approval-agent', edgeKind: 'async_event', label: '事件触发' },
    { source: 'approval-agent', target: 'approval-guardrail', edgeKind: 'sync_call', label: '提交草案' },
    { source: 'approval-guardrail', target: 'approval-gate', edgeKind: 'sync_call', label: '策略校验通过' },
    { source: 'approval-gate', target: 'approval-artifact', edgeKind: 'approval_pass', label: '审批通过' },
    { source: 'approval-gate', target: 'approval-feedback', edgeKind: 'approval_reject', label: '审批驳回' },
    {
      source: 'approval-feedback',
      target: 'approval-agent',
      edgeKind: 'human_command',
      label: '修正后重试',
      waypoints: [
        { x: 1180, y: 380 },
        { x: 400, y: 380 },
      ],
    },
  ],
});

// ---------------------------------------------------------------------------
// 2. 多 Agent 协同编排 / multi-agent swarm
// ---------------------------------------------------------------------------
const MULTI_AGENT_SWARM = buildTemplate({
  id: 'multi-agent-swarm',
  name: '多 Agent 协同编排',
  category: 'HITL',
  description: '人类下达目标，Agent 团队并行调用 MCP 工具与共享记忆，汇总后交接并交付。',
  themeId: 'blueprint',
  nodes: [
    { id: 'swarm-human', kind: 'human_actor', label: '人类用户', x: 40, y: MAIN_Y, metadata: metadata('human', 'confirm', 'manual_goal', 'Clarify the goal or cancel the run', '5m') },
    { id: 'swarm-team', kind: 'agent_team', label: 'Agent Team', x: 40 + COLUMN_GAP, y: MAIN_Y, metadata: metadata('ai', 'auto', 'human_goal', 'Escalate conflicting or incomplete agent results', '3m') },
    { id: 'swarm-mcp', kind: 'mcp_tool', label: 'MCP Tool', x: 40 + COLUMN_GAP * 2, y: UPPER_BRANCH_Y, metadata: metadata('system', 'auto', 'delegated_tool_call', 'Return a structured error to the human handoff', '60s') },
    { id: 'swarm-memory', kind: 'memory_store', label: 'Memory Store', x: 40 + COLUMN_GAP * 2, y: LOWER_BRANCH_Y, metadata: metadata('system', 'auto', 'context_requested', 'Continue without cached context and flag the gap', '5s') },
    { id: 'swarm-handoff', kind: 'handoff', label: '人机交接 / 升级', x: 40 + COLUMN_GAP * 3, y: MAIN_Y, metadata: metadata('human', 'escalate', 'low_confidence_or_conflict', 'Pause delivery and assign an on-call operator', '10m') },
    { id: 'swarm-artifact', kind: 'artifact_card', label: '交付产物卡', x: 40 + COLUMN_GAP * 4, y: MAIN_Y, metadata: metadata('hybrid', 'confirm', 'handoff_approved', 'Return the artifact to the human handoff', '5m') },
  ],
  edges: [
    { source: 'swarm-human', target: 'swarm-team', edgeKind: 'human_command', label: '下达目标' },
    { source: 'swarm-team', target: 'swarm-mcp', edgeKind: 'sync_call', label: '并行工具调用' },
    { source: 'swarm-team', target: 'swarm-memory', edgeKind: 'context_read', label: '读写共享记忆' },
    { source: 'swarm-team', target: 'swarm-handoff', edgeKind: 'ai_stream', label: '流式汇报' },
    { source: 'swarm-mcp', target: 'swarm-handoff', edgeKind: 'async_event', label: '结构化结果' },
    { source: 'swarm-memory', target: 'swarm-handoff', edgeKind: 'context_read', label: '上下文注入' },
    { source: 'swarm-handoff', target: 'swarm-artifact', edgeKind: 'approval_pass', label: '人工确认交付' },
  ],
});

// ---------------------------------------------------------------------------
// 3. AI Copilot 交互闭环 / copilot interaction loop
// ---------------------------------------------------------------------------
const COPILOT_INTERACTION_LOOP = buildTemplate({
  id: 'copilot-interaction-loop',
  name: 'AI Copilot 交互闭环',
  category: 'HITL',
  description: '人与 Copilot 多轮澄清、反馈修正，最后收敛为可交付产物。',
  themeId: 'product-flow',
  nodes: [
    { id: 'copilot-human', kind: 'human_actor', label: '人类用户', x: 40, y: MAIN_Y, metadata: metadata('human', 'confirm', 'manual_prompt', 'Rephrase the request or end the session', '5m') },
    { id: 'copilot-agent', kind: 'ai_agent', label: 'AI Agent', x: 40 + COLUMN_GAP, y: MAIN_Y, metadata: metadata('ai', 'auto', 'user_prompt', 'Ask for clarification instead of guessing', '45s') },
    { id: 'copilot-input', kind: 'human_input', label: '人工输入 / 澄清', x: 40 + COLUMN_GAP * 2, y: MAIN_Y, metadata: metadata('human', 'approve_required', 'clarification_needed', 'Escalate unanswered questions to the session owner', '10m') },
    { id: 'copilot-feedback', kind: 'feedback_loop', label: '反馈修正回路', x: 40 + COLUMN_GAP * 3, y: MAIN_Y, metadata: metadata('hybrid', 'confirm', 'human_feedback', 'Return to the user with unresolved differences', '2m') },
    { id: 'copilot-artifact', kind: 'artifact_card', label: '交付产物卡', x: 40 + COLUMN_GAP * 4, y: MAIN_Y, metadata: metadata('hybrid', 'confirm', 'feedback_resolved', 'Return the deliverable for another revision', '5m') },
  ],
  edges: [
    { source: 'copilot-human', target: 'copilot-agent', edgeKind: 'human_command', label: '提出需求' },
    { source: 'copilot-agent', target: 'copilot-input', edgeKind: 'ai_stream', label: '流式回答并追问' },
    { source: 'copilot-input', target: 'copilot-feedback', edgeKind: 'human_command', label: '确认或补充' },
    { source: 'copilot-feedback', target: 'copilot-artifact', edgeKind: 'sync_call', label: '生成最终交付' },
    {
      source: 'copilot-feedback',
      target: 'copilot-agent',
      edgeKind: 'human_command',
      label: '追加修正',
      waypoints: [
        { x: 920, y: 320 },
        { x: 400, y: 320 },
      ],
    },
  ],
});

// ---------------------------------------------------------------------------
// 4. MCP 安全工具网关 / MCP tool gateway
// ---------------------------------------------------------------------------
const MCP_TOOL_GATEWAY = buildTemplate({
  id: 'mcp-tool-gateway',
  name: 'MCP 安全工具网关',
  category: 'HITL',
  description: '触发器驱动 AI Agent，经安全护栏放行后调用 MCP 工具，失败或低置信度时升级人工接管。',
  themeId: 'blueprint',
  nodes: [
    { id: 'gateway-trigger', kind: 'trigger', label: '事件触发器', x: 40, y: MAIN_Y, metadata: metadata('system', 'auto', 'tool_request', 'Reject malformed requests and notify the caller', '15s') },
    { id: 'gateway-agent', kind: 'ai_agent', label: 'AI Agent', x: 40 + COLUMN_GAP, y: MAIN_Y, metadata: metadata('ai', 'auto', 'tool_request_received', 'Escalate uncertain tool intent to the operator', '45s') },
    { id: 'gateway-guardrail', kind: 'guardrail', label: '安全护栏 / 策略校验', x: 40 + COLUMN_GAP * 2, y: MAIN_Y, metadata: metadata('system', 'auto', 'tool_intent_submitted', 'Deny the call and escalate policy failures', '10s') },
    { id: 'gateway-mcp', kind: 'mcp_tool', label: 'MCP Tool', x: 40 + COLUMN_GAP * 3, y: MAIN_Y, metadata: metadata('system', 'auto', 'policy_passed', 'Return a structured failure and stop retries', '60s') },
    { id: 'gateway-human', kind: 'human_actor', label: '人类操作员', x: 40 + COLUMN_GAP * 4, y: MAIN_Y, metadata: metadata('human', 'escalate', 'tool_failure_or_low_confidence', 'Disable the tool and page the on-call owner', '5m') },
    { id: 'gateway-memory', kind: 'memory_store', label: 'Memory Store / 审计日志', x: 40 + COLUMN_GAP * 3, y: AUDIT_Y, metadata: metadata('system', 'auto', 'policy_or_tool_result', 'Fail closed when the audit record cannot be written', '5s') },
  ],
  edges: [
    { source: 'gateway-trigger', target: 'gateway-agent', edgeKind: 'async_event', label: '调用请求' },
    { source: 'gateway-agent', target: 'gateway-guardrail', edgeKind: 'sync_call', label: '工具调用意图' },
    { source: 'gateway-guardrail', target: 'gateway-mcp', edgeKind: 'sync_call', label: '策略放行' },
    { source: 'gateway-mcp', target: 'gateway-human', edgeKind: 'fallback_escalation', label: '失败 / 低置信度升级' },
    { source: 'gateway-guardrail', target: 'gateway-memory', edgeKind: 'context_read', label: '读取策略' },
    { source: 'gateway-mcp', target: 'gateway-memory', edgeKind: 'async_event', label: '写入审计' },
    {
      source: 'gateway-human',
      target: 'gateway-agent',
      edgeKind: 'human_command',
      label: '人工接管指令',
      waypoints: [
        { x: 1180, y: 440 },
        { x: 400, y: 440 },
      ],
    },
  ],
});

export const BUILT_IN_TEMPLATES: DiagramTemplate[] = [
  HITL_APPROVAL_FLOW,
  MULTI_AGENT_SWARM,
  COPILOT_INTERACTION_LOOP,
  MCP_TOOL_GATEWAY,
];

const BUILT_IN_TEMPLATE_IDS: ReadonlySet<string> = new Set(
  BUILT_IN_TEMPLATES.map((template) => template.id),
);

export class BuiltInTemplateError extends Error {
  readonly code = 'builtin_template' as const;
  constructor(message: string) {
    super(message);
    this.name = 'BuiltInTemplateError';
  }
}

export class InvalidTemplateError extends Error {
  readonly code = 'invalid_template' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTemplateError';
  }
}

export interface TemplateStoreOptions {
  /** Directory that holds the `templates/` folder (defaults to `$QBOTDRAW_DATA_DIR` or `<cwd>/.qbotdraw`). */
  dataDir?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Persist user templates as `<dataDir>/templates/*.json` (default `true`). */
  persist?: boolean;
}

function cleanEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveTemplateDataDir(options: TemplateStoreOptions = {}): string {
  if (options.dataDir) return path.resolve(options.dataDir);
  const envDir = cleanEnv((options.env ?? process.env).QBOTDRAW_DATA_DIR);
  if (envDir) return path.resolve(envDir);
  return path.join(path.resolve(options.cwd ?? process.cwd()), '.qbotdraw');
}

/** File-system safe stem for a template id (never contains a path separator). */
export function templateFileStem(id: string): string {
  return createHash('sha256').update(JSON.stringify(id)).digest('hex');
}

function cloneTemplate(template: DiagramTemplate): DiagramTemplate {
  return structuredClone(template);
}

export class TemplateStore {
  readonly dataDir: string;
  readonly templatesDir: string;
  readonly persist: boolean;
  private readonly userTemplates = new Map<string, DiagramTemplate>();
  private readonly templateFiles = new Map<string, string[]>();

  constructor(options: TemplateStoreOptions = {}) {
    this.dataDir = resolveTemplateDataDir(options);
    this.templatesDir = path.join(this.dataDir, 'templates');
    this.persist = options.persist !== false;
    if (this.persist) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.templatesDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
      try {
        const file = path.join(this.templatesDir, entry.name);
        const raw = fs.readFileSync(file, 'utf8');
        const parsedJson: unknown = JSON.parse(raw);
        const parsed = DiagramTemplateSchema.safeParse(parsedJson);
        if (!parsed.success) continue;
        const { id } = parsed.data;
        if (BUILT_IN_TEMPLATE_IDS.has(id)) continue;
        const files = this.templateFiles.get(id) ?? [];
        if (file === this.templateFilePath(id)) files.unshift(file);
        else files.push(file);
        this.templateFiles.set(id, files);
        if (files[0] === file) this.userTemplates.set(id, { ...parsed.data, builtIn: false });
      } catch {
        // Skip unreadable / malformed template files.
      }
    }
  }

  /** Built-in templates first, then the user's custom templates. */
  listTemplates(): DiagramTemplate[] {
    return [...BUILT_IN_TEMPLATES, ...this.userTemplates.values()].map(cloneTemplate);
  }

  getTemplate(id: string): DiagramTemplate | undefined {
    const found = this.userTemplates.get(id) ?? BUILT_IN_TEMPLATES.find((t) => t.id === id);
    return found ? cloneTemplate(found) : undefined;
  }

  isBuiltIn(id: string): boolean {
    return BUILT_IN_TEMPLATE_IDS.has(id);
  }

  /**
   * Validates and stores a custom template. Built-in ids are protected, so
   * saving over one throws `BuiltInTemplateError`; invalid input throws
   * `InvalidTemplateError`. An existing custom template with the same id is replaced.
   */
  saveTemplate(input: unknown): DiagramTemplate {
    const parsed = DiagramTemplateSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const detail = issue ? ` (${issue.path.join('.') || 'template'}: ${issue.message})` : '';
      throw new InvalidTemplateError(`Invalid diagram template${detail}`);
    }
    if (BUILT_IN_TEMPLATE_IDS.has(parsed.data.id)) {
      throw new BuiltInTemplateError(
        `Template id "${parsed.data.id}" is reserved by a built-in template`,
      );
    }
    if (!parsed.data.id.trim() || parsed.data.id === '.' || parsed.data.id === '..') {
      throw new InvalidTemplateError('Template id must be addressable in the template URL');
    }
    const template = cloneTemplate({ ...parsed.data, builtIn: false });
    if (this.persist) {
      this.writeTemplate(template);
    }
    this.userTemplates.set(template.id, template);
    return cloneTemplate(template);
  }

  /**
   * Deletes a custom template. Throws `BuiltInTemplateError` for built-in ids and
   * returns `false` when the id is unknown.
   */
  deleteTemplate(id: string): boolean {
    if (BUILT_IN_TEMPLATE_IDS.has(id)) {
      throw new BuiltInTemplateError(`Built-in template "${id}" cannot be deleted`);
    }
    if (!this.userTemplates.has(id)) return false;
    const files = this.templateFiles.get(id) ?? [];
    // Remove secondary copies first so a failed deletion retains the active file.
    for (const file of [...files].reverse()) {
      fs.rmSync(file, { force: true });
    }
    this.templateFiles.delete(id);
    this.userTemplates.delete(id);
    return true;
  }

  private templateFilePath(id: string): string {
    return path.join(this.templatesDir, `${templateFileStem(id)}.json`);
  }

  private writeTemplate(template: DiagramTemplate): void {
    fs.mkdirSync(this.templatesDir, { recursive: true });
    const files = this.templateFiles.get(template.id);
    const file = files?.[0] ?? this.templateFilePath(template.id);
    const tmpPath = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(template, null, 2)}\n`, { flag: 'wx' });
      fs.renameSync(tmpPath, file);
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
    if (!files) this.templateFiles.set(template.id, [file]);
  }
}
