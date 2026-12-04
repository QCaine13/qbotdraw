import { describe, expect, it, vi } from 'vitest';
import {
  applyGraphPatchToXml,
  createEmptyMxFileXml,
  DEFAULT_QBOTDRAW_SETTINGS,
  DiagramTemplate,
  parseMxGraphXml,
  QbotdrawSettingsSchema,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import { createDemoArchitectureXml } from '../src/shared/xml-helpers.js';
import { EmbedBridgeController } from '../src/workbench/embed-bridge.js';
import {
  buildSemanticInspectorView,
  mountWorkbenchSidebar,
  renderOfflineCanvasSvg,
} from '../src/workbench/sidebar.js';
import { WorkbenchStateController } from '../src/workbench/state.js';

function approvalTemplate(): DiagramTemplate {
  return {
    id: 'tpl-approval',
    name: 'Approval flow',
    category: 'HITL',
    description: 'AI followed by a human gate',
    builtIn: true,
    themeId: 'product-flow',
    ops: [
      { op: 'add_node', id: 'tpl-ai', label: 'AI', kind: 'ai_agent' },
      { op: 'add_node', id: 'tpl-gate', label: 'Approve', kind: 'approval_gate', nearNodeId: 'tpl-ai' },
      { op: 'add_edge', id: 'tpl-edge', source: 'tpl-ai', target: 'tpl-gate', edgeKind: 'approval_pass' },
    ],
  };
}

describe('workbench customization state', () => {
  it('passes Bearer auth to every Bridge HTTP API call', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/api/agents')) return Response.json({ agents: [] });
      if (url.endsWith('/api/file')) {
        return Response.json({ filePath: '/tmp/demo.drawio', docTitle: 'demo.drawio' });
      }
      if (url.endsWith('/api/file/save-as')) {
        return Response.json({ ok: true, filePath: '/tmp/next.drawio', switched: true });
      }
      if (url.endsWith('/api/settings') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { settings: unknown };
        return Response.json({ settings: body.settings });
      }
      if (url.endsWith('/api/settings')) {
        return Response.json({ settings: { ...DEFAULT_QBOTDRAW_SETTINGS, diagramTheme: 'blueprint' } });
      }
      if (url.endsWith('/api/templates') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({ template: { ...body, id: 'tpl-custom', builtIn: false } }, { status: 201 });
      }
      if (url.endsWith('/api/templates')) return Response.json({ templates: [approvalTemplate()] });
      if (url.endsWith('/api/templates/tpl-custom')) return Response.json({ ok: true });
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const controller = new WorkbenchStateController({
      bridgeToken: 'test-session-token',
      initialXml: createDemoArchitectureXml(),
      fetchFn,
    });
    await controller.refreshAgents();
    await controller.fetchFileInfo();
    await controller.saveAsFile({ targetPath: '/tmp/next.drawio' });
    await controller.fetchSettings();
    await controller.saveSettings(controller.getState().settings);
    await controller.fetchTemplates();
    await controller.saveCurrentPageAsTemplate({ name: 'Current', category: 'Custom' });
    await controller.deleteTemplate('tpl-custom');

    expect(calls.length).toBe(8);
    for (const call of calls) {
      expect(new Headers(call.init?.headers).get('authorization')).toBe('Bearer test-session-token');
    }
    const createTemplateCall = calls.find((call) => call.url.endsWith('/api/templates') && call.init?.method === 'POST');
    expect(JSON.parse(String(createTemplateCall?.init?.body))).toMatchObject({
      id: expect.stringMatching(/^template-/),
      builtIn: false,
      name: 'Current',
    });
    controller.destroy();
  });

  it('saves validated settings and applies SETTINGS_UPDATED notifications live', async () => {
    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { settings: unknown };
      return Response.json({ settings: body.settings });
    }) as unknown as typeof fetch;
    const refreshLibraries = vi.fn();
    const controller = new WorkbenchStateController({ fetchFn, canvasBridge: { loadXml: vi.fn(), refreshLibraries } });
    controller.setNativePluginActive(true);
    const next = QbotdrawSettingsSchema.parse({
      ...DEFAULT_QBOTDRAW_SETTINGS,
      diagramTheme: 'high-contrast',
      customLibraries: [
        { id: 'team', name: 'Team icons', urlOrPath: '/libraries/team.xml', enabled: true },
        { id: 'off', name: 'Disabled', urlOrPath: '/libraries/off.xml', enabled: false },
      ],
    });

    await controller.saveSettings(next);
    expect(controller.getState().settings.diagramTheme).toBe('high-contrast');
    expect(refreshLibraries).toHaveBeenCalledWith(['/libraries/team.xml']);

    controller.handleInboundNotification(RPC_METHODS.SETTINGS_UPDATED, {
      settings: { ...next, diagramTheme: 'blueprint', systemPromptAppendix: 'Use ADRs.' },
    });
    expect(controller.getState().settings.diagramTheme).toBe('blueprint');
    expect(controller.getState().settings.systemPromptAppendix).toBe('Use ADRs.');
    // Library list unchanged by that broadcast: no extra refresh.
    expect(refreshLibraries).toHaveBeenCalledTimes(1);

    controller.handleInboundNotification(RPC_METHODS.SETTINGS_UPDATED, {
      settings: {
        ...next,
        customLibraries: [{ id: 'off', name: 'Disabled', urlOrPath: '/libraries/off.xml', enabled: true }],
      },
    });
    expect(refreshLibraries).toHaveBeenLastCalledWith(['/libraries/off.xml']);
    controller.destroy();
  });

  it('refreshes canvas libraries after saving even without the native plugin (embed mode)', async () => {
    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { settings: unknown };
      return Response.json({ settings: body.settings });
    }) as unknown as typeof fetch;
    const refreshLibraries = vi.fn();
    const controller = new WorkbenchStateController({ fetchFn, canvasBridge: { loadXml: vi.fn(), refreshLibraries } });
    await controller.saveSettings(
      QbotdrawSettingsSchema.parse({
        ...DEFAULT_QBOTDRAW_SETTINGS,
        customLibraries: [{ id: 'team', name: 'Team', urlOrPath: 'https://cdn.example.com/team.xml', enabled: true }],
      }),
    );
    expect(refreshLibraries).toHaveBeenCalledWith(['https://cdn.example.com/team.xml']);
    controller.destroy();
  });

  it('applies templates to the current page and imports them into a new page', async () => {
    const controller = new WorkbenchStateController();
    await controller.applyTemplate(approvalTemplate(), 'current-page');
    let state = controller.getState();
    expect(state.activePageId).toBe('page-1');
    expect(state.snapshot?.pages[0]?.nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining(['tpl-ai', 'tpl-gate']),
    );
    expect(state.snapshot?.pages[0]?.edges[0]?.edgeKind).toBe('approval_pass');

    const newPageId = await controller.applyTemplate(approvalTemplate(), 'new-page');
    state = controller.getState();
    expect(state.activePageId).toBe(newPageId);
    expect(state.snapshot?.pages).toHaveLength(2);
    const imported = state.snapshot?.pages.find((page) => page.id === newPageId);
    expect(imported?.name).toBe('Approval flow');
    expect(imported?.nodes).toHaveLength(2);
    expect(imported?.edges).toHaveLength(1);
    controller.destroy();
  });

  it('uses native HITL insertion when available and deterministic local insertion otherwise', async () => {
    const insertHitlNode = vi.fn();
    const native = new WorkbenchStateController({
      initialXml: createDemoArchitectureXml(),
      canvasBridge: { loadXml: vi.fn(), insertHitlNode },
    });
    native.setNativePluginActive(true);
    native.setSelection(['n-gateway'], { notifyBridge: false });
    expect(native.insertHitlNode('approval_gate', 'Review', 'n-gateway')).toBeNull();
    expect(insertHitlNode).toHaveBeenCalledWith('approval_gate', 'Review', 'n-gateway');
    native.destroy();

    const controller = new WorkbenchStateController({ initialXml: createDemoArchitectureXml(), fetchFn: null });
    const id = controller.insertHitlNode('approval_gate', undefined, 'n-gateway');
    const page = parseMxGraphXml(controller.getState().xml).pages[0]!;
    const node = page.nodes.find((candidate) => candidate.id === id)!;
    expect(node).toMatchObject({
      kind: 'approval_gate',
      label: '人工审批门',
      metadata: { actor_role: 'human', hitl_policy: 'approve_required', status: 'confirmed' },
    });
    expect(node.style).toContain('qbotdrawKind=approval_gate');

    await controller.saveSettings({
      ...DEFAULT_QBOTDRAW_SETTINGS,
      customNodePresets: [{
        kind: 'risk-owner',
        label: 'Risk Owner',
        category: 'Custom',
        fillColor: '#ffffff',
        strokeColor: '#e11d48',
        fontColor: '#334155',
        shape: 'rounded',
        width: 180,
        height: 70,
        defaultActorRole: 'human',
        defaultHitlPolicy: 'confirm',
      }],
    });
    const customId = controller.insertHitlNode('risk-owner');
    const custom = parseMxGraphXml(controller.getState().xml).pages[0]!.nodes.find((candidate) => candidate.id === customId)!;
    expect(custom).toMatchObject({
      kind: 'risk-owner',
      geometry: { width: 180, height: 70 },
      metadata: { actor_role: 'human', hitl_policy: 'confirm' },
    });
    controller.destroy();
  });

  it('updates node and edge semantics through direct GraphPatch operations', () => {
    const controller = new WorkbenchStateController({ initialXml: createDemoArchitectureXml() });
    controller.updateNodeSemantics('n-gateway', {
      label: 'Semantic gateway',
      kind: 'approval_gate',
      status: 'review',
      actor_role: 'human',
      hitl_policy: 'approve_required',
      trigger_type: 'high_risk',
      fallback_action: 'Escalate to on-call',
      sla: '15m',
      code_ref: 'src/gateway/router.ts:42',
      owner: 'Architecture',
      spec: 'Human approval required',
      tags: ['hitl', 'gateway'],
      extra: { risk: 'high' },
    });
    controller.updateEdgeSemantics('e-1', {
      label: 'Approved request',
      edgeKind: 'approval_pass',
      spec: 'Only after gateway approval',
      tags: ['approved'],
    });

    const page = parseMxGraphXml(controller.getState().xml).pages[0]!;
    expect(page.nodes.find((node) => node.id === 'n-gateway')).toMatchObject({
      label: 'Semantic gateway',
      kind: 'approval_gate',
      metadata: {
        status: 'review',
        actor_role: 'human',
        hitl_policy: 'approve_required',
        trigger_type: 'high_risk',
        fallback_action: 'Escalate to on-call',
        sla: '15m',
        owner: 'Architecture',
        spec: 'Human approval required',
        tags: ['hitl', 'gateway'],
        extra: { risk: 'high' },
      },
    });
    expect(page.edges.find((edge) => edge.id === 'e-1')).toMatchObject({
      label: 'Approved request',
      edgeKind: 'approval_pass',
      metadata: { spec: 'Only after gateway approval', tags: ['approved'] },
    });
    controller.destroy();
  });

  it('renders custom inspector fields from settings', async () => {
    const controller = new WorkbenchStateController({ initialXml: createDemoArchitectureXml(), fetchFn: null });
    await controller.saveSettings({
      ...DEFAULT_QBOTDRAW_SETTINGS,
      inspectorCustomFields: [{ key: 'region', label: 'Region', options: ['us', 'eu'] }],
    });
    controller.setSelection(['n-gateway'], { notifyBridge: false });
    const view = buildSemanticInspectorView(controller.getState());
    expect(view?.nodeId).toBe('n-gateway');
    expect(view?.html).toContain('data-semantic-field="extra:region"');
    expect(view?.html).toContain('<option value="eu"');
    controller.destroy();
  });
});

