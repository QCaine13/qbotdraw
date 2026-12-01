/**
 * Draw.io style string utilities, semantic node presets, draft proposal
 * styling, and per-agent color palettes for non-destructive review layers.
 */

import type { HumanAnnotationState } from './ir.js';

export interface StyleEntry {
  key: string;
  value?: string;
}

/**
 * Parses a Draw.io style string like `rounded=1;whiteSpace=wrap;html=1;shape=cylinder3;`
 * into a key-value map while preserving leading bare shape tokens as `key: ""`.
 */
export function parseStyle(style?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!style) return result;
  for (const rawToken of style.split(';')) {
    const token = rawToken.trim();
    if (!token) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx === -1) {
      result[token] = '';
    } else {
      const k = token.slice(0, eqIdx).trim();
      const v = token.slice(eqIdx + 1).trim();
      if (k) result[k] = v;
    }
  }
  return result;
}

/**
 * Serializes a style map back to Draw.io semicolon-terminated format.
 */
export function serializeStyle(props: Record<string, string>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(props)) {
    if (!k) continue;
    parts.push(v === '' ? k : `${k}=${v}`);
  }
  return parts.length > 0 ? `${parts.join(';')};` : '';
}

/**
 * Non-destructively merges a style patch onto an existing Draw.io style string.
 * Setting a key to `null` removes it from the style.
 */
export function mergeStyle(
  baseStyle: string | undefined,
  patch: Record<string, string | null>,
): string {
  const parsed = parseStyle(baseStyle);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete parsed[k];
    } else {
      parsed[k] = v;
    }
  }
  return serializeStyle(parsed);
}

export const DRAFT_STYLE_PATCH: Record<string, string> = {
  dashed: '1',
  dashPattern: '6 4',
  strokeColor: '#7c3aed',
  fillColor: '#f5f3ff',
  strokeWidth: '2',
};

export const DRAFT_EDGE_STYLE_PATCH: Record<string, string> = {
  dashed: '1',
  dashPattern: '6 4',
  strokeColor: '#7c3aed',
  strokeWidth: '2',
};

export const DRAFT_GROUP_STYLE_PATCH: Record<string, string> = {
  dashed: '1',
  dashPattern: '6 4',
  strokeColor: '#7c3aed',
  strokeWidth: '2',
};

export interface NodeStylePreset {
  style: string;
  width: number;
  height: number;
}

const NODE_KIND_PRESETS: Record<string, NodeStylePreset> = {
  service: {
    style:
      'rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;fontStyle=1;',
    width: 160,
    height: 64,
  },
  database: {
    style:
      'shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=12;fillColor=#d5e8d4;strokeColor=#82b366;',
    width: 120,
    height: 80,
  },
  queue: {
    style:
      'shape=process;whiteSpace=wrap;html=1;backgroundOutline=1;fillColor=#fff2cc;strokeColor=#d6b656;',
    width: 160,
    height: 56,
  },
  actor: {
    style:
      'shape=umlActor;verticalLabelPosition=bottom;verticalAlign=top;html=1;outlineConnect=0;fillColor=#f8cecc;strokeColor=#b85450;',
    width: 48,
    height: 76,
  },
  decision: {
    style: 'rhombus;whiteSpace=wrap;html=1;fillColor=#ffe6cc;strokeColor=#d79b00;',
    width: 130,
    height: 80,
  },
  note: {
    style:
      'shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;size=14;align=left;verticalAlign=top;spacing=8;fillColor=#fff2cc;strokeColor=#d6b656;',
    width: 220,
    height: 100,
  },
  group: {
    style:
      'rounded=1;whiteSpace=wrap;html=1;container=1;collapsible=0;verticalAlign=top;align=left;spacingLeft=10;spacingTop=6;fillColor=#f5f5f5;strokeColor=#666666;dashed=0;',
    width: 340,
    height: 220,
  },
  process: {
    style: 'rounded=1;whiteSpace=wrap;html=1;fillColor=#e1d5e7;strokeColor=#9673a6;',
    width: 160,
    height: 60,
  },
  container: {
    style:
      'swimlane;whiteSpace=wrap;html=1;startSize=28;fillColor=#f5f5f5;strokeColor=#666666;',
    width: 340,
    height: 220,
  },
  generic: {
    style: 'rounded=1;whiteSpace=wrap;html=1;fillColor=#ffffff;strokeColor=#334155;',
    width: 150,
    height: 60,
  },
};

