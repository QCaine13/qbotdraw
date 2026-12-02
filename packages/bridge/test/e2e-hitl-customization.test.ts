import {
  applyGraphPatch,
  CanvasSnapshotSchema,
  createEmptyMxFileXml,
  DEFAULT_QBOTDRAW_SETTINGS,
  DiagramTemplateSchema,
  EDGE_KIND_CATALOG,
  findChildElement,
  HITL_NODE_CATALOG,
  parseStyle,
  parseXml,
} from '@qbotdraw/protocol';
import type { GraphNode } from '@qbotdraw/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderFallbackSvg } from '../src/fallback-svg.js';
import { BridgeServer } from '../src/server.js';

const token = 'e2e-bridge-token';
const auth = {
  authorization: `Bearer ${token}`,
  origin: 'http://127.0.0.1:12345',
};
const jsonAuth = { ...auth, 'content-type': 'application/json' };
const expectedTemplateIds = [
  'hitl-approval-flow',
  'multi-agent-swarm',
  'copilot-interaction-loop',
  'mcp-tool-gateway',
];

let bridge: BridgeServer;
let baseUrl: string;

beforeAll(async () => {
  bridge = new BridgeServer({
    env: { QBOTDRAW_BRIDGE_TOKEN: token },
    config: { port: 0 },
    localCliOptions: { detectFn: () => undefined, disableDynamicModelProbe: true },
    settingsStoreOptions: { persist: false, initialSettings: DEFAULT_QBOTDRAW_SETTINGS },
    templateStoreOptions: { persist: false },
    threadStoreOptions: { persist: false },
  });
  baseUrl = (await bridge.start()).url;
});

afterAll(async () => {
  await bridge.stop();
});

interface LibraryEntry {
  kind: string;
  title: string;
  xml: string;
}

async function fetchLibrary(): Promise<{ xml: string; entries: LibraryEntry[] }> {
  const response = await fetch(`${baseUrl}/api/libraries/hitl.xml`, {
    headers: { origin: 'https://embed.diagrams.net' },
  });
  expect(response.status).toBe(200);
  const xml = await response.text();
  const { root } = parseXml(xml);
  expect(root.name).toBe('mxlibrary');
  const json = root.children.map((child) => child.type === 'text' ? child.value : '').join('');
  return { xml, entries: JSON.parse(json) as LibraryEntry[] };
}

function libraryEntryStyle(entry: LibraryEntry): Record<string, string> {
  const document = parseXml(entry.xml);
  const root = findChildElement(document.root, 'root');
  const cell = root?.children.find(
    (child) => child.type === 'element' && child.attrs.vertex === '1',
  );
  if (cell?.type !== 'element') throw new Error(`Missing cell for ${entry.kind}`);
  return parseStyle(cell.attrs.style);
}

function expectNoOverlaps(nodes: GraphNode[]): void {
  for (const [index, a] of nodes.entries()) {
    expect(a.geometry, a.id).toBeDefined();
    for (const b of nodes.slice(index + 1)) {
      expect(b.geometry, b.id).toBeDefined();
      const left = a.geometry!;
      const right = b.geometry!;
      const separated =
        left.x + left.width <= right.x ||
        right.x + right.width <= left.x ||
        left.y + left.height <= right.y ||
        right.y + right.height <= left.y;
      expect(separated, `${a.id} overlaps ${b.id}`).toBe(true);
    }
  }
}

