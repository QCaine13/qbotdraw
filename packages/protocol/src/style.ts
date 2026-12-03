/**
 * Draw.io style string utilities, semantic node presets, draft proposal
 * styling, and per-agent color palettes for non-destructive review layers.
 */

import type { DiagramThemeId, HumanAnnotationState } from './ir.js';
import {
  HITL_ICON_SVGS,
  HITL_NODE_KINDS,
  HITL_NODE_PALETTES,
  isHitlNodeKind,
  svgToDrawioDataUri,
  type HitlNodeKind,
} from './hitl-icons.js';

export type { DiagramThemeId } from './ir.js';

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

const BLUEPRINT_NODE_COLORS: Record<string, { fillColor: string; strokeColor: string }> = {
  service: { fillColor: '#e0f2fe', strokeColor: '#0284c7' },
  database: { fillColor: '#e2e8f0', strokeColor: '#475569' },
  queue: { fillColor: '#e0f2fe', strokeColor: '#0369a1' },
  actor: { fillColor: '#e2e8f0', strokeColor: '#475569' },
  decision: { fillColor: '#e0f2fe', strokeColor: '#0369a1' },
  note: { fillColor: '#f1f5f9', strokeColor: '#475569' },
  group: { fillColor: '#f1f5f9', strokeColor: '#475569' },
  process: { fillColor: '#e2e8f0', strokeColor: '#475569' },
  container: { fillColor: '#f1f5f9', strokeColor: '#475569' },
  generic: { fillColor: '#ffffff', strokeColor: '#334155' },
};

export const HITL_ZONE_KINDS = [
  'human_lane',
  'agent_lane',
  'tool_lane',
  'autonomy_zone',
] as const;

export type HitlZoneKind = (typeof HITL_ZONE_KINDS)[number];

export function isHitlZoneKind(kind?: string): kind is HitlZoneKind {
  return kind !== undefined && (HITL_ZONE_KINDS as readonly string[]).includes(kind);
}

function normalizeTheme(themeId?: DiagramThemeId): DiagramThemeId {
  return themeId === 'blueprint' || themeId === 'high-contrast' ? themeId : 'product-flow';
}

interface HitlThemeColors {
  fillColor: string;
  strokeColor: string;
  fontColor: string;
  strokeWidth: string;
  blueprint: boolean;
  highContrast: boolean;
}

function resolveHitlColors(
  accentColor: string,
  fillColor: string,
  themeId: DiagramThemeId,
  blueprintFontColor = '#0f172a',
  productFontColor = '#334155',
): HitlThemeColors {
  const blueprint = themeId === 'blueprint';
  const highContrast = themeId === 'high-contrast';
  return {
    fillColor: highContrast ? '#ffffff' : blueprint ? '#e2e8f0' : fillColor,
    strokeColor: highContrast ? '#000000' : blueprint ? '#475569' : accentColor,
    fontColor: highContrast ? '#000000' : blueprint ? blueprintFontColor : productFontColor,
    strokeWidth: highContrast ? '2' : '1.5',
    blueprint,
    highContrast,
  };
}

function buildHitlLabelStyle(
  kind: HitlNodeKind,
  colors: HitlThemeColors,
  extra: Record<string, string>,
): string {
  return serializeStyle({
    shape: 'label',
    image: svgToDrawioDataUri(HITL_ICON_SVGS[kind]),
    imageAlign: 'left',
    imageVerticalAlign: 'middle',
    imageWidth: '22',
    imageHeight: '22',
    spacingLeft: '34',
    spacingRight: '10',
    align: 'left',
    verticalAlign: 'middle',
    whiteSpace: 'wrap',
    html: '1',
    fillColor: colors.fillColor,
    strokeColor: colors.strokeColor,
    fontColor: colors.fontColor,
    strokeWidth: colors.strokeWidth,
    ...extra,
    qbotdrawKind: kind,
  });
}

