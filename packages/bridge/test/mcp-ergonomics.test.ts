import { describe, expect, it, vi } from 'vitest';
import type { CanvasHighlightParams } from '@qbotdraw/protocol';
import { CanvasStore } from '../src/canvas-store.js';
import { McpServerHandler, type McpToolCallResult } from '../src/mcp.js';

const THREE_PAGE_XML = `<mxfile host="test" compressed="false">
  <diagram id="page-main" name="Main">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="n-app" value="&lt;b&gt;Phone App&lt;/b&gt;&lt;br/&gt;&lt;font style=&quot;font-size: 10px&quot;&gt;iOS&lt;/font&gt;" style="rounded=1;html=1;" vertex="1" parent="1">
          <mxGeometry x="100" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
        <mxCell id="n-api" value="API" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="400" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
        <mxCell id="e-1" value="calls" style="html=1;" edge="1" parent="1" source="n-app" target="n-api">
          <mxGeometry relative="1" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
  <diagram id="page-two" name="Second">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="n-two" value="Two" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="100" y="100" width="120" height="60" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
  <diagram id="page-three" name="Third">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

function setup(hooks: ConstructorParameters<typeof McpServerHandler>[0]['hooks'] = {}) {
  const store = new CanvasStore({ initialXml: THREE_PAGE_XML });
  const handler = new McpServerHandler({ store, hooks });
  return { store, handler };
}

function text(result: McpToolCallResult): string {
  const first = result.content[0];
  return first && first.type === 'text' ? first.text : '';
}

function sc<T = Record<string, unknown>>(result: McpToolCallResult): T {
  return result.structuredContent as T;
}

describe('MCP tools/list schemas', () => {
  it('publishes the real GraphPatch schema with ops.items.oneOf and an apply_patch direct default', () => {
    const { handler } = setup();
    const tools = handler.getToolDefinitions();
    for (const name of ['propose_patch', 'apply_patch']) {
      const tool = tools.find((t) => t.name === name)!;
      const patch = (tool.inputSchema.properties as Record<string, Record<string, unknown>>).patch!;
      expect(patch.required).toEqual(expect.arrayContaining(['patchId', 'ops']));
      expect(patch.additionalProperties).toBe(false);
      const ops = (patch.properties as Record<string, { items: { oneOf: unknown[] } }>).ops!;
      // Every op except the two human-only ones (add_human_annotation, set_human_annotation_state).
      expect(ops.items.oneOf.length).toBeGreaterThanOrEqual(10);
    }
    const apply = tools.find((t) => t.name === 'apply_patch')!;
    const applyMode = (
      (apply.inputSchema.properties as Record<string, { properties: Record<string, { default: string }> }>)
        .patch!.properties.mode
    )!;
    expect(applyMode.default).toBe('direct');
    const propose = tools.find((t) => t.name === 'propose_patch')!;
    const proposeMode = (
      (propose.inputSchema.properties as Record<string, { properties: Record<string, { default: string }> }>)
        .patch!.properties.mode
    )!;
    expect(proposeMode.default).toBe('draft');
    expect(apply.description).toContain('add_node');
    expect(apply.description).toContain('add_page');
    expect(apply.description).toContain('human_lane');
    expect(apply.description).toContain('autonomy_zone');
    expect(apply.description).toContain('"patchId"');
    expect(apply.description).toContain('"position"');
    expect(apply.description).toContain('"size"');
    expect(propose.description).toContain('accept_proposal');
    expect(propose.description).toContain('human_lane');
    expect(propose.description).toContain('"patchId"');
    const reject = tools.find((t) => t.name === 'reject_proposal')!;
    expect(Object.keys(reject.inputSchema.properties as object)).not.toContain('targetLayerId');
  });
});

describe('MCP unknown keys and readable errors', () => {
  it('rejects unknown patch keys with hints and applies nothing', async () => {
    const { store, handler } = setup();
    const rev = store.getRevision();
    const res = await handler.callTool('propose_patch', {
      patch: {
        patchId: 'p-bad',
        page: 'page-two',
        ops: [{ op: 'add_node', label: 'X', geometry: { x: 1, y: 2 } }],
      },
    });
    expect(res.isError).toBe(true);
    const msg = text(res);
    expect(msg).toContain('"page"');
    expect(msg).toContain('use pageId');
    expect(msg).toContain('"geometry"');
    expect(msg).toContain('position');
    expect(msg).toContain('nothing was applied');
    expect(store.getRevision()).toBe(rev);
    expect(store.getProposals('page-main')).toHaveLength(0);
    expect(store.getProposals('page-two')).toHaveLength(0);
  });

  it('rejects unknown top-level tool arguments for every tool', async () => {
    const { store, handler } = setup();
    const rev = store.getRevision();
    const res = await handler.callTool('apply_patch', {
      patch: { patchId: 'p1', ops: [{ op: 'add_node', label: 'X' }] },
      dryRun: true,
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('"dryRun"');
    expect(text(res)).toContain('allowed arguments: patch, highlightCreated');
    expect(store.getRevision()).toBe(rev);

    const snap = await handler.callTool('get_canvas_snapshot', { page: 'page-two' });
    expect(snap.isError).toBe(true);
    expect(text(snap)).toContain('"page"');

    const pages = await handler.callTool('list_pages', { verbose: true });
    expect(pages.isError).toBe(true);
  });

  it('formats zod errors as path: message items without truncating at 380 chars', async () => {
    const { handler } = setup();
    const missing = await handler.callTool('apply_patch', { patch: {} });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain('patch.patchId: Required; patch.ops: Required');

    const badOp = await handler.callTool('apply_patch', {
      patch: { patchId: 'p1', ops: [{ op: 'add_nodes', label: 'X' }] },
    });
    expect(text(badOp)).toContain('patch.ops[0].op: invalid op; expected one of: add_node, update_node');
    expect(text(badOp)).toContain('add_page');

    const many = await handler.callTool('apply_patch', {
      patch: {
        patchId: 'p1',
        ops: Array.from({ length: 12 }, () => ({ op: 'add_edge', label: 'x' })),
      },
    });
    const manyText = text(many);
    expect(many.isError).toBe(true);
    expect(manyText.length).toBeGreaterThan(400);
    expect(manyText).toContain('patch.ops[11].target: Required');
  });
});

describe('MCP get_canvas_snapshot scope', () => {
  it('returns only the requested page by default plus a pages index', async () => {
    const { handler } = setup();
    const res = await handler.callTool('get_canvas_snapshot', {});
    expect(res.isError).toBeUndefined();
    expect(text(res).length).toBeLessThan(400);
    expect(text(res)).toContain('2 other page(s)');
    const content = sc<{
      pageId: string;
      snapshot: { pages: Array<{ id: string }>; activePageId: string };
      pages: Array<{ id: string; name: string; nodeCount: number; edgeCount: number }>;
      markdown: string;
    }>(res);
    expect(content.pageId).toBe('page-main');
    expect(content.snapshot.pages.map((p) => p.id)).toEqual(['page-main']);
    expect(content.snapshot.activePageId).toBe('page-main');
    expect(content.pages.map((p) => p.id)).toEqual(['page-main', 'page-two', 'page-three']);
    expect(content.pages[0]).toMatchObject({ name: 'Main', nodeCount: 2, edgeCount: 1 });
    expect(content.markdown).toContain('Page: Main');
    expect(content.markdown).not.toContain('Page: Second');
    // Labels are plain text in markdown; the IR keeps raw HTML.
    expect(content.markdown).toContain('"Phone App / iOS"');
    expect(content.markdown).not.toMatch(/<b>|<br|<font/i);
    expect(JSON.stringify(content.snapshot)).toContain('<b>Phone App</b>');

    const other = await handler.callTool('get_canvas_snapshot', { pageId: 'page-two' });
    expect(sc<{ snapshot: { pages: Array<{ id: string }> } }>(other).snapshot.pages.map((p) => p.id)).toEqual([
      'page-two',
    ]);
  });

  it('supports allPages and format variants', async () => {
    const { handler } = setup();
    const all = sc<{ snapshot: { pages: unknown[] }; markdown: string }>(
      await handler.callTool('get_canvas_snapshot', { allPages: true }),
    );
    expect(all.snapshot.pages).toHaveLength(3);
    expect(all.markdown).toContain('Page: Second');
    expect(all.markdown).toContain('Page: Third');

    const ir = sc(await handler.callTool('get_canvas_snapshot', { format: 'ir' }));
    expect(ir.snapshot).toBeDefined();
    expect(ir.markdown).toBeUndefined();
    expect(ir.pages).toBeDefined();

    const md = sc(await handler.callTool('get_canvas_snapshot', { format: 'markdown' }));
    expect(md.snapshot).toBeUndefined();
    expect(md.markdown).toEqual(expect.any(String));
  });

  it('errors on an unknown pageId naming available pages', async () => {
    const { handler } = setup();
    const res = await handler.callTool('get_canvas_snapshot', { pageId: 'nope' });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('Unknown pageId "nope"');
    expect(text(res)).toContain('page-main');
    expect(text(res)).toContain('page-three');
  });
});

describe('MCP highlight_cells validation', () => {
  it('skips missing ids, moves wrong-array ids, and warns on step overflow', async () => {
    const calls: CanvasHighlightParams[] = [];
    const { handler } = setup({ onHighlightCells: (p) => calls.push(p) });
    const res = await handler.callTool('highlight_cells', {
      nodeIds: ['n-app', 'ghost', 'e-1'],
      edgeIds: ['n-api'],
      stepIndex: 5,
      totalSteps: 2,
    });
    expect(res.isError).toBeUndefined();
    const content = sc<{
      pageId: string;
      nodeIds: string[];
      edgeIds: string[];
      missingIds: string[];
      warnings: string[];
    }>(res);
    expect(content.pageId).toBe('page-main');
    expect(content.nodeIds.sort()).toEqual(['n-api', 'n-app']);
    expect(content.edgeIds).toEqual(['e-1']);
    expect(content.missingIds).toEqual(['ghost']);
    expect(content.warnings.join(' ')).toContain('"e-1" is an edge');
    expect(content.warnings.join(' ')).toContain('"n-api" is a node');
    expect(content.warnings.join(' ')).toContain('stepIndex 5 is out of range for totalSteps 2');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.nodeIds.sort()).toEqual(['n-api', 'n-app']);
    expect(calls[0]!.edgeIds).toEqual(['e-1']);
    expect(text(res).length).toBeLessThan(400);
  });

  it('does not broadcast when every id is missing, and clears on an empty call', async () => {
    const hook = vi.fn();
    const { handler } = setup({ onHighlightCells: hook });
    const res = await handler.callTool('highlight_cells', { nodeIds: ['ghost-1'], edgeIds: ['ghost-2'] });
    expect(res.isError).toBeUndefined();
    expect(hook).not.toHaveBeenCalled();
    expect(text(res)).toContain('Nothing highlighted');
    expect(sc<{ missingIds: string[] }>(res).missingIds).toEqual(['ghost-1', 'ghost-2']);

    const cleared = await handler.callTool('highlight_cells', {});
    expect(text(cleared)).toBe('Cleared highlight.');
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0]![0]).toMatchObject({ nodeIds: [], edgeIds: [], clearPrevious: true });

    const unknownPage = await handler.callTool('highlight_cells', { pageId: 'nope', nodeIds: ['n-app'] });
    expect(unknownPage.isError).toBe(true);
    expect(text(unknownPage)).toContain('page-two');
  });
});

describe('MCP export_canvas_image honesty', () => {
  it('reports the bridge-preview renderer and PNG unavailability', async () => {
    const { handler } = setup();
    const png = await handler.callTool('export_canvas_image', { format: 'png' });
    expect(png.isError).toBeUndefined();
    expect(text(png)).toContain('Live Draw.io export is unavailable');
    expect(text(png)).toContain('PNG is not available');
    expect(text(png).length).toBeLessThan(400);
    expect(sc(png)).toMatchObject({
      renderer: 'bridge-preview',
      requestedFormat: 'png',
      mimeType: 'image/svg+xml',
      pageId: 'page-main',
    });
    expect(png.content[1]).toMatchObject({ type: 'image', mimeType: 'image/svg+xml' });

    const svg = await handler.callTool('export_canvas_image', { format: 'svg', pageId: 'page-two' });
    expect(text(svg)).not.toContain('PNG');
    expect(sc(svg)).toMatchObject({ renderer: 'bridge-preview', requestedFormat: 'svg', pageId: 'page-two' });

    const bad = await handler.callTool('export_canvas_image', { pageId: 'nope' });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('Available pages');
  });

  it('reports the drawio renderer when the export hook answers', async () => {
    const { handler } = setup({
      onExportImage: async () => ({ mimeType: 'image/png', data: 'iVBORw0KGgo=' }),
    });
    const res = await handler.callTool('export_canvas_image', {});
    expect(sc(res)).toMatchObject({ renderer: 'drawio', mimeType: 'image/png', requestedFormat: 'png' });
  });

  it('explains why it fell back when the export hook cannot deliver', async () => {
    const outcomes: Array<() => Promise<{ mimeType: string; data: string } | { unavailable: string } | undefined>> = [
      async () => ({ unavailable: 'the Draw.io frontend did not answer within 5000ms' }),
      async () => undefined,
      async () => {
        throw new Error('hook exploded');
      },
      async () => ({ mimeType: 'image/png', data: 'A'.repeat(1_400_001) }),
    ];
    const { handler } = setup({ onExportImage: async () => outcomes.shift()!() });
    const reasons = [
      'did not answer within 5000ms',
      'no Draw.io frontend is connected',
      'hook exploded',
      'too large for an MCP result (1400001 > 1400000 base64 chars)',
    ];
    for (const reason of reasons) {
      const res = await handler.callTool('export_canvas_image', { pageId: 'page-two' });
      expect(res.isError).toBeUndefined();
      expect(sc(res)).toMatchObject({ renderer: 'bridge-preview', mimeType: 'image/svg+xml', pageId: 'page-two' });
      expect(sc<{ fallbackReason: string }>(res).fallbackReason).toContain(reason);
      expect(text(res)).toContain('Live Draw.io export is unavailable');
      expect(text(res).length).toBeLessThanOrEqual(380);
      expect(res.content[1]).toMatchObject({ type: 'image', mimeType: 'image/svg+xml' });
    }
  });
});

describe('MCP patch modes and pages', () => {
  it('apply_patch defaults to direct; explicit draft is honoured', async () => {
    const { store, handler } = setup();
    const direct = await handler.callTool('apply_patch', {
      patch: { patchId: 'p-direct', ops: [{ op: 'add_node', id: 'n-direct', label: 'Direct' }] },
    });
    expect(direct.isError).toBeUndefined();
    expect(sc(direct).mode).toBe('direct');
    const node = store.getSnapshot().pages[0]!.nodes.find((n) => n.id === 'n-direct')!;
    expect(node.isProposal).toBeFalsy();
    expect(node.metadata.status).not.toBe('draft');
    expect(store.getProposals('page-main')).toHaveLength(0);

    const draft = await handler.callTool('apply_patch', {
      patch: { patchId: 'p-draft', mode: 'draft', ops: [{ op: 'add_node', id: 'n-draft', label: 'Draft' }] },
    });
    expect(sc(draft).mode).toBe('draft');
    expect(store.getProposals('page-main').map((p) => p.proposalId)).toEqual(['p-draft']);
  });

  it('propose_patch honours a patch-level pageId and reports proposal ids', async () => {
    const { store, handler } = setup();
    const res = await handler.callTool('propose_patch', {
      patch: {
        patchId: 'p-two',
        pageId: 'page-two',
        summary: 'Add cache',
        author: 'agent',
        ops: [{ op: 'add_node', id: 'n-cache', label: 'Cache' }],
      },
    });
    expect(res.isError).toBeUndefined();
    expect(sc(res)).toMatchObject({ mode: 'draft', affectedPageIds: ['page-two'], proposalIds: ['p-two'] });
    expect(text(res).length).toBeLessThan(400);
    const pages = store.getSnapshot().pages;
    expect(pages.find((p) => p.id === 'page-two')!.nodes.some((n) => n.id === 'n-cache')).toBe(true);
    expect(pages.find((p) => p.id === 'page-main')!.nodes.some((n) => n.id === 'n-cache')).toBe(false);

    const accepted = await handler.callTool('accept_proposal', { pageId: 'page-two', proposalId: 'p-two' });
    expect(sc(accepted)).toMatchObject({ pageId: 'page-two', acceptedIds: ['n-cache'] });
    expect(store.getProposals('page-two')).toHaveLength(0);
  });
});

describe('MCP dangling edge end-to-end', () => {
  it('keeps a floating edge with an actionable warning and repeats it when the draft is accepted', async () => {
    const { store, handler } = setup();
    const proposed = await handler.callTool('propose_patch', {
      patch: {
        patchId: 'p-dangling',
        pageId: 'page-two',
        summary: 'Link app',
        author: 'agent',
        ops: [{ op: 'add_edge', id: 'e-dangling', source: 'n-app', target: 'n-two' }],
      },
    });
    expect(proposed.isError).toBeUndefined();
    const proposeWarnings = sc<{ warnings: string[] }>(proposed).warnings;
    expect(proposeWarnings).toHaveLength(1);
    expect(proposeWarnings[0]).toContain('floating source end');
    expect(proposeWarnings[0]).toContain('page "page-main"');

    const edge = store
      .getSnapshot()
      .pages.find((p) => p.id === 'page-two')!
      .edges.find((e) => e.id === 'e-dangling')!;
    expect(edge.source).toBe('');
    expect(edge.target).toBe('n-two');
    expect(edge.metadata.extra?.pending_source).toBe('n-app');

    const accepted = await handler.callTool('accept_proposal', {
      pageId: 'page-two',
      proposalId: 'p-dangling',
    });
    expect(accepted.isError).toBeUndefined();
    expect(sc(accepted)).toMatchObject({ acceptedIds: ['e-dangling'] });
    expect(text(accepted)).toContain('1 warning(s)');
    expect(text(accepted)).toContain('floating source end (intended "n-app")');
    expect(text(accepted).length).toBeLessThan(400);
  });
});

describe('MCP accept/reject zero-match results', () => {
  it('says plainly that nothing changed and includes pageId', async () => {
    const { store, handler } = setup();
    const rev = store.getRevision();
    const accept = await handler.callTool('accept_proposal', { proposalId: 'none' });
    expect(accept.isError).toBeUndefined();
    expect(text(accept)).toBe('No matching draft proposal found on page page-main; nothing changed.');
    expect(sc(accept)).toMatchObject({ pageId: 'page-main', acceptedIds: [] });

    const reject = await handler.callTool('reject_proposal', { proposalId: 'none', pageId: 'page-two' });
    expect(text(reject)).toBe('No matching draft proposal found on page page-two; nothing changed.');
    expect(sc(reject).pageId).toBe('page-two');
    expect(store.getRevision()).toBe(rev);

    const rejectLayer = await handler.callTool('reject_proposal', { proposalId: 'x', targetLayerId: 'l' });
    expect(rejectLayer.isError).toBe(true);
    expect(text(rejectLayer)).toContain('"targetLayerId"');
  });
});
