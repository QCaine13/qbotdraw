import { describe, expect, it } from 'vitest';
import {
  applyGraphPatch,
  extractSelectionContext,
  findChildElement,
  findChildElements,
  formatSnapshotForLlm,
  GraphPatchSchema,
  parseMxGraphXml,
  parseStyle,
  parseXml,
  serializeCanvasSnapshot,
  type GraphPatch,
} from '../src/index.js';

const BASE_XML = `<mxGraphModel><root>
  <mxCell id="0"/>
  <mxCell id="1" parent="0"/>
  <mxCell id="a" value="Requester" vertex="1" parent="1"/>
  <mxCell id="b" value="Reviewer" vertex="1" parent="1"/>
</root></mxGraphModel>`;

function apply(xml: string, ops: GraphPatch['ops'], mode: GraphPatch['mode'] = 'direct') {
  return applyGraphPatch(xml, GraphPatchSchema.parse({ patchId: 'hitl', themeId: 'blueprint', mode, ops }));
}

function cellContainer(xml: string, id: string) {
  const root = findChildElement(parseXml(xml).root, 'root')!;
  return findChildElements(root).find((cell) => cell.attrs.id === id)!;
}

function edgeGeometry(xml: string, id: string) {
  const container = cellContainer(xml, id);
  const cell = container.name === 'mxCell' ? container : findChildElement(container, 'mxCell')!;
  return findChildElement(cell, 'mxGeometry')!;
}

describe('HITL XML codec', () => {
  it('round-trips node metadata, edge kind and waypoint order through the snapshot', () => {
    const metadata = {
      actor_role: 'human', hitl_policy: 'approve_required', trigger_type: 'risk > threshold',
      fallback_action: 'Ask "on-call" & wait', sla: '15 minutes', extra: { team: 'ops' },
    } as const;
    const points = [{ x: -12.5, y: 0 }, { x: 48, y: 75.25 }];
    const result = apply(BASE_XML, [
      { op: 'update_node', id: 'b', kind: 'approval_gate', metadata },
      { op: 'add_edge', id: 'e', source: 'a', target: 'b', edgeKind: 'human_command', waypoints: points },
    ]);
    expect(result.warnings).toEqual([]);

    const snapshot = parseMxGraphXml(serializeCanvasSnapshot(result.snapshot));
    expect(snapshot.pages[0]!.nodes.find((node) => node.id === 'b')).toMatchObject({
      kind: 'approval_gate', metadata,
    });
    expect(snapshot.pages[0]!.edges[0]).toMatchObject({
      id: 'e', edgeKind: 'human_command', waypoints: points, metadata: {},
    });
    expect(snapshot.pages[0]!.edges[0]!.metadata.extra).toBeUndefined();
    expect(cellContainer(result.xml, 'e').attrs.qbotdraw_edge_kind).toBe('human_command');
    const array = findChildElement(edgeGeometry(result.xml, 'e'), 'Array')!;
    expect(array.attrs.as).toBe('points');
    expect(findChildElements(array, 'mxPoint').map((point) => point.attrs)).toEqual([
      { x: '-12.5', y: '0' }, { x: '48', y: '75.25' },
    ]);

    const selection = extractSelectionContext(snapshot, ['e']);
    expect(selection.primaryEdges[0]!.waypoints).toEqual(points);
    for (const summary of [selection.summary, formatSnapshotForLlm(snapshot)]) {
      expect(summary).toContain('actor_role=human');
      expect(summary).toContain('hitl_policy=approve_required');
      expect(summary).toContain('sla="15 minutes"');
      expect(summary).toContain('edgeKind=human_command');
    }
  });

  it('writes HITL-only metadata on new generic nodes, including empty strings', () => {
    const result = apply(BASE_XML, [
      { op: 'add_node', id: 'system', label: 'Scheduler', metadata: { actor_role: 'system' } },
      { op: 'add_node', id: 'empty', label: 'Undecided', metadata: { fallback_action: '', sla: '' } },
    ]);
    const snapshot = parseMxGraphXml(serializeCanvasSnapshot(result.snapshot));
    expect(snapshot.pages[0]!.nodes.find((node) => node.id === 'system')!.metadata).toEqual({
      actor_role: 'system',
    });
    expect(snapshot.pages[0]!.nodes.find((node) => node.id === 'empty')!.metadata).toEqual({
      fallback_action: '', sla: '',
    });
  });

  it('preserves edge geometry on unrelated edits and changes only the waypoint array on update', () => {
    const original = BASE_XML.replace('</root>', `
      <mxCell id="e" value="Existing label" edge="1" source="a" parent="1">
        <mxGeometry x="0.5" y="-3" relative="1" as="geometry">
          <mxPoint x="400" y="200" as="targetPoint"/>
          <mxPoint y="12" as="offset"/>
          <Array as="points"><mxPoint y="16"/><mxPoint x="-8" y="7"/></Array>
        </mxGeometry>
      </mxCell></root>`);
    const geometry = edgeGeometry(original, 'e');
    expect(parseMxGraphXml(original).pages[0]!.edges[0]!.waypoints).toEqual([
      { x: 0, y: 16 }, { x: -8, y: 7 },
    ]);

    const styled = apply(original, [{
      op: 'update_edge', id: 'e', edgeKind: 'fallback_escalation', stylePatch: { endArrow: 'open' },
    }]);
    expect(edgeGeometry(styled.xml, 'e')).toEqual(geometry);
    const edge = styled.snapshot.pages[0]!.edges[0]!;
    expect(edge).toMatchObject({ edgeKind: 'fallback_escalation', label: 'Existing label' });
    expect(parseStyle(edge.style)).toMatchObject({ edgeStyle: 'orthogonalEdgeStyle', endArrow: 'open' });

    const updated = apply(styled.xml, [{ op: 'update_edge', id: 'e', waypoints: [{ x: -5, y: 12 }] }]);
    expect(updated.snapshot.pages[0]!.edges[0]!.waypoints).toEqual([{ x: -5, y: 12 }]);
    expect(edgeGeometry(updated.xml, 'e').attrs).toEqual(geometry.attrs);
    expect(findChildElements(edgeGeometry(updated.xml, 'e'), 'mxPoint')).toEqual(findChildElements(geometry, 'mxPoint'));

    const cleared = apply(updated.xml, [{ op: 'update_edge', id: 'e', waypoints: [] }]);
    expect(cleared.snapshot.pages[0]!.edges[0]!.waypoints).toBeUndefined();
    const clearedGeometry = edgeGeometry(cleared.xml, 'e');
    expect(findChildElement(clearedGeometry, 'Array')).toBeUndefined();
    expect(clearedGeometry.attrs).toEqual(geometry.attrs);
    expect(findChildElements(clearedGeometry, 'mxPoint')).toEqual(findChildElements(geometry, 'mxPoint'));
  });

  it('combines explicit edge style and stylePatch with proposal styling', () => {
    const added = apply(BASE_XML, [{
      op: 'add_edge', id: 'e', source: 'a', target: 'b', edgeKind: 'sync_call',
      style: 'endArrow=oval;', stylePatch: { rounded: '0' },
    }], 'draft');
    expect(parseStyle(added.snapshot.pages[0]!.edges[0]!.style)).toMatchObject({
      endArrow: 'oval', rounded: '0', dashed: '1',
    });
    const updated = apply(added.xml, [{
      op: 'update_edge', id: 'e', edgeKind: 'async_event',
      style: 'endArrow=block;', stylePatch: { strokeWidth: '4' },
    }]);
    expect(parseStyle(updated.snapshot.pages[0]!.edges[0]!.style)).toMatchObject({
      endArrow: 'block', strokeWidth: '4', dashed: '1',
    });
  });

  it('retains a waypoint-bearing edge when both ends are detached', () => {
    const xml = BASE_XML.replace('</root>', `
      <mxCell id="detached" edge="1" parent="1">
        <mxGeometry relative="1" as="geometry">
          <Array as="points"><mxPoint x="2" y="3"/></Array>
        </mxGeometry>
      </mxCell></root>`);
    const snapshot = parseMxGraphXml(xml);
    expect(snapshot.pages[0]!.edges[0]).toMatchObject({
      id: 'detached', source: '', target: '', waypoints: [{ x: 2, y: 3 }],
    });
    expect(parseMxGraphXml(serializeCanvasSnapshot(snapshot)).pages[0]!.edges[0]!.waypoints)
      .toEqual([{ x: 2, y: 3 }]);
  });
});