function buildHitlNodePreset(kind: HitlNodeKind, themeId: DiagramThemeId): NodeStylePreset {
  const palette = HITL_NODE_PALETTES[kind];
  const colors = resolveHitlColors(palette.accentColor, palette.fillColor, themeId);
  const commonShapeProps = {
    whiteSpace: 'wrap',
    html: '1',
    fillColor: colors.fillColor,
    strokeColor: colors.strokeColor,
    fontColor: colors.fontColor,
    strokeWidth: colors.strokeWidth,
    qbotdrawKind: kind,
  };

  switch (kind) {
    case 'human_actor':
      return {
        style: buildHitlLabelStyle(kind, colors, {
          rounded: '1',
          absoluteArcSize: '1',
          arcSize: colors.blueprint ? '16' : '30',
        }),
        width: 200,
        height: 60,
      };
    case 'ai_agent':
      return {
        style: buildHitlLabelStyle(kind, colors, {
          rounded: '1',
          absoluteArcSize: '1',
          arcSize: colors.blueprint ? '8' : '16',
        }),
        width: 200,
        height: 64,
      };
    case 'agent_team':
      return {
        style: serializeStyle({
          shape: 'process',
          rounded: '1',
          absoluteArcSize: '1',
          arcSize: colors.blueprint ? '6' : '12',
          size: '14',
          backgroundOutline: '1',
          fontStyle: '1',
          align: 'center',
          verticalAlign: 'middle',
          ...commonShapeProps,
        }),
        width: 204,
        height: 68,
      };
    case 'mcp_tool':
      return {
        style: buildHitlLabelStyle(kind, colors, {
          rounded: '0',
        }),
        width: 200,
        height: 60,
      };
    case 'approval_gate':
      return {
        style: serializeStyle({
          shape: 'hexagon',
          perimeter: 'hexagonPerimeter2',
          fixedSize: '1',
          size: '18',
          fontStyle: '1',
          align: 'center',
          verticalAlign: 'middle',
          ...commonShapeProps,
        }),
        width: 192,
        height: 68,
      };
    case 'human_input':
      return {
        style: serializeStyle({
          shape: 'parallelogram',
          perimeter: 'parallelogramPerimeter',
          fixedSize: '1',
          size: '18',
          align: 'center',
          verticalAlign: 'middle',
          ...commonShapeProps,
        }),
        width: 200,
        height: 64,
      };
    case 'handoff':
      return {
        style: serializeStyle({
          shape: 'step',
          perimeter: 'stepPerimeter',
          fixedSize: '1',
          size: '16',
          align: 'center',
          verticalAlign: 'middle',
          ...commonShapeProps,
        }),
        width: 196,
        height: 64,
      };
    case 'guardrail':
      return {
        style: serializeStyle({
          shape: 'card',
          size: '16',
          fontStyle: '1',
          align: 'center',
          verticalAlign: 'middle',
          ...commonShapeProps,
        }),
        width: 192,
        height: 64,
      };
    case 'feedback_loop':
      return {
        style: buildHitlLabelStyle(kind, colors, {
          rounded: '1',
          absoluteArcSize: '1',
          arcSize: colors.blueprint ? '10' : '24',
          dashed: '1',
          dashPattern: '6 3',
        }),
        width: 200,
        height: 60,
      };
    case 'trigger':
      return {
        style: serializeStyle({
          shape: 'ellipse',
          fontStyle: '1',
          align: 'center',
          verticalAlign: 'middle',
          ...commonShapeProps,
        }),
        width: 172,
        height: 64,
      };
    case 'memory_store':
      return {
        style: serializeStyle({
          shape: 'cylinder3',
          boundedLbl: '1',
          backgroundOutline: '1',
          size: '12',
          align: 'center',
          verticalAlign: 'middle',
          ...commonShapeProps,
        }),
        width: 160,
        height: 76,
      };
    case 'artifact_card':
      return {
        style: serializeStyle({
          shape: 'note',
          backgroundOutline: '1',
          size: '14',
          align: 'left',
          verticalAlign: 'middle',
          spacingLeft: '12',
          spacingRight: '10',
          ...commonShapeProps,
        }),
        width: 188,
        height: 72,
      };
  }
}

const ZONE_PALETTES: Record<HitlZoneKind, { fillColor: string; strokeColor: string; fontColor: string }> = {
  human_lane: { fillColor: '#fffbeb', strokeColor: '#d97706', fontColor: '#92400e' },
  agent_lane: { fillColor: '#eef2ff', strokeColor: '#6366f1', fontColor: '#3730a3' },
  tool_lane: { fillColor: '#f0fdfa', strokeColor: '#0d9488', fontColor: '#115e59' },
  autonomy_zone: { fillColor: '#f5f3ff', strokeColor: '#7c3aed', fontColor: '#5b21b6' },
};