describe('offline HITL canvas rendering', () => {
  it('escapes highlight colors and renders rounded HITL cards with inline icons and badges', () => {
    const xml = applyGraphPatchToXml(createEmptyMxFileXml('Page', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'hitl-svg',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'gate-1', label: 'Human approval', kind: 'approval_gate' }],
    }).xml;
    const controller = new WorkbenchStateController({ initialXml: xml });
    controller.handleInboundNotification(RPC_METHODS.CANVAS_HIGHLIGHT, {
      nodeIds: ['gate-1'],
      edgeIds: [],
      color: '#f59e0b" onload="alert(1)',
    });
    const host = {
      innerHTML: '',
      querySelectorAll: () => [],
    } as unknown as HTMLElement;
    renderOfflineCanvasSvg(host, controller.getState(), vi.fn());

    expect(host.innerHTML).toContain('data-kind="approval_gate"');
    expect(host.innerHTML).toContain('rx="14"');
    expect(host.innerHTML).toContain('人工关口');
    expect(host.innerHTML).toContain('<g fill="none"');
    expect(host.innerHTML).toContain('&quot; onload=&quot;alert(1)');
    expect(host.innerHTML).not.toContain('#f59e0b" onload="alert(1)');
    controller.destroy();
  });

  it('renders disabled unavailable agents, active run button state, and done/error progress items in review panel', () => {
    const controller = new WorkbenchStateController({ initialXml: createDemoArchitectureXml(), fetchFn: null });
    const makeEl = () => ({
      innerHTML: '',
      textContent: '',
      disabled: false,
      title: '',
      value: '',
      classList: {
        toggle: vi.fn(),
        add: vi.fn(),
        remove: vi.fn(),
      },
      addEventListener: vi.fn(),
      querySelectorAll: () => [],
    });
    const runReviewBtn = makeEl();
    const multiAgentGrid = makeEl();
    const reviewProgressList = makeEl();
    const fakeDoc = {
      documentElement: { setAttribute: vi.fn() },
      getElementById: (id: string) =>
        id === 'btn-run-review'
          ? runReviewBtn
          : id === 'multi-agent-grid'
            ? multiAgentGrid
            : id === 'review-progress-list'
              ? reviewProgressList
              : null,
      querySelectorAll: () => [],
    } as unknown as Document;

    const fakeEmbedBridge = {
      isOfflineFallback: () => false,
      getPhase: () => 'ready',
      loadXml: vi.fn(),
    } as unknown as EmbedBridgeController;

    const cleanup = mountWorkbenchSidebar(fakeDoc, controller, fakeEmbedBridge);

    controller.handleInboundNotification(RPC_METHODS.BRIDGE_STATUS, {
      connectedClients: 1,
      activeRevision: 0,
      mcpConnected: true,
      providers: [
        { id: 'cli:kimi', provider: 'cli', vendor: 'kimi', label: 'Kimi Code (本机)', models: [], available: false, reason: '未检测到 kimi 命令' },
        { id: 'cli:claude', provider: 'cli', vendor: 'claude', label: 'Claude Code (本机)', models: ['sonnet'], available: true },
      ],
    });

    expect(multiAgentGrid.innerHTML).toContain('disabled');
    expect(multiAgentGrid.innerHTML).toContain('未就绪');
    // Available provider sorted before unavailable one
    expect(multiAgentGrid.innerHTML.indexOf('Claude Code')).toBeLessThan(
      multiAgentGrid.innerHTML.indexOf('Kimi Code'),
    );

    controller.handleInboundNotification(RPC_METHODS.REVIEW_PROGRESS, {
      requestId: 'rev-ui-1',
      agent: 'Claude Code (本机)',
      status: 'done',
      noteCount: 3,
      summary: '建议增加审批门超时策略',
    });
    controller.handleInboundNotification(RPC_METHODS.REVIEW_PROGRESS, {
      requestId: 'rev-ui-1',
      agent: 'Grok CLI (本机)',
      status: 'error',
      error: 'CLI exited with code 1',
    });

    expect(reviewProgressList.innerHTML).toContain('已完成（3 条）');
    expect(reviewProgressList.innerHTML).toContain('建议增加审批门超时策略');
    expect(reviewProgressList.innerHTML).toContain('失败');
    expect(reviewProgressList.innerHTML).toContain('CLI exited with code 1');
    expect(runReviewBtn.disabled).toBe(false);
    expect(runReviewBtn.textContent).toBe('开始评审');

    cleanup();
    controller.destroy();
  });
});
