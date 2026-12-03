import { describe, expect, it } from 'vitest';
import {
  findChildElements,
  getNodePreset,
  HITL_NODE_CATALOG,
  HITL_ZONE_CATALOG,
  parseXml,
  XmlElementNode,
} from '@qbotdraw/protocol';
import { CanvasStore } from '../src/canvas-store.js';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function model(cells: string): string {
  return `<mxfile host="test"><diagram id="p1" name="Page-1"><mxGraphModel><root>
<mxCell id="0"/><mxCell id="1" parent="0"/>
<mxCell id="hidden-layer" value="Hidden" parent="0" visible="0"/>
${cells}
</root></mxGraphModel></diagram></mxfile>`;
}

const ZONE = `<mxCell id="zone" value="${esc('<b>Zone Title</b>')}" style="rounded=1;html=1;fillColor=#f0f9ff;strokeColor=#0284c7;dashed=1;dashPattern=8 4;verticalAlign=top;align=left;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="600" height="400" as="geometry"/></mxCell>`;
const APP = `<mxCell id="app" value="${esc('<b>Phone App</b><br/>iOS / Android 客户端<br/><font style="font-size:10px;color:#475569;">WSS 长连接 &lt;x&gt;</font>')}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dbeafe;strokeColor=#2563eb;fontColor=#1e3a8a;" vertex="1" parent="1"><mxGeometry x="40" y="60" width="200" height="96" as="geometry"/></mxCell>`;
const DB = `<mxCell id="db" value="DB" style="shape=cylinder3;html=1;size=12;fillColor=#dcfce7;strokeColor=#16a34a;" vertex="1" parent="1"><mxGeometry x="360" y="200" width="120" height="80" as="geometry"/></mxCell>`;
const EDGE = `<mxCell id="e1" value="${esc('① 反向<br/>隧道')}" style="edgeStyle=orthogonalEdgeStyle;html=1;strokeColor=#dc2626;strokeWidth=2.5;dashed=1;dashPattern=8 4;exitX=1;exitY=0.5;entryX=0;entryY=0.5;startArrow=oval;" edge="1" parent="1" source="app" target="db"><mxGeometry relative="1" as="geometry"/></mxCell>`;
const GHOST = `<mxCell id="ghost" value="SecretHiddenNode" style="fillColor=#123456;" vertex="1" parent="hidden-layer"><mxGeometry x="700" y="700" width="80" height="40" as="geometry"/></mxCell>`;
const DANGLING = `<mxCell id="e2" value="dangling" style="strokeColor=#abcdef;" edge="1" parent="1" source="app" target="nope"><mxGeometry relative="1" as="geometry"/></mxCell>`;

function render(cells: string): string {
  return new CanvasStore({ initialXml: model(cells) }).renderFallbackSvg();
}

function collect(el: XmlElementNode, name: string, out: XmlElementNode[] = []): XmlElementNode[] {
  for (const child of findChildElements(el)) {
    if (child.name === name) out.push(child);
    collect(child, name, out);
  }
  return out;
}