export function getZonePreset(zoneKind: HitlZoneKind, themeId?: DiagramThemeId): NodeStylePreset {
  const theme = normalizeTheme(themeId);
  const palette = ZONE_PALETTES[zoneKind];
  const colors = resolveHitlColors(
    palette.strokeColor,
    palette.fillColor,
    theme,
    '#0f172a',
    palette.fontColor,
  );
  if (theme === 'blueprint') {
    colors.fillColor = '#f1f5f9';
  }

  if (zoneKind === 'autonomy_zone') {
    return {
      style: serializeStyle({
        rounded: '1',
        whiteSpace: 'wrap',
        html: '1',
        container: '1',
        collapsible: '0',
        verticalAlign: 'top',
        align: 'left',
        spacingLeft: '12',
        spacingTop: '8',
        dashed: '1',
        dashPattern: '8 4',
        fontStyle: '1',
        fillOpacity: '40',
        fillColor: colors.fillColor,
        strokeColor: colors.strokeColor,
        fontColor: colors.fontColor,
        strokeWidth: '2',
        qbotdrawKind: zoneKind,
      }),
      width: 420,
      height: 240,
    };
  }

  return {
    style: serializeStyle({
      shape: 'swimlane',
      horizontal: '0',
      startSize: '32',
      rounded: '1',
      collapsible: '0',
      whiteSpace: 'wrap',
      html: '1',
      fontStyle: '1',
      fillColor: colors.fillColor,
      strokeColor: colors.strokeColor,
      fontColor: colors.fontColor,
      strokeWidth: colors.strokeWidth,
      qbotdrawKind: zoneKind,
    }),
    width: 560,
    height: 170,
  };
}

function buildLegacyNodePreset(
  kind: string,
  preset: NodeStylePreset,
  themeId: DiagramThemeId,
): NodeStylePreset {
  if (themeId === 'product-flow') return preset;
  const props = parseStyle(preset.style);
  const colors = BLUEPRINT_NODE_COLORS[kind] ?? BLUEPRINT_NODE_COLORS.generic!;
  props.fillColor = themeId === 'high-contrast' ? '#ffffff' : colors.fillColor;
  props.strokeColor = themeId === 'high-contrast' ? '#000000' : colors.strokeColor;
  props.fontColor = themeId === 'high-contrast' ? '#000000' : '#0f172a';
  props.strokeWidth = themeId === 'high-contrast' ? '2' : '1.5';
  if (props.rounded === '1') {
    props.absoluteArcSize = '1';
    props.arcSize = themeId === 'blueprint' ? '8' : '16';
  }
  props.qbotdrawKind = kind;
  return { ...preset, style: serializeStyle(props) };
}

export const DEFAULT_EDGE_STYLE =
  'edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;endArrow=classic;strokeColor=#475569;labelPerimeter=1;labelBackgroundColor=default;defaultLabelBackgroundColor=page;labelPlacement=auto;';

export interface EdgeStylePreset {
  style: string;
}

export const SEMANTIC_EDGE_KINDS = [
  'sync_call',
  'async_event',
  'human_command',
  'ai_stream',
  'approval_pass',
  'approval_reject',
  'fallback_escalation',
  'context_read',
] as const;

export type SemanticEdgeKind = (typeof SEMANTIC_EDGE_KINDS)[number];

interface EdgeVisual {
  accentColor: string;
  dashed: boolean;
  endArrow: string;
}

const EDGE_VISUALS: Record<SemanticEdgeKind, EdgeVisual> = {
  sync_call: { accentColor: '#2563eb', dashed: false, endArrow: 'classic' },
  async_event: { accentColor: '#7c3aed', dashed: true, endArrow: 'open' },
  human_command: { accentColor: '#d97706', dashed: false, endArrow: 'block' },
  ai_stream: { accentColor: '#6366f1', dashed: true, endArrow: 'open' },
  approval_pass: { accentColor: '#16a34a', dashed: false, endArrow: 'block' },
  approval_reject: { accentColor: '#e11d48', dashed: true, endArrow: 'open' },
  fallback_escalation: { accentColor: '#ea580c', dashed: true, endArrow: 'block' },
  context_read: { accentColor: '#0284c7', dashed: true, endArrow: 'open' },
};

function buildEdgePreset(edgeKind: SemanticEdgeKind, themeId: DiagramThemeId): EdgeStylePreset {
  const visual = EDGE_VISUALS[edgeKind];
  const props: Record<string, string> = {
    edgeStyle: 'orthogonalEdgeStyle',
    rounded: '1',
    orthogonalLoop: '1',
    jettySize: 'auto',
    html: '1',
    endArrow: visual.endArrow,
    endFill: visual.endArrow === 'open' ? '0' : '1',
    strokeColor:
      themeId === 'high-contrast'
        ? '#000000'
        : themeId === 'blueprint'
          ? '#475569'
          : visual.accentColor,
    fontColor: themeId === 'high-contrast' ? '#000000' : '#334155',
    strokeWidth: themeId === 'high-contrast' ? '2' : '1.5',
    labelPerimeter: '1',
    labelBackgroundColor: 'default',
    defaultLabelBackgroundColor: 'page',
    labelPlacement: 'auto',
    qbotdrawEdgeKind: edgeKind,
  };
  if (visual.dashed) {
    props.dashed = '1';
    props.dashPattern = edgeKind === 'ai_stream' ? '3 3' : '6 4';
  }
  return { style: serializeStyle(props) };
}