describe('proposal deletion safeguards', () => {
  function withIncidentEdges() {
    return apply(BASE_XML, [
      { op: 'add_node', id: 'draft-node', label: 'Draft', proposal: true },
      { op: 'add_edge', id: 'draft-edge', source: 'a', target: 'draft-node', proposal: true },
      { op: 'add_edge', id: 'confirmed-edge', source: 'draft-node', target: 'b' },
    ]).xml;
  }

  it('rejects only proposal edges attached to a rejected draft node', () => {
    const xml = withIncidentEdges();
    const result = apply(xml, [{ op: 'reject_proposal', ids: ['draft-node'] }]);
    expect(result.appliedOps).toBe(1);
    expect(result.deletedIds).toEqual(['draft-node', 'draft-edge']);
    expect(result.warnings).toEqual(['reject_proposal: confirmed edge "confirmed-edge" left untouched.']);
    expect(cellContainer(result.xml, 'confirmed-edge')).toEqual(cellContainer(xml, 'confirmed-edge'));
  });

  it('blocks explicit draft-mode deletes of confirmed nodes and edges', () => {
    const xml = withIncidentEdges();
    const result = apply(xml, [
      { op: 'delete_node', id: 'a' },
      { op: 'delete_edge', id: 'confirmed-edge' },
      { op: 'delete_edge', id: 'draft-edge' },
    ], 'draft');
    expect(result.appliedOps).toBe(1);
    expect(result.deletedIds).toEqual(['draft-edge']);
    expect(result.warnings).toEqual([
      'draft mode: refusing to delete confirmed node "a".',
      'draft mode: refusing to delete confirmed edge "confirmed-edge".',
    ]);
    for (const id of ['a', 'confirmed-edge']) {
      expect(cellContainer(result.xml, id)).toEqual(cellContainer(xml, id));
    }
  });

  it('protects confirmed edges from draft-mode cascades and allows direct deletes', () => {
    const xml = withIncidentEdges();
    const draft = apply(xml, [{ op: 'delete_node', id: 'draft-node' }], 'draft');
    expect(draft.deletedIds).toEqual(['draft-node', 'draft-edge']);
    expect(draft.warnings).toEqual(['draft mode: refusing to delete confirmed edge "confirmed-edge".']);
    expect(cellContainer(draft.xml, 'confirmed-edge')).toEqual(cellContainer(xml, 'confirmed-edge'));

    const direct = apply(xml, [{ op: 'delete_edge', id: 'confirmed-edge' }, { op: 'delete_node', id: 'a' }]);
    expect(direct.deletedIds).toEqual(['confirmed-edge', 'a', 'draft-edge']);
    expect(direct.warnings).toEqual([]);
  });
});