describe('CanvasStore.renderFallbackSvg', () => {
  const svg = render([ZONE, APP, DB, EDGE, GHOST, DANGLING].join('\n'));

  it('produces well-formed XML', () => {
    const doc = parseXml(svg);
    expect(doc.root.name).toBe('svg');
  });

  it('converts HTML labels to plain text lines', () => {
    expect(svg).not.toMatch(/&lt;b&gt;|&lt;br|&lt;font/);
    expect(svg).toContain('Phone App');
    expect(svg).toContain('iOS / Android 客户端');
    // Entity-encoded angle brackets inside the label survive as escaped text.
    expect(svg).toContain('WSS 长连接 &lt;x&gt;');
    const doc = parseXml(svg);
    const appText = collect(doc.root, 'text').find((t) =>
      collect(t, 'tspan').some((s) => s.children.some((c) => c.type === 'text' && c.value === 'Phone App')),
    );
    expect(appText).toBeDefined();
    const spans = collect(appText!, 'tspan');
    expect(spans.length).toBeGreaterThanOrEqual(3);
    expect(spans[0]!.attrs['font-weight']).toBe('bold');
    expect(spans[2]!.attrs['font-size']).toBe('10');
  });

  it('honours node style colours and shapes', () => {
    expect(svg).toContain('fill="#dbeafe"');
    expect(svg).toContain('stroke="#2563eb"');
    expect(svg).toContain('fill="#dcfce7"');
    // Cylinder is drawn with elliptical arcs rather than a plain rect.
    expect(svg).toMatch(/<g data-id="db"><path d="M[^"]*A/);
  });

  it('draws dashed coloured edges with arrow markers', () => {
    const edge = /<path data-id="e1" [^>]*\/>/.exec(svg)?.[0];
    expect(edge).toBeDefined();
    expect(edge).toContain('stroke="#dc2626"');
    expect(edge).toContain('stroke-dasharray="20 10"');
    expect(edge).toMatch(/marker-end="url\(#m\d+\)"/);
    expect(edge).toMatch(/marker-start="url\(#m\d+\)"/);
    expect(svg).toContain('<marker ');
    // Orthogonal route from the right side of app (x=240) to the left side of db (x=360).
    expect(edge).toMatch(/d="M240 108L300 108L300 240L360 240"/);
    expect(svg).toContain('① 反向');
    expect(svg).not.toContain('dangling');
    expect(svg).not.toContain('#abcdef');
  });

  it('paints containers below edges and contained nodes above them', () => {
    const zoneIdx = svg.indexOf('data-id="zone"');
    const edgeIdx = svg.indexOf('data-id="e1"');
    const appIdx = svg.indexOf('data-id="app"');
    expect(zoneIdx).toBeGreaterThan(-1);
    expect(zoneIdx).toBeLessThan(edgeIdx);
    expect(appIdx).toBeGreaterThan(edgeIdx);
  });

  it('excludes hidden layers', () => {
    expect(svg).not.toContain('SecretHiddenNode');
    expect(svg).not.toContain('#123456');
  });

  it('copes with negative coordinates and empty pages', () => {
    const neg = render(
      `<mxCell id="n" value="Neg" style="fillColor=#eeeeee;" vertex="1" parent="1"><mxGeometry x="-300" y="-120" width="100" height="40" as="geometry"/></mxCell>`,
    );
    const vb = /viewBox="(-?\d+) (-?\d+) (\d+) (\d+)"/.exec(neg)!;
    expect(Number(vb[1])).toBeLessThanOrEqual(-300);
    expect(Number(vb[2])).toBeLessThanOrEqual(-120);
    expect(parseXml(neg).root.name).toBe('svg');

    const empty = new CanvasStore().renderFallbackSvg();
    expect(parseXml(empty).root.name).toBe('svg');
  });

  it('is deterministic', () => {
    expect(render([ZONE, APP, DB, EDGE].join('\n'))).toBe(render([ZONE, APP, DB, EDGE].join('\n')));
  });
});

