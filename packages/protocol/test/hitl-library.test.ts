import { describe, expect, it } from 'vitest';
import {
  buildDrawioMxLibraryXml,
  DIAGRAM_THEME_PRESETS,
  EDGE_KIND_CATALOG,
  EDGE_KIND_PRESETS,
  getEdgePreset,
  getNodePreset,
  getZonePreset,
  HITL_ICON_SVGS,
  HITL_NODE_CATALOG,
  HITL_NODE_KINDS,
  HITL_ZONE_CATALOG,
  HITL_ZONE_KINDS,
  inferEdgeKindFromStyle,
  inferNodeKindFromStyle,
  isHitlZoneKind,
  parseStyle,
  parseXml,
  promoteDraftStyleToConfirmed,
  SEMANTIC_EDGE_KINDS,
  svgToDrawioDataUri,
  type DiagramThemeId,
  type DrawioMxLibraryEntry,
} from '../src/index.js';

const LEGACY_KINDS = [
  'service',
  'database',
  'queue',
  'actor',
  'decision',
  'note',
  'group',
  'process',
  'container',
  'generic',
] as const;
const THEMES: DiagramThemeId[] = ['product-flow', 'blueprint', 'high-contrast'];

function textContent(children: ReturnType<typeof parseXml>['root']['children']): string {
  return children.map((child) => (child.type === 'text' ? child.value : '')).join('');
}