export const DEFAULT_EDGE_STYLE =
  'edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;endArrow=classic;strokeColor=#475569;labelPerimeter=1;labelBackgroundColor=default;defaultLabelBackgroundColor=page;labelPlacement=auto;';

export function getNodePreset(kind?: string): NodeStylePreset {
  if (!kind) return NODE_KIND_PRESETS.generic!;
  return NODE_KIND_PRESETS[kind.toLowerCase()] ?? NODE_KIND_PRESETS.generic!;
}

export function applyDraftStyle(baseStyle: string, isEdge: boolean, isGroup = false): string {
  const patch = isEdge
    ? DRAFT_EDGE_STYLE_PATCH
    : isGroup
      ? DRAFT_GROUP_STYLE_PATCH
      : DRAFT_STYLE_PATCH;
  return mergeStyle(baseStyle, patch);
}

export function promoteDraftStyleToConfirmed(
  currentStyle: string | undefined,
  kind?: string,
  isEdge?: boolean,
): string {
  const parsed = parseStyle(currentStyle);
  delete parsed.dashed;
  delete parsed.dashPattern;

  if (isEdge) {
    if (parsed.strokeColor?.toLowerCase() === '#7c3aed') {
      parsed.strokeColor = '#475569';
    }
    if (parsed.strokeWidth === '2') {
      delete parsed.strokeWidth;
    }
    return serializeStyle(parsed);
  }

  const presetProps = parseStyle(getNodePreset(kind).style);
  if (parsed.fillColor?.toLowerCase() === '#f5f3ff') {
    parsed.fillColor = presetProps.fillColor ?? '#ffffff';
  }
  if (parsed.strokeColor?.toLowerCase() === '#7c3aed') {
    parsed.strokeColor = presetProps.strokeColor ?? '#334155';
  }
  if (parsed.strokeWidth === '2') {
    delete parsed.strokeWidth;
  }
  return serializeStyle(parsed);
}

export interface AgentColorTheme {
  fill: string;
  stroke: string;
  font: string;
}

const AGENT_THEMES: Record<string, AgentColorTheme> = {
  claude: { fill: '#ffedd5', stroke: '#ea580c', font: '#7c2d12' },
  chatgpt: { fill: '#dcfce7', stroke: '#16a34a', font: '#14532d' },
  openai: { fill: '#dcfce7', stroke: '#16a34a', font: '#14532d' },
  antigravity: { fill: '#dbeafe', stroke: '#2563eb', font: '#1e3a8a' },
  agy: { fill: '#dbeafe', stroke: '#2563eb', font: '#1e3a8a' },
  bailian: { fill: '#e0f2fe', stroke: '#0284c7', font: '#0c4a6e' },
  阿里云百炼: { fill: '#e0f2fe', stroke: '#0284c7', font: '#0c4a6e' },
  qbot: { fill: '#f3e8ff', stroke: '#9333ea', font: '#581c87' },
  glm: { fill: '#cffafe', stroke: '#0891b2', font: '#164e63' },
  deepseek: { fill: '#e0e7ff', stroke: '#4f46e5', font: '#312e81' },
  kimi: { fill: '#fce7f3', stroke: '#db2777', font: '#831843' },
  pi: { fill: '#ecfccb', stroke: '#65a30d', font: '#365314' },
};

const FALLBACK_THEMES: AgentColorTheme[] = [
  { fill: '#fef9c3', stroke: '#ca8a04', font: '#713f12' },
  { fill: '#ccfbf1', stroke: '#0d9488', font: '#134e4a' },
  { fill: '#fee2e2', stroke: '#dc2626', font: '#7f1d1d' },
  { fill: '#f1f5f9', stroke: '#475569', font: '#0f172a' },
];