describe('HITL fallback SVG rendering', () => {
  const cells = HITL_NODE_CATALOG.map((entry, index) => {
    const preset = getNodePreset(entry.kind);
    const x = (index % 3) * 240;
    const y = Math.floor(index / 3) * 100;
    return `<mxCell id="${entry.kind}" value="${esc(entry.nameZh)}" style="${esc(preset.style)}" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="${preset.width}" height="${preset.height}" as="geometry"/></mxCell>`;
  });
  const svg = render(cells.join('\n'));

  it('renders every HITL kind with distinct geometry, semantic group, and inline vector badge', () => {
    const doc = parseXml(svg);
    const groups = collect(doc.root, 'g').filter((group) => group.attrs['data-kind']);
    expect(groups.map((group) => group.attrs['data-kind'])).toEqual(
      HITL_NODE_CATALOG.map((entry) => entry.kind),
    );
    expect(svg).not.toContain('data:image/svg+xml');
    for (const entry of HITL_NODE_CATALOG) {
      const group = groups.find((candidate) => candidate.attrs['data-kind'] === entry.kind)!;
      expect(group.attrs['data-id']).toBe(entry.kind);
      // Exclude nested `<svg data-icon-kind>` artwork when inspecting the node's own geometry element.
      const nonIconChildren = group.children.filter(
        (child): child is XmlElementNode =>
          child.type === 'element' && child.attrs.class !== 'hitl-badge',
      );
      const shapeEl = nonIconChildren
        .flatMap((child) =>
          child.name === 'g' ? findChildElements(child) : [child],
        )
        .find((el) => el.name === 'rect' || el.name === 'path' || el.name === 'ellipse')!;
      expect(shapeEl).toBeDefined();
      expect(shapeEl.attrs.fill).toBe(entry.fillColor);
      expect(shapeEl.attrs.stroke).toBe(entry.accentColor);
      expect(shapeEl.attrs['stroke-width']).toBe('1.5');
      const icon = collect(group, 'svg').find(
        (candidate) => candidate.attrs['data-icon-kind'] === entry.kind,
      );
      expect(icon).toBeDefined();
      expect(icon!.attrs.viewBox).toBe('0 0 24 24');
      expect(collect(icon!, 'path').length + collect(icon!, 'circle').length).toBeGreaterThan(0);
      expect(collect(group, 'g').some((badge) => badge.attrs.class === 'hitl-badge')).toBe(true);
    }
    // Spot-check distinct non-rect SVG shapes
    const triggerGroup = groups.find((candidate) => candidate.attrs['data-kind'] === 'trigger')!;
    expect(collect(triggerGroup, 'ellipse')).toHaveLength(1);
    const gateGroup = groups.find((candidate) => candidate.attrs['data-kind'] === 'approval_gate')!;
    expect(collect(gateGroup, 'path').some((p) => (p.attrs['data-id'] ?? '') === 'approval_gate')).toBe(true);
    const teamGroup = groups.find((candidate) => candidate.attrs['data-kind'] === 'agent_team')!;
    expect(collect(teamGroup, 'g').some((g) => g.attrs['data-id'] === 'agent_team')).toBe(true);
  });

  it('renders horizontal swimlanes and dashed autonomy zones cleanly', () => {
    const zoneCells = HITL_ZONE_CATALOG.map((zone, index) => {
      const preset = getNodePreset(zone.kind);
      return `<mxCell id="${zone.kind}" value="${esc(zone.nameZh)}" style="${esc(preset.style)}" vertex="1" parent="1"><mxGeometry x="0" y="${index * 260}" width="${preset.width}" height="${preset.height}" as="geometry"/></mxCell>`;
    });
    const zoneSvg = render(zoneCells.join('\n'));
    const doc = parseXml(zoneSvg);
    for (const zone of HITL_ZONE_CATALOG) {
      expect(zoneSvg).toContain(`data-id="${zone.kind}"`);
      expect(zoneSvg).toContain(zone.nameZh);
    }
    expect(zoneSvg).toContain('stroke-dasharray="16 8"');
    const laneGroup = collect(doc.root, 'g').find((g) => g.attrs['data-id'] === 'human_lane');
    expect(laneGroup).toBeDefined();
    // Vertical header divider bar for horizontal=0 swimlane (`M32 ...V...`)
    expect(collect(laneGroup!, 'path')[0]!.attrs.d).toContain('M32 ');
  });

  it('keeps every label to the right of its icon', () => {
    const doc = parseXml(svg);
    const groups = collect(doc.root, 'g').filter((group) => group.attrs['data-kind']);
    for (const group of groups) {
      const icon = collect(group, 'svg').find((candidate) => candidate.attrs['data-icon-kind'])!;
      const text = collect(group, 'text')[0]!;
      const iconRight = Number(icon.attrs.x) + Number(icon.attrs.width);
      expect(Number(text.attrs.x)).toBeGreaterThanOrEqual(iconRight + 6);
    }
  });

  it('enforces icon clearance even when a custom HITL style omits spacingLeft', () => {
    const style = getNodePreset('approval_gate').style.replace('spacingLeft=34;', '');
    const custom = render(
      `<mxCell id="gate" value="审批" style="${esc(style)}" vertex="1" parent="1"><mxGeometry x="0" y="0" width="200" height="64" as="geometry"/></mxCell>`,
    );
    const doc = parseXml(custom);
    const group = collect(doc.root, 'g').find((candidate) => candidate.attrs['data-kind'] === 'approval_gate')!;
    const icon = collect(group, 'svg').find((candidate) => candidate.attrs['data-icon-kind'])!;
    const text = collect(group, 'text')[0]!;
    expect(Number(text.attrs.x)).toBeGreaterThanOrEqual(Number(icon.attrs.x) + Number(icon.attrs.width) + 6);
  });
});

describe('CanvasStore.applyPatch no-op handling', () => {
  it('does not bump revision, undo history, or emit for a patch that applied nothing', () => {
    const store = new CanvasStore({ initialXml: model(APP) });
    const events: unknown[] = [];
    store.on('patch', (o) => events.push(o));
    const xmlBefore = store.getXml();
    const revBefore = store.getRevision();

    const outcome = store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'reject-unknown',
      mode: 'direct',
      ops: [{ op: 'reject_proposal', proposalId: 'does-not-exist' }],
    });

    expect(outcome.result.appliedOps).toBe(0);
    expect(outcome.result.warnings.length).toBeGreaterThan(0);
    expect(outcome.revision).toBe(revBefore);
    expect(outcome.result.xml).toBe(xmlBefore);
    expect(store.getRevision()).toBe(revBefore);
    expect(store.getXml()).toBe(xmlBefore);
    expect(store.canUndo()).toBe(false);
    expect(events).toHaveLength(0);

    const real = store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'add-one',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n2', label: 'New' }],
    });
    expect(real.revision).toBe(revBefore + 1);
    expect(store.canUndo()).toBe(true);
    expect(events).toHaveLength(1);
  });
});
