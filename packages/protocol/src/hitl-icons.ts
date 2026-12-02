export const HITL_NODE_KINDS = [
  'human_actor',
  'ai_agent',
  'agent_team',
  'mcp_tool',
  'approval_gate',
  'human_input',
  'handoff',
  'guardrail',
  'feedback_loop',
  'trigger',
  'memory_store',
  'artifact_card',
] as const;

export type HitlNodeKind = (typeof HITL_NODE_KINDS)[number];
export type HitlNodeCategory = 'actor' | 'gate' | 'loop';

export interface HitlNodePalette {
  accentColor: string;
  fillColor: string;
}

export const HITL_NODE_PALETTES: Record<HitlNodeKind, HitlNodePalette> = {
  human_actor: { accentColor: '#d97706', fillColor: '#fffbeb' },
  ai_agent: { accentColor: '#6366f1', fillColor: '#eef2ff' },
  agent_team: { accentColor: '#7c3aed', fillColor: '#f5f3ff' },
  mcp_tool: { accentColor: '#0d9488', fillColor: '#f0fdfa' },
  approval_gate: { accentColor: '#e11d48', fillColor: '#fff1f2' },
  human_input: { accentColor: '#ea580c', fillColor: '#fff7ed' },
  handoff: { accentColor: '#0284c7', fillColor: '#f0f9ff' },
  guardrail: { accentColor: '#059669', fillColor: '#ecfdf5' },
  feedback_loop: { accentColor: '#c026d3', fillColor: '#fdf4ff' },
  trigger: { accentColor: '#0ea5e9', fillColor: '#f0f9ff' },
  memory_store: { accentColor: '#3b82f6', fillColor: '#eff6ff' },
  artifact_card: { accentColor: '#16a34a', fillColor: '#f0fdf4' },
};

function icon(kind: HitlNodeKind, artwork: string): string {
  const palette = HITL_NODE_PALETTES[kind];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><rect x="0.5" y="0.5" width="23" height="23" rx="6" fill="${palette.fillColor}"/><g fill="none" stroke="${palette.accentColor}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${artwork}</g></svg>`;
}

export const HITL_ICON_SVGS: Record<HitlNodeKind, string> = {
  human_actor: icon(
    'human_actor',
    '<circle cx="12" cy="7" r="3"/><path d="M6.5 20v-2.2a5.5 5.5 0 0 1 11 0V20"/><path d="M9 15.5l3 2 3-2"/>',
  ),
  ai_agent: icon(
    'ai_agent',
    '<rect x="5" y="7" width="14" height="12" rx="3"/><path d="M12 7V3.5M9.5 3.5h5"/><circle cx="9" cy="12" r="1" fill="#6366f1" stroke="none"/><circle cx="15" cy="12" r="1" fill="#6366f1" stroke="none"/><path d="M9 16h6M3 11v4M21 11v4"/>',
  ),
  agent_team: icon(
    'agent_team',
    '<circle cx="7" cy="8" r="2.5"/><circle cx="17" cy="8" r="2.5"/><circle cx="12" cy="16.5" r="2.5"/><path d="M9.3 9.3l1.5 4.7M14.7 9.3l-1.5 4.7M9.5 8h5"/>',
  ),
  mcp_tool: icon(
    'mcp_tool',
    '<path d="M14.5 4.5a4 4 0 0 0-5 5L3.8 15.2a2.3 2.3 0 0 0 3.2 3.2l5.8-5.8a4 4 0 0 0 5-5l-2.5 2.5-2.5-2.5z"/><path d="M15 15l4 4M17 13l4 4M13 17l4 4"/>',
  ),
  approval_gate: icon(
    'approval_gate',
    '<path d="M12 3l7 3v5.5c0 4.4-2.8 7.5-7 9.5-4.2-2-7-5.1-7-9.5V6z"/><path d="M8.5 12l2.2 2.2 4.8-5"/>',
  ),
  human_input: icon(
    'human_input',
    '<path d="M4 4h16v12H9l-5 4z"/><path d="M9 12l5.5-5.5 2 2L11 14H9zM13.5 7.5l2 2"/>',
  ),
  handoff: icon(
    'handoff',
    '<circle cx="7" cy="7" r="2.5"/><path d="M3.5 15v-1.5a3.5 3.5 0 0 1 7 0V15M13 8h7M17 5l3 3-3 3M11 16H4M7 13l-3 3 3 3"/>',
  ),
  guardrail: icon(
    'guardrail',
    '<path d="M12 3l7 3v5.5c0 4.4-2.8 7.5-7 9.5-4.2-2-7-5.1-7-9.5V6z"/><rect x="8.5" y="10" width="7" height="6" rx="1"/><path d="M10 10V8a2 2 0 0 1 4 0v2M12 12.5V14"/>',
  ),
  feedback_loop: icon(
    'feedback_loop',
    '<path d="M19 8a7.5 7.5 0 0 0-13-2L3 9M3 4v5h5M5 16a7.5 7.5 0 0 0 13 2l3-3M21 20v-5h-5"/><path d="M10 9.5l2 2.5 2-2.5M12 12v4"/>',
  ),
  trigger: icon(
    'trigger',
    '<circle cx="12" cy="12" r="9"/><path d="M13.5 4.5L8 13h4l-1.5 6.5L16 11h-4z"/>',
  ),
  memory_store: icon(
    'memory_store',
    '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/><path d="M8 9v1M8 15v1"/>',
  ),
  artifact_card: icon(
    'artifact_card',
    '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4M9 12h5M9 15h3"/><path d="M13.5 18l1.5 1.5 3-3"/>',
  ),
};

export function isHitlNodeKind(kind: string | undefined): kind is HitlNodeKind {
  return kind !== undefined && (HITL_NODE_KINDS as readonly string[]).includes(kind);
}

export function svgToDrawioDataUri(svg: string): string {
  const compact = svg.trim().replace(/\s+/g, ' ');
  const encoded = compact
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/"/g, '%27')
    .replace(/;/g, '%3B')
    .replace(/&/g, '%26')
    .replace(/ /g, '%20');
  return `data:image/svg+xml,${encoded}`;
}
