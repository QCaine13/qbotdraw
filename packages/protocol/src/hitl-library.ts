import {
  HITL_ICON_SVGS,
  HITL_NODE_PALETTES,
  type HitlNodeCategory,
  type HitlNodeKind,
} from './hitl-icons.js';
import { getNodePreset, type DiagramThemeId, type HitlZoneKind } from './style.js';

export type HitlActorRole = 'human' | 'ai' | 'team' | 'tool' | 'system';
export type HitlPolicy = 'none' | 'optional' | 'required';

export interface HitlNodeCatalogEntry {
  kind: HitlNodeKind;
  name: string;
  nameZh: string;
  category: HitlNodeCategory;
  description: string;
  defaultActorRole: HitlActorRole;
  defaultHitlPolicy: HitlPolicy;
  iconSvg: string;
  accentColor: string;
  fillColor: string;
}

function catalogEntry(
  kind: HitlNodeKind,
  name: string,
  nameZh: string,
  category: HitlNodeCategory,
  description: string,
  defaultActorRole: HitlActorRole,
  defaultHitlPolicy: HitlPolicy,
): HitlNodeCatalogEntry {
  return {
    kind,
    name,
    nameZh,
    category,
    description,
    defaultActorRole,
    defaultHitlPolicy,
    iconSvg: HITL_ICON_SVGS[kind],
    accentColor: HITL_NODE_PALETTES[kind].accentColor,
    fillColor: HITL_NODE_PALETTES[kind].fillColor,
  };
}

export const HITL_NODE_CATALOG: HitlNodeCatalogEntry[] = [
  catalogEntry('human_actor', 'Human Actor', '人类用户', 'actor', 'A person who starts, guides, or completes part of the interaction.', 'human', 'none'),
  catalogEntry('ai_agent', 'AI Agent', 'AI 智能体', 'actor', 'An autonomous model-driven agent performing a task.', 'ai', 'none'),
  catalogEntry('agent_team', 'Agent Team', '多 Agent 协同', 'actor', 'Multiple agents coordinating through delegated work.', 'team', 'none'),
  catalogEntry('mcp_tool', 'MCP Tool', 'MCP / 工具调用', 'actor', 'An MCP or external tool invocation with a structured result.', 'tool', 'optional'),
  catalogEntry('approval_gate', 'Approval Gate', '人工审批门', 'gate', 'Execution pauses until a human approves or rejects the proposal.', 'human', 'required'),
  catalogEntry('human_input', 'Human Input', '人工输入/澄清', 'gate', 'A request for human clarification, data, or a decision.', 'human', 'required'),
  catalogEntry('handoff', 'Human Handoff', '人机交接/升级', 'gate', 'Control escalates between an AI agent and a human operator.', 'human', 'required'),
  catalogEntry('guardrail', 'Guardrail', '安全护栏/策略校验', 'gate', 'A policy or safety check that permits, blocks, or redirects execution.', 'system', 'required'),
  catalogEntry('feedback_loop', 'Feedback Loop', '反馈修正回路', 'loop', 'Human or automated feedback returns to revise an earlier step.', 'ai', 'optional'),
  catalogEntry('trigger', 'Event Trigger', '事件触发器', 'actor', 'An event, schedule, or signal that starts the interaction.', 'system', 'none'),
  catalogEntry('memory_store', 'Memory Store', '记忆/上下文库', 'actor', 'Persistent memory or contextual state read and written by agents.', 'system', 'none'),
  catalogEntry('artifact_card', 'Artifact Card', '交付产物卡', 'actor', 'A concrete deliverable produced by the interaction.', 'ai', 'none'),
];

export interface EdgeKindCatalogEntry {
  edgeKind: string;
  name: string;
  nameZh: string;
  description: string;
  accentColor: string;
  dashed: boolean;
}

export const EDGE_KIND_CATALOG: EdgeKindCatalogEntry[] = [
  { edgeKind: 'sync_call', name: 'Synchronous Call', nameZh: '同步调用', description: 'A request whose caller waits for the result.', accentColor: '#2563eb', dashed: false },
  { edgeKind: 'async_event', name: 'Asynchronous Event', nameZh: '异步事件', description: 'An event emitted without blocking the producer.', accentColor: '#7c3aed', dashed: true },
  { edgeKind: 'human_command', name: 'Human Command', nameZh: '人工指令', description: 'A command or instruction issued by a person.', accentColor: '#d97706', dashed: false },
  { edgeKind: 'ai_stream', name: 'AI Stream', nameZh: 'AI 流式输出', description: 'Incremental model output streamed to its consumer.', accentColor: '#6366f1', dashed: true },
  { edgeKind: 'approval_pass', name: 'Approval Passed', nameZh: '审批通过', description: 'The approved path through a human decision gate.', accentColor: '#16a34a', dashed: false },
  { edgeKind: 'approval_reject', name: 'Approval Rejected', nameZh: '审批驳回', description: 'The rejected path returning for revision or termination.', accentColor: '#e11d48', dashed: true },
  { edgeKind: 'fallback_escalation', name: 'Fallback Escalation', nameZh: '回退/升级', description: 'A fallback route that escalates after failure or low confidence.', accentColor: '#ea580c', dashed: true },
  { edgeKind: 'context_read', name: 'Context Read', nameZh: '上下文读取', description: 'A read of memory, files, or other interaction context.', accentColor: '#0284c7', dashed: true },
];