export const EDGE_KIND_PRESETS: Record<SemanticEdgeKind, EdgeStylePreset> = {
  sync_call: buildEdgePreset('sync_call', 'product-flow'),
  async_event: buildEdgePreset('async_event', 'product-flow'),
  human_command: buildEdgePreset('human_command', 'product-flow'),
  ai_stream: buildEdgePreset('ai_stream', 'product-flow'),
  approval_pass: buildEdgePreset('approval_pass', 'product-flow'),
  approval_reject: buildEdgePreset('approval_reject', 'product-flow'),
  fallback_escalation: buildEdgePreset('fallback_escalation', 'product-flow'),
  context_read: buildEdgePreset('context_read', 'product-flow'),
};

export function getNodePreset(kind?: string, themeId?: DiagramThemeId): NodeStylePreset {
  const normalizedKind = kind?.toLowerCase();
  const theme = normalizeTheme(themeId);
  if (isHitlNodeKind(normalizedKind)) return buildHitlNodePreset(normalizedKind, theme);
  if (isHitlZoneKind(normalizedKind)) return getZonePreset(normalizedKind, theme);
  const legacyKind = normalizedKind && NODE_KIND_PRESETS[normalizedKind] ? normalizedKind : 'generic';
  return buildLegacyNodePreset(legacyKind, NODE_KIND_PRESETS[legacyKind]!, theme);
}

export function getEdgePreset(edgeKind?: string, themeId?: DiagramThemeId): EdgeStylePreset {
  const normalizedKind = edgeKind?.toLowerCase();
  if ((SEMANTIC_EDGE_KINDS as readonly string[]).includes(normalizedKind ?? '')) {
    return buildEdgePreset(normalizedKind as SemanticEdgeKind, normalizeTheme(themeId));
  }
  return { style: DEFAULT_EDGE_STYLE };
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
    if (kind && (SEMANTIC_EDGE_KINDS as readonly string[]).includes(kind.toLowerCase())) {
      const edgePresetProps = parseStyle(getEdgePreset(kind).style);
      if (parsed.strokeColor?.toLowerCase() === '#7c3aed' && edgePresetProps.strokeColor) {
        parsed.strokeColor = edgePresetProps.strokeColor;
      }
      if (edgePresetProps.dashed) parsed.dashed = edgePresetProps.dashed;
      if (edgePresetProps.dashPattern) parsed.dashPattern = edgePresetProps.dashPattern;
      if (edgePresetProps.strokeWidth) parsed.strokeWidth = edgePresetProps.strokeWidth;
      else if (parsed.strokeWidth === '2') delete parsed.strokeWidth;
      return serializeStyle(parsed);
    }
    if (parsed.strokeColor?.toLowerCase() === '#7c3aed') {
      parsed.strokeColor = '#475569';
    }
    if (parsed.strokeWidth === '2') {
      delete parsed.strokeWidth;
    }
    return serializeStyle(parsed);
  }

  const presetProps = parseStyle(getNodePreset(kind).style);
  if (presetProps.dashed) parsed.dashed = presetProps.dashed;
  if (presetProps.dashPattern) parsed.dashPattern = presetProps.dashPattern;
  if (parsed.fillColor?.toLowerCase() === '#f5f3ff') {
    parsed.fillColor = presetProps.fillColor ?? '#ffffff';
  }
  if (parsed.strokeColor?.toLowerCase() === '#7c3aed') {
    parsed.strokeColor = presetProps.strokeColor ?? '#334155';
  }
  if (parsed.strokeWidth === '2') {
    if (presetProps.strokeWidth) parsed.strokeWidth = presetProps.strokeWidth;
    else delete parsed.strokeWidth;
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
  if (props.qbotdrawKind) return props.qbotdrawKind.toLowerCase();

  for (const [kind, preset] of Object.entries(NODE_KIND_PRESETS)) {
    if (style === preset.style) return kind;
  }

  const shape = (props.shape ?? '').toLowerCase();
  if (shape.includes('cylinder')) return 'database';
  if (shape === 'umlactor' || shape.includes('actor')) return 'actor';
  if (shape === 'note') return 'note';
  if (shape === 'process') return 'queue';
  if ('rhombus' in props || shape === 'rhombus') return 'decision';
  if ('swimlane' in props || shape === 'swimlane') return 'container';
  if (props.container === '1') return 'group';
  if (props.fillColor === '#dae8fc' && props.strokeColor === '#6c8ebf') return 'service';
  if (props.fillColor === '#e1d5e7' && props.strokeColor === '#9673a6') return 'process';
  return 'generic';
}

export function inferEdgeKindFromStyle(style?: string): string | undefined {
  if (!style) return undefined;
  const edgeKind = parseStyle(style).qbotdrawEdgeKind;
  return edgeKind ? edgeKind.toLowerCase() : undefined;
}
