import { describe, expect, it } from 'vitest';
import {
  applyGraphPatch,
  applyGraphPatchToXml,
  CanvasSnapshotSchema,
  cleanHumanAnnotationLabel,
  CompressedDiagramError,
  createEmptyDesignContext,
  createEmptyMxFileXml,
  DesignContextDocumentSchema,
  EmbedPluginMessageSchema,
  extractSelectionContext,
  findUnknownGraphPatchKeys,
  formatDesignContextForLlm,
  formatSnapshotForLlm,
  formatUnknownGraphPatchKeys,
  GraphPatchSchema,
  makeRpcError,
  makeRpcNotification,
  makeRpcRequest,
  makeRpcResult,
  mergeStyle,
  parseMxGraphXml,
  parseStyle,
  parseXml,
  QBOTDRAW_MCP_TOOLS,
  RPC_METHODS,
  serializeCanvasSnapshot,
  serializeStyle,
  serializeXml,
  WsMessageSchema,
} from '../src/index.js';

const SAMPLE_MXFILE = `<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="app.diagrams.net" compressed="false">
  <diagram id="arch-v1" name="Architecture V1">
    <mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" page="1" pageScale="1" pageWidth="850" pageHeight="1100">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <object label="API Gateway" code_ref="src/gateway.ts:12" status="confirmed" spec="Rate limit 1k rps" custom_team="platform" id="n-gw">
          <mxCell style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;" vertex="1" parent="1">
            <mxGeometry x="100" y="120" width="160" height="60" as="geometry"/>
          </mxCell>
        </object>
        <mxCell id="n-auth" value="Auth &amp; Session" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
          <mxGeometry x="340" y="120" width="150" height="60" as="geometry"/>
        </mxCell>
        <mxCell id="n-db" value="Postgres" style="shape=cylinder3;whiteSpace=wrap;html=1;" vertex="1" parent="1">
          <mxGeometry x="580" y="110" width="120" height="80" as="geometry"/>
        </mxCell>
        <mxCell id="e-1" value="verify JWT" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;" edge="1" parent="1" source="n-gw" target="n-auth">
          <mxGeometry relative="1" as="geometry">
            <Array as="points">
              <mxPoint x="295" y="150"/>
            </Array>
          </mxGeometry>
        </mxCell>
        <mxCell id="e-2" value="query user" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="n-auth" target="n-db">
          <mxGeometry relative="1" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

describe('XML parser & serializer', () => {
  it('round-trips XML entities, comments, CDATA, and nested attributes safely', () => {
    const src = `<?xml version="1.0" encoding="UTF-8"?><!-- header --><root attr="a &amp; &lt;b&gt; &quot;c&quot;&#xa;line2"><child><![CDATA[<raw>&]]></child></root>`;
    const doc = parseXml(src);
    expect(doc.root.attrs.attr).toBe('a & <b> "c"\nline2');
    const serialized = serializeXml(doc);
    const reparsed = parseXml(serialized);
    expect(reparsed.root.attrs.attr).toBe('a & <b> "c"\nline2');
    expect(serialized).toContain('<![CDATA[<raw>&]]>');
  });
});

describe('Style utilities', () => {
  it('parses, merges, and removes draw.io style keys cleanly', () => {
    const parsed = parseStyle('rhombus;whiteSpace=wrap;html=1;dashed=1;strokeColor=#7c3aed;');
    expect(parsed.rhombus).toBe('');
    expect(parsed.dashed).toBe('1');
    const merged = mergeStyle('rhombus;whiteSpace=wrap;dashed=1;', {
      dashed: null,
      fillColor: '#ffffff',
    });
    expect(merged).not.toContain('dashed');
    expect(merged).toContain('rhombus;');
    expect(merged).toContain('fillColor=#ffffff;');
    expect(serializeStyle(parseStyle(merged))).toBe(merged);
  });
});

describe('mxGraph XML <-> CanvasSnapshot codec', () => {
  it('parses <mxfile> with <object> metadata, custom extra attrs, and geometry', () => {
    const snap = parseMxGraphXml(SAMPLE_MXFILE, {
      selectedIds: ['n-gw'],
      revision: 3,
      docTitle: 'Payment Arch',
    });

    expect(snap.activePageId).toBe('arch-v1');
    expect(snap.revision).toBe(3);
    expect(snap.pages).toHaveLength(1);

    const page = snap.pages[0]!;
    expect(page.layers).toHaveLength(1);
    expect(page.nodes).toHaveLength(3);
    expect(page.edges).toHaveLength(2);

    const gw = page.nodes.find((n) => n.id === 'n-gw')!;
    expect(gw.label).toBe('API Gateway');
    expect(gw.metadata.code_ref).toBe('src/gateway.ts:12');
    expect(gw.metadata.status).toBe('confirmed');
    expect(gw.metadata.spec).toBe('Rate limit 1k rps');
    expect(gw.metadata.extra).toEqual({ custom_team: 'platform' });
    expect(gw.geometry).toEqual({ x: 100, y: 120, width: 160, height: 60 });

    const auth = page.nodes.find((n) => n.id === 'n-auth')!;
    expect(auth.label).toBe('Auth & Session');

    const db = page.nodes.find((n) => n.id === 'n-db')!;
    expect(db.kind).toBe('database');
  });

  it('parses standalone <mxGraphModel> as well as full <mxfile>', () => {
    const standalone = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="Node A" vertex="1" parent="1"><mxGeometry x="10" y="20" width="100" height="50" as="geometry"/></mxCell></root></mxGraphModel>`;
    const snap = parseMxGraphXml(standalone);
    expect(snap.pages[0]!.nodes[0]!.label).toBe('Node A');
  });

  it('throws CompressedDiagramError on compressed diagram without decompress hook', () => {
    const compressed = `<mxfile><diagram id="d1" name="Compressed">eJzT0yMAAGTvBe8=</diagram></mxfile>`;
    expect(() => parseMxGraphXml(compressed)).toThrow(CompressedDiagramError);

    const withHook = parseMxGraphXml(compressed, {
      decompress: () =>
        `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="x1" value="Inflated" vertex="1" parent="1"><mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell></root></mxGraphModel>`,
    });
    expect(withHook.pages[0]!.nodes[0]!.label).toBe('Inflated');
  });

  it('round-trips CanvasSnapshot -> XML -> CanvasSnapshot preserving semantics', () => {
    const snap1 = parseMxGraphXml(SAMPLE_MXFILE, { selectedIds: ['n-gw'] });
    const xml = serializeCanvasSnapshot(snap1);
    const snap2 = parseMxGraphXml(xml, { selectedIds: ['n-gw'] });
    expect(CanvasSnapshotSchema.parse(snap2).pages[0]!.nodes.length).toBe(3);
    expect(snap2.pages[0]!.nodes.find((n) => n.id === 'n-gw')!.metadata).toEqual(
      snap1.pages[0]!.nodes.find((n) => n.id === 'n-gw')!.metadata,
    );
  });
});