describe('HITL icons', () => {
  it('provides distinct 24x24 artwork and the requested palette for all 12 kinds', () => {
    expect(HITL_NODE_CATALOG).toHaveLength(12);
    expect(Object.keys(HITL_ICON_SVGS)).toEqual(HITL_NODE_KINDS);
    expect(new Set(Object.values(HITL_ICON_SVGS)).size).toBe(12);
    for (const entry of HITL_NODE_CATALOG) {
      expect(entry.iconSvg).toBe(HITL_ICON_SVGS[entry.kind]);
      expect(entry.iconSvg).toContain('viewBox="0 0 24 24"');
      expect(entry.iconSvg).toContain(`stroke="${entry.accentColor}"`);
      expect(entry.iconSvg).toContain(`fill="${entry.fillColor}"`);
      expect(entry.description.length).toBeGreaterThan(10);
      expect(entry.defaultActorRole).toBeTruthy();
      expect(entry.defaultHitlPolicy).toMatch(/^(none|optional|required)$/);
    }
    expect(HITL_NODE_CATALOG.find((entry) => entry.kind === 'human_actor')).toMatchObject({
      accentColor: '#d97706',
      fillColor: '#fffbeb',
      nameZh: '人类用户',
    });
    expect(new Set(HITL_NODE_CATALOG.map((entry) => entry.category))).toEqual(
      new Set(['actor', 'gate', 'loop']),
    );
  });

  it('encodes every character that can corrupt a Draw.io style or data URI', () => {
    const uri = svgToDrawioDataUri(`<svg viewBox="0 0 24 24">\n  <path fill="#fff" d="M0 0;L1 1" />\n</svg>`);
    expect(uri.startsWith('data:image/svg+xml,%3Csvg%20')).toBe(true);
    expect(uri).toContain('%23fff');
    expect(uri).toContain('%3B');
    expect(uri).toContain('%27');
    expect(uri.slice('data:image/svg+xml,'.length)).not.toMatch(/[#;<>"\s]/);
    expect(decodeURIComponent(uri.slice('data:image/svg+xml,'.length))).toBe(
      `<svg viewBox='0 0 24 24'> <path fill='#fff' d='M0 0;L1 1' /> </svg>`,
    );
  });
});

describe('semantic style presets', () => {
  it('keeps legacy product-flow presets stable and infers every legacy kind', () => {
    expect(getNodePreset('service').style).toBe(
      'rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;fontStyle=1;',
    );
    for (const kind of LEGACY_KINDS) {
      const productPreset = getNodePreset(kind);
      expect(productPreset).toEqual(getNodePreset(kind, 'product-flow'));
      expect(inferNodeKindFromStyle(productPreset.style)).toBe(kind);
      for (const theme of THEMES) {
        expect(inferNodeKindFromStyle(getNodePreset(kind, theme).style)).toBe(kind);
      }
    }
    expect(getNodePreset()).toEqual(getNodePreset('generic'));
    expect(getNodePreset('not-a-kind')).toEqual(getNodePreset('generic'));
  });

  it('builds distinct semantic silhouettes and safe image URIs across all three themes', () => {
    const expectedShapes: Record<(typeof HITL_NODE_KINDS)[number], string> = {
      human_actor: 'label',
      ai_agent: 'label',
      agent_team: 'process',
      mcp_tool: 'label',
      approval_gate: 'hexagon',
      human_input: 'parallelogram',
      handoff: 'step',
      guardrail: 'card',
      feedback_loop: 'label',
      trigger: 'ellipse',
      memory_store: 'cylinder3',
      artifact_card: 'note',
    };

    for (const kind of HITL_NODE_KINDS) {
      for (const theme of THEMES) {
        const preset = getNodePreset(kind, theme);
        const style = parseStyle(preset.style);
        expect(inferNodeKindFromStyle(preset.style)).toBe(kind);
        expect(style.qbotdrawKind).toBe(kind);
        expect(style.shape).toBe(expectedShapes[kind]);
        expect(style.whiteSpace).toBe('wrap');
        expect(style.html).toBe('1');
        expect(style.strokeWidth).toBe(theme === 'high-contrast' ? '2' : '1.5');
        if (style.shape === 'label') {
          expect(style.image).toBe(svgToDrawioDataUri(HITL_ICON_SVGS[kind]));
          expect(style.image).not.toMatch(/[#;]/);
          expect(style).toMatchObject({
            imageAlign: 'left',
            imageVerticalAlign: 'middle',
            imageWidth: '22',
            imageHeight: '22',
            spacingLeft: '34',
          });
        }
        if (kind === 'feedback_loop') {
          expect(style.dashed).toBe('1');
          expect(style.dashPattern).toBe('6 3');
        }
      }
    }

    // Accepting a drafted feedback_loop must retain its loop dashed silhouette.
    const promotedLoop = parseStyle(
      promoteDraftStyleToConfirmed(
        'shape=label;rounded=1;dashed=1;dashPattern=6 4;strokeColor=#7c3aed;fillColor=#f5f3ff;strokeWidth=2;qbotdrawKind=feedback_loop;',
        'feedback_loop',
        false,
      ),
    );
    expect(promotedLoop.dashed).toBe('1');
    expect(promotedLoop.dashPattern).toBe('6 3');
    expect(promotedLoop.strokeColor).toBe('#c026d3');
  });

  it('provides four swimlane and autonomy boundary zone presets across all themes', () => {
    expect(HITL_ZONE_CATALOG.map((zone) => zone.kind)).toEqual(HITL_ZONE_KINDS);
    for (const zoneKind of HITL_ZONE_KINDS) {
      expect(isHitlZoneKind(zoneKind)).toBe(true);
      for (const theme of THEMES) {
        const preset = getNodePreset(zoneKind, theme);
        expect(preset).toEqual(getZonePreset(zoneKind, theme));
        const style = parseStyle(preset.style);
        expect(inferNodeKindFromStyle(preset.style)).toBe(zoneKind);
        expect(style.qbotdrawKind).toBe(zoneKind);
        if (zoneKind === 'autonomy_zone') {
          expect(style.container).toBe('1');
          expect(style.dashed).toBe('1');
          expect(preset.width).toBe(420);
          expect(preset.height).toBe(240);
        } else {
          expect(style.shape).toBe('swimlane');
          expect(style.horizontal).toBe('0');
          expect(preset.width).toBe(560);
          expect(preset.height).toBe(170);
        }
      }
    }
  });

  it('provides all eight semantic edges with modern label quality keys', () => {
    expect(Object.keys(EDGE_KIND_PRESETS)).toEqual(SEMANTIC_EDGE_KINDS);
    expect(EDGE_KIND_CATALOG).toHaveLength(8);
    for (const catalogEntry of EDGE_KIND_CATALOG) {
      for (const theme of THEMES) {
        const preset = getEdgePreset(catalogEntry.edgeKind, theme);
        const style = parseStyle(preset.style);
        expect(inferEdgeKindFromStyle(preset.style)).toBe(catalogEntry.edgeKind);
        expect(style.qbotdrawEdgeKind).toBe(catalogEntry.edgeKind);
        expect(style.labelPerimeter).toBe('1');
        expect(style.labelBackgroundColor).toBe('default');
        expect(style.defaultLabelBackgroundColor).toBe('page');
        expect(style.labelPlacement).toBe('auto');
        expect(style.strokeWidth).toBe(theme === 'high-contrast' ? '2' : '1.5');
        expect(style.dashed === '1').toBe(catalogEntry.dashed);
        if (theme === 'product-flow') expect(style.strokeColor).toBe(catalogEntry.accentColor);
      }
    }
    expect(inferEdgeKindFromStyle(getEdgePreset().style)).toBeUndefined();
    expect(getEdgePreset('unknown')).toEqual(getEdgePreset());
  });

  it('describes all themes', () => {
    expect(Object.keys(DIAGRAM_THEME_PRESETS)).toEqual(THEMES);
    expect(DIAGRAM_THEME_PRESETS['product-flow'].nameZh).toBe('产品交互流风');
  });
});

describe('Draw.io mxLibrary export', () => {
  it('emits valid XML containing 12 editable HITL entries', () => {
    const library = buildDrawioMxLibraryXml({ themeId: 'blueprint' });
    const doc = parseXml(library);
    expect(doc.root.name).toBe('mxlibrary');
    const entries = JSON.parse(textContent(doc.root.children)) as DrawioMxLibraryEntry[];
    expect(entries).toHaveLength(12);
    expect(entries.map((entry) => entry.kind)).toEqual(HITL_NODE_KINDS);
    for (const entry of entries) {
      const model = parseXml(entry.xml);
      const expected = getNodePreset(entry.kind, 'blueprint');
      expect(model.root.name).toBe('mxGraphModel');
      expect(entry.xml).toContain(`qbotdrawKind=${entry.kind};`);
      expect(entry.xml).toContain('strokeColor=#475569;');
      expect(entry.w).toBe(expected.width);
      expect(entry.h).toBe(expected.height);
    }

    const withZones = buildDrawioMxLibraryXml({ themeId: 'product-flow', includeZones: true });
    const withZonesEntries = JSON.parse(
      textContent(parseXml(withZones).root.children),
    ) as DrawioMxLibraryEntry[];
    expect(withZonesEntries).toHaveLength(16);
    expect(withZonesEntries.slice(12).map((entry) => entry.kind)).toEqual(HITL_ZONE_KINDS);
  });

  it('appends custom presets and escapes nested XML and JSON safely', () => {
    const library = buildDrawioMxLibraryXml({
      customPresets: [
        {
          kind: 'custom',
          label: '<b>R&D</b>',
          style: 'rounded=1;fillColor=#ffffff;',
          width: 180,
          height: 72,
        },
      ],
    });
    const doc = parseXml(library);
    const entries = JSON.parse(textContent(doc.root.children)) as DrawioMxLibraryEntry[];
    expect(entries).toHaveLength(13);
    expect(entries[12]).toMatchObject({ kind: 'custom', w: 180, h: 72 });
    expect(entries[12]!.xml).toContain('value="&lt;b&gt;R&amp;D&lt;/b&gt;"');
    expect(parseXml(entries[12]!.xml).root.name).toBe('mxGraphModel');
  });
});
