import { describe, expect, it } from 'vitest';
import {
  applyGraphPatch,
  applyGraphPatchToXml,
  findChildElement,
  findChildElements,
  findUnknownGraphPatchKeys,
  formatUnknownGraphPatchKeys,
  GRAPH_PATCH_JSON_SCHEMA,
  GraphPatchOpSchema,
  GraphPatchSchema,
  parseMxGraphXml,
  parseXml,
  serializeCanvasSnapshot,
  zodToJsonSchema,
  type GraphPatch,
  type JsonSchema,
  type XmlElementNode,
} from '../src/index.js';
import { z } from 'zod';

const TWO_PAGE_XML = `<mxfile host="test" compressed="false">
  <diagram id="page-1" name="Main">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="a" value="A" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="100" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
        <mxCell id="b" value="B" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="400" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
  <diagram id="archive" name="历史测试页">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="old-1" value="Old" vertex="1" parent="1">
          <mxGeometry x="10" y="10" width="100" height="40" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

function patch(ops: GraphPatch['ops'], extra: Partial<GraphPatch> = {}): GraphPatch {
  return GraphPatchSchema.parse({ patchId: 'p1', ops, ...extra });
}

function findCellContainer(xml: string, pageId: string, id: string): XmlElementNode | undefined {
  const doc = parseXml(xml);
  const diagram = findChildElements(doc.root, 'diagram').find((d) => d.attrs.id === pageId);
  const root = findChildElement(findChildElement(diagram!, 'mxGraphModel')!, 'root')!;
  for (const child of root.children) {
    if (child.type !== 'element') continue;
    if (child.attrs.id === id) return child;
  }
  return undefined;
}

function innerCell(container: XmlElementNode): XmlElementNode {
  return container.name === 'mxCell' ? container : findChildElement(container, 'mxCell')!;
}

function terminalPoint(container: XmlElementNode, as: string): { x: number; y: number } | undefined {
  const geo = findChildElement(innerCell(container), 'mxGeometry');
  const p = geo ? findChildElements(geo, 'mxPoint').find((pt) => pt.attrs.as === as) : undefined;
  return p ? { x: Number(p.attrs.x), y: Number(p.attrs.y) } : undefined;
}

describe('patch-level pageId', () => {
  it('routes ops without their own pageId to patch.pageId', () => {
    const res = applyGraphPatch(
      TWO_PAGE_XML,
      patch([{ op: 'add_node', id: 'n-new', label: 'New' }], { pageId: 'archive' }),
      { activePageId: 'page-1' },
    );
    const archive = res.snapshot.pages.find((p) => p.id === 'archive')!;
    const main = res.snapshot.pages.find((p) => p.id === 'page-1')!;
    expect(archive.nodes.map((n) => n.id)).toContain('n-new');
    expect(main.nodes.map((n) => n.id)).not.toContain('n-new');
    expect(res.affectedPageIds).toEqual(['archive']);
  });

  it('lets an op-level pageId override patch.pageId', () => {
    const res = applyGraphPatch(
      TWO_PAGE_XML,
      patch(
        [
          { op: 'add_node', id: 'n-arch', label: 'X' },
          { op: 'add_node', id: 'n-main', label: 'Y', pageId: 'page-1' },
        ],
        { pageId: 'archive' },
      ),
      { activePageId: 'page-1' },
    );
    const ids = (pid: string) => res.snapshot.pages.find((p) => p.id === pid)!.nodes.map((n) => n.id);
    expect(ids('archive')).toContain('n-arch');
    expect(ids('page-1')).toContain('n-main');
    expect(ids('page-1')).not.toContain('n-arch');
  });

  it('warns and skips (no fallback to active page) when patch.pageId is unknown', () => {
    const res = applyGraphPatch(
      TWO_PAGE_XML,
      patch([{ op: 'add_node', id: 'n-lost', label: 'Lost' }], { pageId: 'nope' }),
      { activePageId: 'page-1' },
    );
    expect(res.appliedOps).toBe(0);
    expect(res.warnings.some((w) => w.includes('"nope"'))).toBe(true);
    for (const page of res.snapshot.pages) {
      expect(page.nodes.map((n) => n.id)).not.toContain('n-lost');
    }
  });
});

describe('findUnknownGraphPatchKeys', () => {
  it('reports the naive-client mistakes with paths and allowed keys', () => {
    const raw = {
      patchId: 'p',
      targetPageId: 'archive',
      ops: [
        { op: 'add_node', label: 'A', geometry: { x: 1, y: 2, width: 3, height: 4 } },
        { op: 'update_node', id: 'a', x: 10, position: { x: 1, y: 2, z: 3 } },
        { op: 'add_edge', source: 'a', target: 'b', metadata: { extra: { anything: 'x' } }, stylePatch: { foo: 'bar' } },
        { op: 'nonexistent_op', whatever: 1 },
        { label: 'no op' },
      ],
    };
    const found = findUnknownGraphPatchKeys(raw);
    expect(found.map((f) => f.path)).toEqual([
      'patch.targetPageId',
      'patch.ops[0].geometry',
      'patch.ops[1].x',
      'patch.ops[1].position.z',
    ]);
    const geometry = found[1]!;
    expect(geometry.key).toBe('geometry');
    expect(geometry.op).toBe('add_node');
    expect(geometry.allowed).toEqual(Object.keys(GraphPatchOpSchema.optionsMap.get('add_node')!.shape));
    expect(found[0]!.allowed).toContain('pageId');
    expect(found[3]!.allowed).toEqual(['x', 'y']);

    const sentences = formatUnknownGraphPatchKeys(found);
    expect(sentences).toHaveLength(4);
    expect(sentences[0]).toContain('use pageId');
    expect(sentences[1]).toContain('patch.ops[0].geometry');
    expect(sentences[1]).toContain('use position {x,y} and size {width,height}');
    expect(sentences[1]).toContain('nearNodeId');
    expect(sentences[2]).toContain('use position {x,y} and size {width,height}');
    expect(sentences[3]).not.toContain('Hint');
  });

  it('returns an empty list for a clean patch (patch-level pageId is legal)', () => {
    expect(
      findUnknownGraphPatchKeys({
        patchId: 'p',
        pageId: 'page-1',
        mode: 'direct',
        ops: [
          { op: 'add_node', id: 'n', label: 'N', position: { x: 1, y: 2 }, size: { width: 3, height: 4 } },
          { op: 'add_edge', source: 'n', target: 'a', metadata: { extra: { k: 'v' } } },
          { op: 'add_page', name: 'P' },
        ],
      }),
    ).toEqual([]);
    expect(findUnknownGraphPatchKeys('not an object')).toEqual([]);
  });

  it('does not make GraphPatchSchema strict', () => {
    const parsed = GraphPatchSchema.parse({
      patchId: 'p',
      bogus: 1,
      ops: [{ op: 'add_node', label: 'A', geometry: {} }],
    });
    expect(parsed).not.toHaveProperty('bogus');
  });
});

describe('GRAPH_PATCH_JSON_SCHEMA', () => {
  const variants = (
    (GRAPH_PATCH_JSON_SCHEMA.properties.ops as JsonSchema).items as { oneOf: JsonSchema[] }
  ).oneOf;
  const byOp = new Map(
    variants.map((v) => [((v.properties as Record<string, JsonSchema>).op as { const: string }).const, v]),
  );

  it('describes the top level', () => {
    expect(GRAPH_PATCH_JSON_SCHEMA.type).toBe('object');
    expect(GRAPH_PATCH_JSON_SCHEMA.required).toEqual(['patchId', 'ops']);
    expect(GRAPH_PATCH_JSON_SCHEMA.additionalProperties).toBe(false);
    const props = GRAPH_PATCH_JSON_SCHEMA.properties;
    expect(props.pageId!.description).toMatch(/default page/);
    expect(props.patchId!.description).toMatch(/proposal id/);
    expect(props.mode).toMatchObject({ type: 'string', enum: ['draft', 'direct'], default: 'draft' });
    expect(props.mode!.description).toMatch(/draft \(default\)/);
    expect(props.ops).toMatchObject({ type: 'array', minItems: 1 });
    expect(props.baseRevision).toMatchObject({ type: 'integer', minimum: 0 });
    expect(JSON.parse(JSON.stringify(GRAPH_PATCH_JSON_SCHEMA))).toEqual(GRAPH_PATCH_JSON_SCHEMA);
  });

  it('lists every op variant with const, required and additionalProperties:false', () => {
    const opNames = GraphPatchOpSchema.options.map((o) => o.shape.op.value);
    expect([...byOp.keys()]).toEqual(opNames);
    for (const v of variants) {
      expect(v.additionalProperties).toBe(false);
      expect(v.type).toBe('object');
    }
    expect(byOp.get('add_node')!.required).toEqual(['op', 'label']);
    expect(byOp.get('add_edge')!.required).toEqual(['op', 'source', 'target']);
    expect(byOp.get('delete_node')!.required).toEqual(['op', 'id']);
    const addNodeProps = byOp.get('add_node')!.properties as Record<string, JsonSchema>;
    expect(addNodeProps.position).toMatchObject({
      type: 'object',
      required: ['x', 'y'],
      additionalProperties: false,
    });
    expect(addNodeProps.size).toMatchObject({
      properties: { width: { type: 'number', exclusiveMinimum: 0 } },
    });
    expect(addNodeProps.position!.description).toBeTruthy();
    expect(addNodeProps.nearNodeId!.description).toBeTruthy();
    expect(addNodeProps.direction).toMatchObject({ enum: ['right', 'down', 'left', 'up'] });
    expect(addNodeProps.stylePatch).toMatchObject({
      type: 'object',
      additionalProperties: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    });
    const addEdgeProps = byOp.get('add_edge')!.properties as Record<string, JsonSchema>;
    expect(addEdgeProps.source).toMatchObject({ type: 'string', minLength: 1, description: 'node ids on the same page' });
  });

  it('throws on unsupported zod constructs', () => {
    expect(() => zodToJsonSchema(z.union([z.string(), z.number()]))).toThrow(/unsupported/);
    expect(() => zodToJsonSchema(z.string().email())).toThrow(/unsupported/);
    expect(() => zodToJsonSchema(z.number().max(3))).toThrow(/unsupported/);
  });

  it('publishes optional theme, HITL metadata, connector kinds and waypoints', () => {
    expect(GRAPH_PATCH_JSON_SCHEMA.properties.themeId).toEqual({
      type: 'string', enum: ['product-flow', 'blueprint', 'high-contrast'],
    });
    expect(GRAPH_PATCH_JSON_SCHEMA.required).not.toContain('themeId');

    for (const op of ['add_node', 'update_node', 'add_edge', 'update_edge']) {
      const variant = byOp.get(op)!;
      const props = variant.properties as Record<string, JsonSchema>;
      expect(props.metadata).toMatchObject({
        properties: {
          actor_role: { type: 'string', enum: ['human', 'ai', 'hybrid', 'system'] },
          hitl_policy: { type: 'string', enum: ['auto', 'confirm', 'approve_required', 'escalate'] },
          trigger_type: { type: 'string' },
          fallback_action: { type: 'string' },
          sla: { type: 'string' },
        },
      });
      expect(props.metadata).not.toHaveProperty('required');
      if (!op.endsWith('_edge')) continue;
      expect(props.edgeKind).toEqual({ type: 'string' });
      expect(props.waypoints).toEqual({
        type: 'array',
        items: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
          additionalProperties: false,
        },
      });
      expect(variant.required).not.toContain('edgeKind');
      expect(variant.required).not.toContain('waypoints');
    }
  });
});

describe('dangling add_edge', () => {
  it('floats an unknown source to the left of the target, keeps intent, warns with other-page hint', () => {
    const res = applyGraphPatch(
      TWO_PAGE_XML,
      patch([{ op: 'add_edge', id: 'e1', source: 'old-1', target: 'b' }]),
      { activePageId: 'page-1' },
    );
    expect(res.warnings).toEqual([
      'add_edge "e1": source "old-1" does not exist on page "page-1"; edge created with a floating source end. "old-1" exists on page "archive" ("历史测试页") — set pageId on the op or patch if you meant that page.',
    ]);
    const container = findCellContainer(res.xml, 'page-1', 'e1')!;
    expect(container.name).toBe('object');
    expect(container.attrs.pending_source).toBe('old-1');
    expect(innerCell(container).attrs.source).toBeUndefined();
    expect(innerCell(container).attrs.target).toBe('b');
    // b is at x=400,y=100,h=60 → 160px to the left at vertical centre
    expect(terminalPoint(container, 'sourcePoint')).toEqual({ x: 240, y: 130 });

    const edge = res.snapshot.pages[0]!.edges.find((e) => e.id === 'e1')!;
    expect(edge.source).toBe('');
    expect(edge.target).toBe('b');
    expect(edge.metadata.extra?.pending_source).toBe('old-1');

    // pending attr and floating point survive parse -> serialize -> parse
    const xml2 = serializeCanvasSnapshot(res.snapshot);
    const reparsed = parseMxGraphXml(xml2).pages[0]!.edges.find((e) => e.id === 'e1')!;
    expect(reparsed.metadata.extra?.pending_source).toBe('old-1');
    expect(terminalPoint(findCellContainer(xml2, 'page-1', 'e1')!, 'sourcePoint')).toEqual({ x: 240, y: 130 });
  });

  it('floats an unknown target to the right of the source; no hint when nowhere else', () => {
    const res = applyGraphPatch(
      TWO_PAGE_XML,
      patch([{ op: 'add_edge', id: 'e2', source: 'a', target: 'ghost' }], { mode: 'direct' }),
    );
    expect(res.warnings).toEqual([
      'add_edge "e2": target "ghost" does not exist on page "page-1"; edge created with a floating target end.',
    ]);
    const container = findCellContainer(res.xml, 'page-1', 'e2')!;
    // direct mode without metadata still gets an <object> wrapper to carry intent
    expect(container.name).toBe('object');
    expect(container.attrs.pending_target).toBe('ghost');
    expect(innerCell(container).attrs.source).toBe('a');
    expect(innerCell(container).attrs.target).toBeUndefined();
    // a at x=100,w=120,y=100,h=60 → 220 + 160 = 380, y=130
    expect(terminalPoint(container, 'targetPoint')).toEqual({ x: 380, y: 130 });
    const reparsed = parseMxGraphXml(res.xml).pages[0]!.edges.find((e) => e.id === 'e2')!;
    expect(reparsed.metadata.extra?.pending_target).toBe('ghost');
  });

  it('treats non-vertex ids (layers/edges) as unresolved and draws a stub when both ends dangle', () => {
    const res = applyGraphPatch(
      TWO_PAGE_XML,
      patch([{ op: 'add_edge', id: 'e3', source: 'x1', target: '1' }]),
    );
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings[1]).toContain('target "1" does not exist');
    const container = findCellContainer(res.xml, 'page-1', 'e3')!;
    const cell = innerCell(container);
    expect(cell.attrs.source).toBeUndefined();
    expect(cell.attrs.target).toBeUndefined();
    const sp = terminalPoint(container, 'sourcePoint')!;
    const tp = terminalPoint(container, 'targetPoint')!;
    expect(tp.x - sp.x).toBe(160);
    expect(tp.y).toBe(sp.y);
    expect(container.attrs.pending_source).toBe('x1');
    expect(container.attrs.pending_target).toBe('1');

    const edge = res.snapshot.pages[0]!.edges.find((e) => e.id === 'e3');
    expect(edge).toBeDefined();
    expect(edge!.metadata.extra).toMatchObject({ pending_source: 'x1', pending_target: '1' });
    const reparsed = parseMxGraphXml(serializeCanvasSnapshot(res.snapshot)).pages[0]!.edges.find(
      (e) => e.id === 'e3',
    );
    expect(reparsed?.metadata.extra).toMatchObject({ pending_source: 'x1', pending_target: '1' });
  });

  it('leaves edges with both ends resolved byte-for-byte unchanged', () => {
    const res = applyGraphPatchToXml(
      TWO_PAGE_XML,
      patch([{ op: 'add_edge', id: 'ok', source: 'a', target: 'b' }]),
    );
    expect(res.warnings).toEqual([]);
    expect(res.xml).toContain(
      '<object id="ok" label="" qbotdraw_proposal="1" status="draft" proposal_id="p1"><mxCell style="',
    );
    const container = findCellContainer(res.xml, 'page-1', 'ok')!;
    const cell = innerCell(container);
    expect(Object.keys(cell.attrs)).toEqual(['style', 'edge', 'parent', 'source', 'target']);
    expect(findChildElement(cell, 'mxGeometry')!.children).toEqual([]);
    expect(container.attrs.pending_source).toBeUndefined();

    const direct = applyGraphPatchToXml(
      TWO_PAGE_XML,
      patch([{ op: 'add_edge', id: 'ok2', source: 'a', target: 'b' }], { mode: 'direct' }),
    );
    expect(direct.xml).toMatch(
      /<mxCell id="ok2" style="[^"]*" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"\/><\/mxCell>/,
    );
  });
});

describe('update_edge and accept_proposal with floating ends', () => {
  const dangling = applyGraphPatchToXml(
    TWO_PAGE_XML,
    patch([{ op: 'add_edge', id: 'e1', source: 'a', target: 'ghost' }]),
  ).xml;

  it('update_edge resolving a pending end sets the attr and clears pending + point', () => {
    const res = applyGraphPatch(dangling, patch([{ op: 'update_edge', id: 'e1', target: 'b' }]));
    expect(res.warnings).toEqual([]);
    const container = findCellContainer(res.xml, 'page-1', 'e1')!;
    expect(innerCell(container).attrs.target).toBe('b');
    expect(container.attrs.pending_target).toBeUndefined();
    expect(terminalPoint(container, 'targetPoint')).toBeUndefined();
    const edge = res.snapshot.pages[0]!.edges.find((e) => e.id === 'e1')!;
    expect(edge.target).toBe('b');
    expect(edge.metadata.extra?.pending_target).toBeUndefined();
  });

  it('update_edge to an unresolved id floats that end with a warning', () => {
    const res = applyGraphPatchToXml(
      TWO_PAGE_XML,
      patch([
        { op: 'add_edge', id: 'e9', source: 'a', target: 'b' },
        { op: 'update_edge', id: 'e9', source: 'old-1' },
      ]),
    );
    expect(res.warnings).toEqual([
      'update_edge "e9": source "old-1" does not exist on page "page-1"; edge now has a floating source end. "old-1" exists on page "archive" ("历史测试页") — set pageId on the op or patch if you meant that page.',
    ]);
    const container = findCellContainer(res.xml, 'page-1', 'e9')!;
    expect(innerCell(container).attrs.source).toBeUndefined();
    expect(container.attrs.pending_source).toBe('old-1');
    expect(terminalPoint(container, 'sourcePoint')).toEqual({ x: 240, y: 130 });
  });

  it('accept_proposal succeeds but warns about floating ends', () => {
    const res = applyGraphPatchToXml(dangling, patch([{ op: 'accept_proposal', proposalId: 'p1' }]));
    expect(res.appliedOps).toBe(1);
    expect(res.warnings).toEqual([
      'accept_proposal: edge "e1" was accepted with a floating target end (intended "ghost").',
    ]);
    const container = findCellContainer(res.xml, 'page-1', 'e1')!;
    expect(container.attrs.status).toBe('confirmed');
    expect(container.attrs.pending_target).toBe('ghost');
  });
});