describe('Non-destructive GraphPatch applier', () => {
  it('preserves existing coordinates, <mxGeometry> waypoints, and <object> attrs on update', () => {
    const { xml, snapshot } = applyGraphPatch(SAMPLE_MXFILE, {
      schemaVersion: '1.0',
      patchId: 'p-update-1',
      mode: 'direct',
      ops: [
        {
          op: 'update_node',
          id: 'n-gw',
          label: 'Edge API Gateway',
          metadata: { owner: 'infra' },
        },
        {
          op: 'update_node',
          id: 'n-auth',
          metadata: { code_ref: 'src/auth.ts', status: 'confirmed' },
        },
        {
          op: 'update_edge',
          id: 'e-1',
          label: 'verify OIDC JWT',
        },
      ],
    });

    // Existing coordinates & untouched custom attributes remain intact
    const gw = snapshot.pages[0]!.nodes.find((n) => n.id === 'n-gw')!;
    expect(gw.label).toBe('Edge API Gateway');
    expect(gw.geometry).toEqual({ x: 100, y: 120, width: 160, height: 60 });
    expect(gw.metadata.code_ref).toBe('src/gateway.ts:12');
    expect(gw.metadata.spec).toBe('Rate limit 1k rps');
    expect(gw.metadata.owner).toBe('infra');
    expect(gw.metadata.extra).toEqual({ custom_team: 'platform' });

    // Bare mxCell promoted to <object> keeps its coordinates
    const auth = snapshot.pages[0]!.nodes.find((n) => n.id === 'n-auth')!;
    expect(auth.geometry).toEqual({ x: 340, y: 120, width: 150, height: 60 });
    expect(auth.metadata.code_ref).toBe('src/auth.ts');

    // Edge waypoints (<Array as="points"><mxPoint .../></Array>) preserved verbatim!
    expect(xml).toContain('<Array as="points">');
    expect(xml).toContain('<mxPoint x="295" y="150"/>');
    expect(snapshot.pages[0]!.edges.find((e) => e.id === 'e-1')!.label).toBe('verify OIDC JWT');
  });

  it('adds dashed draft proposals, accepts one, and rejects another cleanly', () => {
    const step1 = applyGraphPatch(SAMPLE_MXFILE, {
      schemaVersion: '1.0',
      patchId: 'prop-cache',
      author: 'claude',
      mode: 'draft',
      ops: [
        {
          op: 'add_node',
          id: 'n-redis',
          label: 'Redis Cache',
          kind: 'database',
          nearNodeId: 'n-auth',
          direction: 'down',
          metadata: { spec: 'TTL 60s token cache' },
        },
        {
          op: 'add_edge',
          id: 'e-cache',
          source: 'n-auth',
          target: 'n-redis',
          label: 'lookup',
        },
        {
          op: 'add_node',
          id: 'n-reject-me',
          label: 'Kafka Bus',
          kind: 'queue',
          proposalId: 'prop-kafka',
        },
      ],
    });

    const redis = step1.snapshot.pages[0]!.nodes.find((n) => n.id === 'n-redis')!;
    expect(redis.isProposal).toBe(true);
    expect(redis.metadata.status).toBe('draft');
    expect(redis.metadata.proposal_id).toBe('prop-cache');
    expect(redis.style).toContain('dashed=1');
    // Auto-placed below n-auth (y = 120 + 60 + 80 = 260)
    expect(redis.geometry!.y).toBe(260);

    // Accept prop-cache and reject prop-kafka
    const step2 = applyGraphPatch(step1.xml, {
      schemaVersion: '1.0',
      patchId: 'p-decide',
      mode: 'direct',
      ops: [
        { op: 'accept_proposal', proposalId: 'prop-cache' },
        { op: 'reject_proposal', proposalId: 'prop-kafka' },
      ],
    });

    const acceptedRedis = step2.snapshot.pages[0]!.nodes.find((n) => n.id === 'n-redis')!;
    expect(acceptedRedis.isProposal).toBeUndefined();
    expect(acceptedRedis.metadata.status).toBe('confirmed');
    expect(acceptedRedis.style).not.toContain('dashed=1');
    expect(acceptedRedis.style).toContain('fillColor=#d5e8d4'); // database preset restored

    const acceptedEdge = step2.snapshot.pages[0]!.edges.find((e) => e.id === 'e-cache')!;
    expect(acceptedEdge.isProposal).toBeUndefined();
    expect(acceptedEdge.style).not.toContain('dashed=1');

    expect(step2.snapshot.pages[0]!.nodes.find((n) => n.id === 'n-reject-me')).toBeUndefined();
    // Base nodes completely preserved
    expect(step2.snapshot.pages[0]!.nodes.find((n) => n.id === 'n-gw')).toBeDefined();
  });

  it('isolates multi-agent review notes on color-coded overlay layers without touching base layer', () => {
    const res = applyGraphPatch(SAMPLE_MXFILE, {
      schemaVersion: '1.0',
      patchId: 'rev-1',
      mode: 'direct',
      ops: [
        {
          op: 'add_review_note',
          targetId: 'n-gw',
          agent: 'Claude',
          severity: 'warning',
          title: 'Single point of failure',
          body: 'Add circuit breaker before Auth service.',
        },
        {
          op: 'add_review_note',
          targetId: 'n-auth',
          agent: 'DeepSeek',
          severity: 'suggestion',
          body: 'Cache JWKS keys locally.',
        },
      ],
    });

    const page = res.snapshot.pages[0]!;
    const reviewLayers = page.layers.filter((l) => l.kind === 'review');
    expect(reviewLayers.map((l) => l.id)).toEqual([
      'layer-review-claude',
      'layer-review-deepseek',
    ]);
    expect(reviewLayers[0]!.color).toBe('#ea580c');
    expect(reviewLayers[1]!.color).toBe('#4f46e5');

    // Review notes + connectors live strictly on their own review layer
    const claudeNotes = page.nodes.filter((n) => n.layerId === 'layer-review-claude');
    expect(claudeNotes).toHaveLength(1);
    expect(claudeNotes[0]!.isReviewNote).toBe(true);
    expect(claudeNotes[0]!.metadata.target_id).toBe('n-gw');

    const claudeLinks = page.edges.filter((e) => e.layerId === 'layer-review-claude');
    expect(claudeLinks).toHaveLength(1);
    expect(claudeLinks[0]!.target).toBe('n-gw');

    // Base layer still has exactly the original 3 nodes & 2 edges
    expect(page.nodes.filter((n) => n.layerId === '1')).toHaveLength(3);
    expect(page.edges.filter((e) => e.layerId === '1')).toHaveLength(2);
  });

  it('supports delete_node with cascadeEdges and add_page cloning for Multi-Page comparison', () => {
    const res = applyGraphPatch(SAMPLE_MXFILE, {
      schemaVersion: '1.0',
      patchId: 'p-compare',
      mode: 'direct',
      ops: [
        { op: 'add_page', id: 'arch-v2', name: 'Option B (Event-Driven)', cloneFromPageId: 'arch-v1' },
        { op: 'delete_node', pageId: 'arch-v2', id: 'n-db', cascadeEdges: true },
        { op: 'add_node', pageId: 'arch-v2', id: 'n-mq', label: 'Event Bus', kind: 'queue' },
      ],
    });

    expect(res.snapshot.pages).toHaveLength(2);
    const v1 = res.snapshot.pages.find((p) => p.id === 'arch-v1')!;
    const v2 = res.snapshot.pages.find((p) => p.id === 'arch-v2')!;

    // V1 untouched
    expect(v1.nodes.some((n) => n.id === 'n-db')).toBe(true);
    expect(v1.edges.some((e) => e.id === 'e-2')).toBe(true);

    // V2 has n-db and its incident edge e-2 removed, plus n-mq added
    expect(v2.nodes.some((n) => n.id === 'n-db')).toBe(false);
    expect(v2.edges.some((e) => e.id === 'e-2')).toBe(false);
    expect(v2.nodes.some((n) => n.id === 'n-mq')).toBe(true);
  });

  it('prevents reject_proposal from deleting confirmed cells', () => {
    const res = applyGraphPatchToXml(SAMPLE_MXFILE, {
      schemaVersion: '1.0',
      patchId: 'p-safe',
      mode: 'direct',
      ops: [{ op: 'reject_proposal', ids: ['n-gw'] }],
    });
    expect(res.deletedIds).toEqual([]);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(parseMxGraphXml(res.xml).pages[0]!.nodes.some((n) => n.id === 'n-gw')).toBe(true);
  });

  it('bootstraps from createEmptyMxFileXml cleanly', () => {
    const empty = createEmptyMxFileXml('Blank');
    const res = applyGraphPatch(empty, {
      schemaVersion: '1.0',
      patchId: 'p-init',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n1', label: 'Start', kind: 'process' }],
    });
    expect(res.snapshot.pages[0]!.nodes).toHaveLength(1);
    expect(res.snapshot.pages[0]!.nodes[0]!.label).toBe('Start');
  });

  it('persists proposal_summary on draft patches and cleans it on accept_proposal', () => {
    const drafted = applyGraphPatch(SAMPLE_MXFILE, {
      schemaVersion: '1.0',
      patchId: 'split-cua',
      author: 'Codex',
      summary: '把接入方式拆成 CLI 和 MCP',
      mode: 'draft',
      ops: [
        { op: 'add_node', id: 'n-cli', label: 'CLI 接入', kind: 'service' },
        { op: 'add_edge', id: 'e-cli', source: 'n-gw', target: 'n-cli', label: 'spawn' },
      ],
    });

    const node = drafted.snapshot.pages[0]!.nodes.find((n) => n.id === 'n-cli')!;
    const edge = drafted.snapshot.pages[0]!.edges.find((e) => e.id === 'e-cli')!;
    expect(node.metadata.proposal_summary).toBe('把接入方式拆成 CLI 和 MCP');
    expect(edge.metadata.proposal_summary).toBe('把接入方式拆成 CLI 和 MCP');

    const accepted = applyGraphPatch(drafted.xml, {
      schemaVersion: '1.0',
      patchId: 'acc-split',
      mode: 'direct',
      ops: [{ op: 'accept_proposal', proposalId: 'split-cua' }],
    });
    const acceptedNode = accepted.snapshot.pages[0]!.nodes.find((n) => n.id === 'n-cli')!;
    expect(acceptedNode.metadata.status).toBe('confirmed');
    expect(acceptedNode.metadata.proposal_summary).toBeUndefined();
  });
});