describe('live HITL customization flow', () => {
  it('enforces Bearer auth on settings and templates while publishing valid library XML', async () => {
    for (const route of ['/api/settings', '/api/templates']) {
      expect((await fetch(baseUrl + route)).status).toBe(401);
      const response = await fetch(baseUrl + route, { headers: auth });
      expect(response.status).toBe(200);
      expect(await response.json()).toBeTypeOf('object');
    }

    const { xml, entries } = await fetchLibrary();
    expect(entries.map((entry) => entry.kind)).toEqual(
      HITL_NODE_CATALOG.map((entry) => entry.kind),
    );
    expect(xml).not.toContain(token);
  });

  it('updates themed built-ins and custom presets in the public library immediately', async () => {
    const customPreset = {
      kind: 'audit_checkpoint',
      label: 'Audit checkpoint',
      category: 'Compliance',
      fillColor: '#ecfeff',
      strokeColor: '#0e7490',
      fontColor: '#164e63',
      shape: 'rectangle',
      width: 220,
      height: 72,
      defaultActorRole: 'human',
      defaultHitlPolicy: 'approve_required',
    };
    const blueprint = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: jsonAuth,
      body: JSON.stringify({ diagramTheme: 'blueprint', customNodePresets: [customPreset] }),
    });
    expect(blueprint.status).toBe(200);
    expect((await blueprint.json()).settings.diagramTheme).toBe('blueprint');

    const blueprintLibrary = await fetchLibrary();
    expect(blueprintLibrary.entries.at(-1)).toMatchObject({
      kind: customPreset.kind,
      title: customPreset.label,
    });
    expect(libraryEntryStyle(blueprintLibrary.entries.at(-1)!)).toMatchObject({
      qbotdrawKind: customPreset.kind,
      fillColor: customPreset.fillColor,
      strokeColor: customPreset.strokeColor,
    });
    const blueprintStyle = libraryEntryStyle(blueprintLibrary.entries[0]!);

    const productFlow = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: jsonAuth,
      body: JSON.stringify({ diagramTheme: 'product-flow' }),
    });
    expect(productFlow.status).toBe(200);
    const productLibrary = await fetchLibrary();
    expect(libraryEntryStyle(productLibrary.entries[0]!)).not.toEqual(blueprintStyle);
    expect(productLibrary.entries.at(-1)?.kind).toBe(customPreset.kind);
    expect(productLibrary.entries).toHaveLength(HITL_NODE_CATALOG.length + 1);
  });

  it('applies all built-ins to valid snapshots with separated cards and inline SVG glyphs', async () => {
    const response = await fetch(`${baseUrl}/api/templates`, { headers: auth });
    expect(response.status).toBe(200);
    const body = await response.json() as { templates: unknown[] };
    const templates = body.templates.map((template) => DiagramTemplateSchema.parse(template));
    expect(templates.map((template) => template.id)).toEqual(expectedTemplateIds);
    const renderedEdgeKinds = new Set<string>();

    for (const template of templates) {
      const result = applyGraphPatch(
        createEmptyMxFileXml('HITL E2E', 'hitl-e2e'),
        {
          schemaVersion: '1.0',
          patchId: `e2e-${template.id}`,
          mode: 'direct',
          themeId: template.themeId,
          ops: template.ops,
        },
      );
      expect(result.appliedOps, template.id).toBe(template.ops.length);
      expect(result.warnings, template.id).toEqual([]);
      const snapshot = CanvasSnapshotSchema.parse(result.snapshot);
      const page = snapshot.pages[0]!;
      expectNoOverlaps(page.nodes);

      for (const node of page.nodes) {
        expect(node.metadata.status, node.id).toBe('confirmed');
        for (const field of ['actor_role', 'hitl_policy', 'sla', 'fallback_action', 'trigger_type'] as const) {
          expect(node.metadata[field], `${node.id}.${field}`).toBeTruthy();
        }
      }
      for (const edge of page.edges) {
        expect(edge.edgeKind, edge.id).toBeTruthy();
        renderedEdgeKinds.add(edge.edgeKind!);
      }

      const svg = renderFallbackSvg(snapshot);
      expect(parseXml(svg).root.name).toBe('svg');
      expect(svg).not.toContain('data:image/svg+xml');
      for (const op of template.ops) {
        if (op.op !== 'add_node') continue;
        expect(svg, `${template.id}:${op.kind}`).toContain(`data-kind="${op.kind}"`);
        expect(svg, `${template.id}:${op.kind}`).toContain(`data-icon-kind="${op.kind}"`);
      }
    }
    expect(renderedEdgeKinds).toEqual(
      new Set(EDGE_KIND_CATALOG.map((entry) => entry.edgeKind)),
    );
  });

  it('round-trips Semantic Inspector edits and rejects drafts without deleting confirmed incident edges', () => {
    bridge.store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'e2e-inspector-base',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'inspector-gate', kind: 'approval_gate', label: 'Approval', position: { x: 40, y: 40 } },
        { op: 'add_node', id: 'inspector-target', kind: 'artifact_card', label: 'Artifact', position: { x: 420, y: 40 } },
        { op: 'add_edge', id: 'inspector-edge', source: 'inspector-gate', target: 'inspector-target', edgeKind: 'sync_call' },
        { op: 'add_node', id: 'draft-feedback', kind: 'feedback_loop', label: 'Draft feedback', position: { x: 420, y: 240 }, proposal: true, proposalId: 'e2e-draft' },
        { op: 'add_edge', id: 'confirmed-incident', source: 'inspector-target', target: 'draft-feedback', edgeKind: 'context_read' },
      ],
    });
    const waypoints = [{ x: 330, y: 72 }, { x: 330, y: 180 }];
    bridge.store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'e2e-inspector-edit',
      mode: 'direct',
      ops: [
        {
          op: 'update_node',
          id: 'inspector-gate',
          metadata: {
            actor_role: 'human',
            hitl_policy: 'approve_required',
            sla: '10m',
            trigger_type: 'high_risk_change',
            fallback_action: 'Escalate to the on-call approver',
          },
        },
        { op: 'update_edge', id: 'inspector-edge', edgeKind: 'fallback_escalation', waypoints },
      ],
    });

    const editedPage = CanvasSnapshotSchema.parse(bridge.store.getSnapshot()).pages[0]!;
    expect(editedPage.nodes.find((node) => node.id === 'inspector-gate')?.metadata).toMatchObject({
      actor_role: 'human',
      hitl_policy: 'approve_required',
      sla: '10m',
      trigger_type: 'high_risk_change',
      fallback_action: 'Escalate to the on-call approver',
    });
    expect(editedPage.edges.find((edge) => edge.id === 'inspector-edge')).toMatchObject({
      edgeKind: 'fallback_escalation',
      waypoints,
    });

    const rejected = bridge.store.applyPatch({
      schemaVersion: '1.0',
      patchId: 'e2e-reject-draft',
      mode: 'direct',
      ops: [{ op: 'reject_proposal', proposalId: 'e2e-draft' }],
    });
    expect(rejected.result.warnings).toContain(
      'reject_proposal: confirmed edge "confirmed-incident" left untouched.',
    );
    const finalPage = CanvasSnapshotSchema.parse(bridge.store.getSnapshot()).pages[0]!;
    expect(finalPage.nodes.some((node) => node.id === 'draft-feedback')).toBe(false);
    expect(finalPage.edges.find((edge) => edge.id === 'confirmed-incident')).toMatchObject({
      source: 'inspector-target',
      target: 'draft-feedback',
      edgeKind: 'context_read',
    });
  });
});