export interface HitlZoneCatalogEntry {
  kind: HitlZoneKind;
  name: string;
  nameZh: string;
  description: string;
  defaultActorRole: HitlActorRole;
  accentColor: string;
  fillColor: string;
}

export const HITL_ZONE_CATALOG: HitlZoneCatalogEntry[] = [
  {
    kind: 'human_lane',
    name: 'Human Swimlane',
    nameZh: '人类决策泳道',
    description: 'Responsibility lane grouping human review, command, and manual sign-off actions.',
    defaultActorRole: 'human',
    accentColor: '#d97706',
    fillColor: '#fffbeb',
  },
  {
    kind: 'agent_lane',
    name: 'Agent Swimlane',
    nameZh: 'Agent 自治泳道',
    description: 'Execution lane grouping autonomous AI reasoning, drafting, and orchestration steps.',
    defaultActorRole: 'ai',
    accentColor: '#6366f1',
    fillColor: '#eef2ff',
  },
  {
    kind: 'tool_lane',
    name: 'Tools & Data Swimlane',
    nameZh: '工具与数据泳道',
    description: 'Infrastructure lane grouping MCP tools, external APIs, and memory/context stores.',
    defaultActorRole: 'system',
    accentColor: '#0d9488',
    fillColor: '#f0fdfa',
  },
  {
    kind: 'autonomy_zone',
    name: 'Autonomy Zone',
    nameZh: 'AI 自治边界框',
    description: 'Dashed boundary where AI operates autonomously until crossing a human approval gate.',
    defaultActorRole: 'ai',
    accentColor: '#7c3aed',
    fillColor: '#f5f3ff',
  },
];

export interface DiagramThemePreset {
  themeId: DiagramThemeId;
  name: string;
  nameZh: string;
  description: string;
}

export const DIAGRAM_THEME_PRESETS: Record<DiagramThemeId, DiagramThemePreset> = {
  'product-flow': {
    themeId: 'product-flow',
    name: 'Product Interaction Flow',
    nameZh: '产品交互流风',
    description: 'Rounded pastel cards, vivid accents, and crisp semantic icons.',
  },
  blueprint: {
    themeId: 'blueprint',
    name: 'Blueprint',
    nameZh: '工程蓝图风',
    description: 'Cool slate surfaces and precise technical strokes.',
  },
  'high-contrast': {
    themeId: 'high-contrast',
    name: 'High Contrast',
    nameZh: '高对比度',
    description: 'Crisp white surfaces, dark ink, and bold two-pixel borders.',
  },
};

export interface DrawioCustomLibraryPreset {
  kind: string;
  label: string;
  style: string;
  width: number;
  height: number;
}

export interface DrawioMxLibraryOptions {
  themeId?: DiagramThemeId;
  customPresets?: DrawioCustomLibraryPreset[];
  includeZones?: boolean;
}

export interface DrawioMxLibraryEntry {
  xml: string;
  w: number;
  h: number;
  title: string;
  kind: string;
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replace(/"/g, '&quot;');
}

function buildLibraryEntry(
  kind: string,
  label: string,
  title: string,
  style: string,
  width: number,
  height: number,
  id: string,
): DrawioMxLibraryEntry {
  const xml =
    '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    `<mxCell id="${escapeXmlAttribute(id)}" value="${escapeXmlAttribute(label)}" style="${escapeXmlAttribute(style)}" vertex="1" parent="1">` +
    `<mxGeometry width="${width}" height="${height}" as="geometry"/></mxCell>` +
    '</root></mxGraphModel>';
  return { xml, w: width, h: height, title, kind };
}

export function buildDrawioMxLibraryXml(options: DrawioMxLibraryOptions = {}): string {
  const entries = HITL_NODE_CATALOG.map((entry) => {
    const preset = getNodePreset(entry.kind, options.themeId);
    return buildLibraryEntry(
      entry.kind,
      entry.name,
      `${entry.name} / ${entry.nameZh}`,
      preset.style,
      preset.width,
      preset.height,
      `hitl-${entry.kind}`,
    );
  });
  if (options.includeZones) {
    for (const zone of HITL_ZONE_CATALOG) {
      const preset = getNodePreset(zone.kind, options.themeId);
      entries.push(
        buildLibraryEntry(
          zone.kind,
          zone.nameZh,
          `${zone.name} / ${zone.nameZh}`,
          preset.style,
          preset.width,
          preset.height,
          `hitl-${zone.kind}`,
        ),
      );
    }
  }
  for (const [index, custom] of (options.customPresets ?? []).entries()) {
    entries.push(
      buildLibraryEntry(
        custom.kind,
        custom.label,
        custom.label,
        custom.style,
        custom.width,
        custom.height,
        `custom-${index + 1}`,
      ),
    );
  }
  return `<mxlibrary>${escapeXmlText(JSON.stringify(entries))}</mxlibrary>`;
}