export function getAgentReviewTheme(agent: string, customHex?: string): AgentColorTheme {
  if (customHex) {
    return { fill: '#ffffff', stroke: customHex, font: '#0f172a' };
  }
  const normalized = agent.toLowerCase().trim();
  for (const [key, theme] of Object.entries(AGENT_THEMES)) {
    if (normalized === key || normalized.startsWith(`${key}-`) || normalized.startsWith(`${key}:`)) {
      return theme;
    }
  }
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_THEMES[hash % FALLBACK_THEMES.length]!;
}

export function buildReviewNoteStyle(agent: string, customColor?: string): string {
  const theme = getAgentReviewTheme(agent, customColor);
  return serializeStyle({
    shape: 'note',
    whiteSpace: 'wrap',
    html: '1',
    backgroundOutline: '1',
    size: '14',
    align: 'left',
    verticalAlign: 'top',
    spacing: '8',
    fillColor: theme.fill,
    strokeColor: theme.stroke,
    fontColor: theme.font,
    strokeWidth: '1.5',
  });
}

export function buildReviewConnectorStyle(agent: string, customColor?: string): string {
  const theme = getAgentReviewTheme(agent, customColor);
  return serializeStyle({
    endArrow: 'open',
    dashed: '1',
    dashPattern: '4 4',
    strokeColor: theme.stroke,
    strokeWidth: '1.5',
    rounded: '1',
    html: '1',
  });
}

export const HUMAN_ANNOTATION_THEME: AgentColorTheme = {
  fill: '#fef3c7',
  stroke: '#d97706',
  font: '#78350f',
};

export const HUMAN_RESOLVED_THEME: AgentColorTheme = {
  fill: '#dcfce7',
  stroke: '#16a34a',
  font: '#14532d',
};

/**
 * Calm sky-blue theme for cards answered by a draft proposal awaiting
 * accept/reject (distinct from the amber draft/feedback and green resolved
 * themes, and from every agent review palette).
 */
export const HUMAN_PROPOSED_THEME: AgentColorTheme = {
  fill: '#e0f2fe',
  stroke: '#0284c7',
  font: '#0c4a6e',
};

export function getHumanAnnotationTheme(state: HumanAnnotationState = 'draft'): AgentColorTheme {
  if (state === 'resolved') return HUMAN_RESOLVED_THEME;
  if (state === 'proposed') return HUMAN_PROPOSED_THEME;
  return HUMAN_ANNOTATION_THEME;
}

export function buildHumanAnnotationStyle(state: HumanAnnotationState = 'draft'): string {
  const theme = getHumanAnnotationTheme(state);
  return serializeStyle({
    rounded: '1',
    whiteSpace: 'wrap',
    html: '1',
    align: 'left',
    verticalAlign: 'top',
    spacing: '8',
    spacingBottom: '30',
    fillColor: theme.fill,
    strokeColor: theme.stroke,
    fontColor: theme.font,
    strokeWidth: '2',
    shadow: '1',
  });
}

export function buildHumanConnectorStyle(state: HumanAnnotationState = 'draft'): string {
  const theme = getHumanAnnotationTheme(state);
  return serializeStyle({
    endArrow: 'block',
    endFill: '1',
    endSize: '8',
    startArrow: 'oval',
    startFill: '1',
    startSize: '5',
    strokeColor: theme.stroke,
    strokeWidth: '2',
    rounded: '1',
    curved: '1',
    html: '1',
  });
}

export function inferNodeKindFromStyle(style?: string): string {
  if (!style) return 'generic';
  const props = parseStyle(style);
  const shape = (props.shape ?? '').toLowerCase();
  if (shape.includes('cylinder')) return 'database';
  if (shape === 'umlactor' || shape.includes('actor')) return 'actor';
  if (shape === 'note') return 'note';
  if (shape === 'process') return 'queue';
  if ('rhombus' in props || shape === 'rhombus') return 'decision';
  if ('swimlane' in props || props.container === '1') return 'group';
  return 'generic';
}