describe('Selection-as-Context extraction', () => {
  it('extracts selected nodes, 1-hop neighbors, connecting edges, and LLM markdown summary', () => {
    const snap = parseMxGraphXml(SAMPLE_MXFILE, { selectedIds: ['n-gw'] });
    const ctx = extractSelectionContext(snap);

    expect(ctx.selectedNodeIds).toEqual(['n-gw']);
    expect(ctx.neighborNodes.map((n) => n.id)).toEqual(['n-auth']);
    expect(ctx.connectingEdges.map((e) => e.id)).toEqual(['e-1']);
    // n-db is 2 hops away from n-gw, so excluded from 1-hop context
    expect(ctx.neighborNodes.some((n) => n.id === 'n-db')).toBe(false);
    expect(ctx.summary).toContain('code_ref=src/gateway.ts:12');
    expect(ctx.summary).toContain('1-Hop Neighbor Nodes');

    const fullMd = formatSnapshotForLlm(snap);
    expect(fullMd).toContain('Postgres');
    expect(fullMd).toContain('n-gw -> n-auth');
  });
});

describe('WebSocket JSON-RPC schemas & helpers', () => {
  it('validates requests, notifications, results, and errors', () => {
    const req = makeRpcRequest(1, RPC_METHODS.CHAT_SEND, { requestId: 'r1', prompt: 'Review' });
    const notif = makeRpcNotification(RPC_METHODS.CHAT_DELTA, { requestId: 'r1', delta: 'Hi' });
    const res = makeRpcResult(1, { ok: true });
    const err = makeRpcError(1, -32602, 'Invalid params');

    expect(WsMessageSchema.parse(req)).toEqual(req);
    expect(WsMessageSchema.parse(notif)).toEqual(notif);
    expect(WsMessageSchema.parse(res)).toEqual(res);
    expect(WsMessageSchema.parse(err)).toEqual(err);

    expect(() =>
      GraphPatchSchema.parse({
        schemaVersion: '1.0',
        patchId: 'bad',
        ops: [], // empty ops rejected
      }),
    ).toThrow();
  });

  it('enforces readOnlyHint annotations on MCP tools for qbot ReplayPolicy safety', () => {
    const byName = new Map(QBOTDRAW_MCP_TOOLS.map((t) => [t.name, t]));
    expect(byName.get('get_canvas_snapshot')?.annotations.readOnlyHint).toBe(true);
    expect(byName.get('get_selection_context')?.annotations.readOnlyHint).toBe(true);
    expect(byName.get('list_pages')?.annotations.readOnlyHint).toBe(true);
    expect(byName.get('get_review_notes')?.annotations.readOnlyHint).toBe(true);
    expect(byName.get('export_canvas_image')?.annotations.readOnlyHint).toBe(true);

    expect(byName.get('propose_patch')?.annotations.readOnlyHint).toBe(false);
    expect(byName.get('apply_patch')?.annotations.readOnlyHint).toBe(false);
    expect(byName.get('add_review_note')?.annotations.readOnlyHint).toBe(false);
    expect(byName.get('accept_proposal')?.annotations.readOnlyHint).toBe(false);
    expect(byName.get('reject_proposal')?.annotations.readOnlyHint).toBe(false);
    expect(byName.get('get_design_context')?.annotations.readOnlyHint).toBe(true);
    expect(byName.get('sync_design_context')?.annotations.readOnlyHint).toBe(false);

    const embedMsg = EmbedPluginMessageSchema.parse({
      type: 'qbotdraw:selection_changed',
      pageId: 'arch-v1',
      selectedIds: ['n-gw', 'n-auth'],
    });
    expect(embedMsg.type).toBe('qbotdraw:selection_changed');
  });

  it('adds bound and unbound human annotations, tracks dynamic arrow re-binding, and formats HUMAN_OPINION for LLM', () => {
    const empty = createEmptyMxFileXml('Arch');
    const seeded = applyGraphPatch(empty, {
      schemaVersion: '1.0',
      patchId: 'seed-arch',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'n-gw', label: 'IM Gateway', kind: 'service' },
        { op: 'add_node', id: 'n-redis', label: 'Redis Cache', kind: 'database' },
      ],
    });

    const withAnnotations = applyGraphPatch(seeded.xml, {
      schemaVersion: '1.0',
      patchId: 'human-ann',
      mode: 'direct',
      ops: [
        {
          op: 'add_human_annotation',
          id: 'h-bound',
          targetId: 'n-gw',
          text: '这里需要加连接限流',
          tag: 'human_opinion',
        },
        {
          op: 'add_human_annotation',
          id: 'h-free',
          text: '待拖动指向具体模块',
          position: { x: 420, y: 200 },
        },
      ],
    });

    const page = withAnnotations.snapshot.pages[0]!;
    const boundNode = page.nodes.find((n) => n.id === 'h-bound')!;
    const freeNode = page.nodes.find((n) => n.id === 'h-free')!;
    expect(boundNode.isHumanAnnotation).toBe(true);
    expect(boundNode.metadata.target_id).toBe('n-gw');
    expect(boundNode.metadata.tags).toEqual(['human_opinion']);
    expect(boundNode.metadata.owner).toBe('user');
    expect(freeNode.isHumanAnnotation).toBe(true);
    expect(freeNode.metadata.target_id).toBeUndefined();

    const freeArrow = page.edges.find((e) => e.source === 'h-free' && e.isHumanConnector)!;
    expect(freeArrow).toBeDefined();
    expect(freeArrow.target).toBe('');

    const llmText = formatSnapshotForLlm(withAnnotations.snapshot);
    expect(llmText).toContain('Human Opinions / User Annotations (2 total, 2 open)');
    expect(llmText).toContain('points to [n-gw] "IM Gateway"');
    expect(llmText).toContain('这里需要加连接限流');
    expect(llmText).toContain('HUMAN_OPINION');
    expect(llmText).toContain('tags=[human_opinion]');

    // Simulate user dragging the unbound arrow tip onto n-redis inside Draw.io
    const reboundXml = withAnnotations.xml.replace(
      `source="h-free"`,
      `source="h-free" target="n-redis"`,
    );
    const reparsed = parseMxGraphXml(reboundXml);
    const updatedFreeNode = reparsed.pages[0]!.nodes.find((n) => n.id === 'h-free')!;
    expect(updatedFreeNode.metadata.target_id).toBe('n-redis');

    expect(boundNode.metadata.human_state).toBe('draft');
    // Verify Draw.io HTML entity / div markup cleanup on human annotation labels
    expect(cleanHumanAnnotationLabel('把这个放大一些<div><br></div>')).toBe('把这个放大一些');
    expect(cleanHumanAnnotationLabel('&nbsp;')).toBe('');
    const htmlEditedXml = withAnnotations.xml.replace(
      '这里需要加连接限流',
      '把这个放大一些&lt;div&gt;&lt;br&gt;&lt;/div&gt;',
    );
    const htmlLlmText = formatSnapshotForLlm(parseMxGraphXml(htmlEditedXml));
    expect(htmlLlmText).toContain('"把这个放大一些"');
    expect(htmlLlmText).not.toContain('<div>');
  });

  it('controls zOrder precisely for zones vs regular nodes, preserves nested zone ordering, and keeps custom draft group fills', () => {
    const seeded = applyGraphPatch(createEmptyMxFileXml('Zones'), {
      schemaVersion: '1.0',
      patchId: 'seed',
      mode: 'direct',
      ops: [
        {
          op: 'add_node',
          id: 'n-biz',
          label: 'Business Service',
          kind: 'service',
          position: { x: 200, y: 200 },
          size: { width: 160, height: 64 },
        },
        // 1. Overlapping regular node stays at top by default
        {
          op: 'add_node',
          id: 'n-overlay',
          label: 'Overlay Card',
          kind: 'generic',
          position: { x: 210, y: 210 },
          size: { width: 100, height: 40 },
        },
        // 2. Group on empty canvas without zOrder stays in normal order (not pushed to back)
        {
          op: 'add_node',
          id: 'zone-empty',
          label: 'Empty Zone',
          kind: 'group',
          position: { x: 800, y: 800 },
          size: { width: 200, height: 150 },
        },
      ],
    });
    expect(seeded.snapshot.pages[0]!.nodes.map((n) => n.id)).toEqual([
      'n-biz',
      'n-overlay',
      'zone-empty',
    ]);

    // 3. Overlapping group without zOrder auto-places behind overlapped regular nodes
    const autoZone = applyGraphPatch(seeded.xml, {
      schemaVersion: '1.0',
      patchId: 'auto-zone',
      mode: 'direct',
      ops: [
        {
          op: 'add_node',
          id: 'zone-auto',
          label: 'Auto Partition',
          kind: 'group',
          position: { x: 150, y: 150 },
          size: { width: 300, height: 200 },
        },
      ],
    });
    expect(autoZone.snapshot.pages[0]!.nodes.map((n) => n.id)).toEqual([
      'zone-auto',
      'n-biz',
      'n-overlay',
      'zone-empty',
    ]);

    // 4a. Nested zones: outer first, then inner -> [outer, inner, n-biz]
    const nestedOuterFirst = applyGraphPatch(seeded.xml, {
      schemaVersion: '1.0',
      patchId: 'nested-1',
      mode: 'direct',
      ops: [
        {
          op: 'add_node',
          id: 'zone-outer',
          label: 'Outer',
          kind: 'group',
          position: { x: 100, y: 100 },
          size: { width: 500, height: 400 },
        },
        {
          op: 'add_node',
          id: 'zone-inner',
          label: 'Inner',
          kind: 'group',
          position: { x: 160, y: 160 },
          size: { width: 280, height: 200 },
        },
      ],
    });
    const orderOuterFirst = nestedOuterFirst.snapshot.pages[0]!.nodes.map((n) => n.id);
    expect(orderOuterFirst.indexOf('zone-outer')).toBeLessThan(orderOuterFirst.indexOf('zone-inner'));
    expect(orderOuterFirst.indexOf('zone-inner')).toBeLessThan(orderOuterFirst.indexOf('n-biz'));

    // 4b. Nested zones: inner first, then outer -> still [outer, inner, n-biz]
    const nestedInnerFirst = applyGraphPatch(seeded.xml, {
      schemaVersion: '1.0',
      patchId: 'nested-2',
      mode: 'direct',
      ops: [
        {
          op: 'add_node',
          id: 'zone-inner',
          label: 'Inner',
          kind: 'group',
          position: { x: 160, y: 160 },
          size: { width: 280, height: 200 },
        },
        {
          op: 'add_node',
          id: 'zone-outer',
          label: 'Outer',
          kind: 'group',
          position: { x: 100, y: 100 },
          size: { width: 500, height: 400 },
        },
      ],
    });
    const orderInnerFirst = nestedInnerFirst.snapshot.pages[0]!.nodes.map((n) => n.id);
    expect(orderInnerFirst.indexOf('zone-outer')).toBeLessThan(orderInnerFirst.indexOf('zone-inner'));
    expect(orderInnerFirst.indexOf('zone-inner')).toBeLessThan(orderInnerFirst.indexOf('n-biz'));

    // 5. Explicit zOrder front/back on add_node & update_node, and update_node without zOrder preserves order
    const explicitOrder = applyGraphPatch(seeded.xml, {
      schemaVersion: '1.0',
      patchId: 'explicit-order',
      mode: 'direct',
      ops: [
        {
          op: 'add_node',
          id: 'zone-front',
          label: 'Front Highlight',
          kind: 'group',
          position: { x: 180, y: 180 },
          size: { width: 200, height: 120 },
          zOrder: 'front',
        },
        {
          op: 'add_node',
          id: 'backdrop-generic',
          label: 'Generic Backdrop',
          kind: 'generic',
          position: { x: 140, y: 140 },
          size: { width: 320, height: 220 },
          zOrder: 'back',
        },
        // Update without zOrder should keep backdrop-generic at the back
        {
          op: 'update_node',
          id: 'backdrop-generic',
          label: 'Generic Backdrop Updated',
        },
      ],
    });
    expect(explicitOrder.snapshot.pages[0]!.nodes.map((n) => n.id)).toEqual([
      'backdrop-generic',
      'n-biz',
      'n-overlay',
      'zone-empty',
      'zone-front',
    ]);

    const reordered = applyGraphPatch(explicitOrder.xml, {
      schemaVersion: '1.0',
      patchId: 'reorder-existing',
      mode: 'direct',
      ops: [
        { op: 'update_node', id: 'zone-front', zOrder: 'back' },
        { op: 'update_node', id: 'backdrop-generic', zOrder: 'front' },
      ],
    });
    expect(reordered.snapshot.pages[0]!.nodes.map((n) => n.id)).toEqual([
      'zone-front',
      'n-biz',
      'n-overlay',
      'zone-empty',
      'backdrop-generic',
    ]);

    // 6. Draft group with custom fillColor keeps its custom fill (not opaque #f5f3ff) before and after accept
    const draftedGroup = applyGraphPatch(seeded.xml, {
      schemaVersion: '1.0',
      patchId: 'draft-zone',
      mode: 'draft',
      ops: [
        {
          op: 'add_node',
          id: 'zone-draft',
          label: 'DMZ Zone',
          kind: 'group',
          position: { x: 150, y: 150 },
          size: { width: 300, height: 200 },
          stylePatch: { fillColor: '#e0f2fe', fillOpacity: '40', strokeColor: '#0284c7' },
          zOrder: 'back',
        },
      ],
    });
    const draftedNode = draftedGroup.snapshot.pages[0]!.nodes.find((n) => n.id === 'zone-draft')!;
    expect(draftedNode.style).toContain('dashed=1');
    expect(draftedNode.style).toContain('fillColor=#e0f2fe');
    expect(draftedNode.style).not.toContain('#f5f3ff');

    const acceptedGroup = applyGraphPatch(draftedGroup.xml, {
      schemaVersion: '1.0',
      patchId: 'acc-zone',
      mode: 'direct',
      ops: [{ op: 'accept_proposal', proposalId: 'draft-zone' }],
    });
    const acceptedNode = acceptedGroup.snapshot.pages[0]!.nodes.find((n) => n.id === 'zone-draft')!;
    expect(acceptedNode.style).not.toContain('dashed=1');
    expect(acceptedNode.style).toContain('fillColor=#e0f2fe');

    // 7. Unknown-key hint suggests zOrder for zIndex / toBack
    const unknownKeys = findUnknownGraphPatchKeys({
      schemaVersion: '1.0',
      patchId: 'bad-keys',
      ops: [
        { op: 'add_node', label: 'Z1', zIndex: 0 },
        { op: 'update_node', id: 'n-biz', toBack: true },
      ],
    });
    const hints = formatUnknownGraphPatchKeys(unknownKeys);
    expect(hints).toHaveLength(2);
    expect(hints[0]).toContain('use zOrder ("back" | "front")');
    expect(hints[1]).toContain('use zOrder ("back" | "front")');
  });

  it('formats Shared Design Context for LLMs with document brief, active page notes, and scoped entries', () => {
    const empty = createEmptyDesignContext();
    expect(formatDesignContextForLlm(empty, { pageId: 'page-1' })).toBe('');

    const ctx = DesignContextDocumentSchema.parse({
      schemaVersion: '1.0',
      documentBrief: '跨境支付风控系统：要求端到端 P99 < 200ms',
      pageNotes: {
        'page-1': '本页聚焦核心同步链路',
        'page-2': '本页仅作灰度对比',
      },
      entries: [
        {
          id: 'ctx-1',
          scope: 'document',
          kind: 'decision',
          title: '审计异步化',
          content: '审计日志统一走 Kafka 异步落库',
          source: 'Gemini',
          createdAt: 100,
          updatedAt: 100,
        },
        {
          id: 'ctx-2',
          scope: 'page',
          pageId: 'page-1',
          kind: 'constraint',
          content: '风控网关禁止直连主库',
          source: 'user',
          createdAt: 200,
          updatedAt: 200,
        },
        {
          id: 'ctx-3',
          scope: 'page',
          pageId: 'page-2',
          kind: 'note',
          content: '只在 page-2 出现的备注',
          source: 'Claude',
          createdAt: 300,
          updatedAt: 300,
        },
      ],
      updatedAt: 300,
      updatedBy: 'Gemini',
    });

    const formatted = formatDesignContextForLlm(ctx, { pageId: 'page-1', pageName: '主链路' });
    expect(formatted).toContain('## Shared Design Context');
    expect(formatted).toContain('跨境支付风控系统');
    expect(formatted).toContain('### Page Notes (主链路 (page-1))');
    expect(formatted).toContain('本页聚焦核心同步链路');
    expect(formatted).toContain('[decision · Gemini] 审计异步化: 审计日志统一走 Kafka 异步落库');
    expect(formatted).toContain('[constraint · user · page=page-1] 风控网关禁止直连主库');
    expect(formatted).not.toContain('只在 page-2 出现的备注');
  });
});
