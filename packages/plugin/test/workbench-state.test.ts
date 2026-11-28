import { describe, expect, it, vi } from 'vitest';
import {
  applyGraphPatchToXml,
  createEmptyMxFileXml,
  GraphPatch,
  makeRpcNotification,
  makeRpcRequest,
  makeRpcResult,
  PROTOCOL_VERSION,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import {
  BridgeWsClient,
  WebSocketLike,
  WS_READY_STATE,
} from '../src/shared/ws-client.js';
import {
  createDemoArchitectureXml,
  stripTransientSpotlightFromXml,
  TRANSIENT_SPOTLIGHT_ID,
} from '../src/shared/xml-helpers.js';
import { WorkbenchStateController } from '../src/workbench/state.js';

class MockWebSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((ev?: unknown) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.();
  }

  serverOpen(): void {
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.();
  }

  serverSend(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('WorkbenchStateController & BridgeWsClient', () => {
  it('handles WS handshake, /api/agents fetch, selection-as-context, review layers, and clear-layer safety', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-wb',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const loadedXmls: string[] = [];
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        agents: [
          { id: 'anthropic', provider: 'llm', vendor: 'anthropic', label: 'Claude', models: ['claude-sonnet-4-5'], available: true },
          { id: 'deepseek', provider: 'llm', vendor: 'deepseek', label: 'DeepSeek', models: ['deepseek-reasoner'], available: true },
          { id: 'qbot-main', provider: 'qbot', label: 'qbot', models: [], available: true },
        ],
      }),
    })) as unknown as typeof fetch;

    const controller = new WorkbenchStateController({
      bridgeHttpUrl: 'http://127.0.0.1:17734',
      initialXml: createDemoArchitectureXml(),
      wsClient,
      canvasBridge: {
        loadXml: (xml) => loadedXmls.push(xml),
      },
      fetchFn: mockFetch,
    });

    // Connect & complete hello handshake
    wsClient.connect();
    mockWs.serverOpen();
    expect(mockWs.sent[0]).toMatchObject({
      jsonrpc: '2.0',
      method: RPC_METHODS.HELLO,
    });
    const helloId = mockWs.sent[0]!.id as number;
    mockWs.serverSend(
      makeRpcResult(helloId, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-1',
        providers: [],
        mcpEndpoint: 'http://127.0.0.1:17734/mcp',
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().connectionStatus).toBe('connected');
    // Initial canvas.sync pushed on welcome
    expect(mockWs.sent.some((m) => m.method === RPC_METHODS.CANVAS_SYNC)).toBe(true);

    // Fetch /api/agents
    const agents = await controller.refreshAgents();
    expect(agents).toHaveLength(3);
    expect(controller.getState().providers.map((p) => p.label)).toEqual([
      'Claude',
      'DeepSeek',
      'qbot',
    ]);

    // Selection-as-Context with metadata + 1-hop neighbors
    controller.toggleSelectionId('n-gateway');
    const ctx = controller.getState().selectionContext;
    expect(ctx?.selectedNodeIds).toEqual(['n-gateway']);
    expect(ctx?.primaryNodes[0]?.metadata.code_ref).toBe('src/gateway/router.ts:42');
    expect(ctx?.neighborNodes.map((n) => n.id)).toEqual(
      expect.arrayContaining(['n-client', 'n-orders']),
    );
    expect(
      mockWs.sent.some(
        (m) =>
          m.method === RPC_METHODS.CANVAS_SELECTION_CHANGED &&
          (m.params as { selectedIds: string[] }).selectedIds.includes('n-gateway'),
      ),
    ).toBe(true);

    // Apply a remote review note patch onto isolated layer-review-claude
    const reviewPatch: GraphPatch = {
      schemaVersion: '1.0',
      patchId: 'rev-1',
      mode: 'direct',
      ops: [
        {
          op: 'add_review_note',
          targetId: 'n-gateway',
          agent: 'Claude',
          severity: 'warning',
          title: 'Rate-limit burst',
          body: 'Add circuit breaker before Order Service.',
        },
      ],
    };
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CANVAS_APPLY_PATCH, {
        patch: reviewPatch,
        revision: 2,
      }),
    );
    await flushMicrotasks();

    const reviewLayers = controller.getState().reviewLayers;
    expect(reviewLayers).toHaveLength(1);
    expect(reviewLayers[0]).toMatchObject({
      id: 'layer-review-claude',
      visible: true,
      noteCount: 1,
    });
    expect(loadedXmls.length).toBeGreaterThan(0);

    // Toggle review layer visibility off & back on
    controller.toggleReviewLayerVisibility('layer-review-claude');
    expect(controller.getState().reviewLayers[0]?.visible).toBe(false);
    expect(controller.getState().xml).toContain('visible="0"');

    controller.toggleReviewLayerVisibility('layer-review-claude');
    expect(controller.getState().reviewLayers[0]?.visible).toBe(true);

    // Clear review layer removes notes & layer, while base layer 1 is protected
    expect(controller.clearReviewLayer('1')).toBe(0);
    expect(controller.clearReviewLayer('layer-review-claude')).toBeGreaterThan(0);
    expect(controller.getState().reviewLayers).toHaveLength(0);

    controller.destroy();
    wsClient.disconnect();
  });

  it('dispatches Draft Accept / Reject over WS and supports Undo AI Patch', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-drafts',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const controller = new WorkbenchStateController({
      initialXml: createDemoArchitectureXml(),
      wsClient,
    });

    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-drafts',
        providers: [],
      }),
    );
    await flushMicrotasks();

    // Receive a draft proposal patch from Bridge
    const draftPatch: GraphPatch = {
      schemaVersion: '1.0',
      patchId: 'prop-cache',
      author: 'Claude',
      mode: 'draft',
      ops: [
        {
          op: 'add_node',
          id: 'n-redis',
          label: 'Redis Cache',
          kind: 'database',
          nearNodeId: 'n-orders',
          direction: 'down',
          proposal: true,
          proposalId: 'prop-cache',
          agent: 'Claude',
        },
        {
          op: 'add_edge',
          id: 'e-redis',
          source: 'n-orders',
          target: 'n-redis',
          label: 'Cache Lookup',
          proposal: true,
          proposalId: 'prop-cache',
          agent: 'Claude',
        },
      ],
    };

    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CANVAS_APPLY_PATCH, {
        patch: draftPatch,
        revision: 3,
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().pendingProposals).toHaveLength(1);
    const proposal = controller.getState().pendingProposals[0]!;
    expect(proposal.proposalId).toBe('prop-cache');
    expect(proposal.nodeIds).toEqual(['n-redis']);
    expect(proposal.edgeIds).toEqual(['e-redis']);

    // Accept proposal dispatches RPC_METHODS.PROPOSAL_ACCEPT
    const acceptPromise = controller.acceptProposal(proposal);
    const acceptReq = mockWs.sent.find((m) => m.method === RPC_METHODS.PROPOSAL_ACCEPT);
    expect(acceptReq).toBeDefined();
    expect(acceptReq?.params).toEqual({
      pageId: 'page-1',
      proposalId: 'prop-cache',
    });

    // Bridge responds with accepted XML
    const acceptedXml = applyGraphPatchToXml(controller.getState().xml, {
      schemaVersion: '1.0',
      patchId: 'acc-1',
      mode: 'direct',
      ops: [{ op: 'accept_proposal', proposalId: 'prop-cache' }],
    }).xml;
    mockWs.serverSend(makeRpcResult(acceptReq!.id as number, { resultingXml: acceptedXml, revision: 4 }));
    await acceptPromise;

    expect(controller.getState().pendingProposals).toHaveLength(0);

    // Offline Reject test on a fresh draft
    wsClient.disconnect();
    const draft2Xml = applyGraphPatchToXml(controller.getState().xml, {
      schemaVersion: '1.0',
      patchId: 'prop-dlq',
      mode: 'draft',
      ops: [
        {
          op: 'add_node',
          id: 'n-dlq',
          label: 'Dead Letter Queue',
          kind: 'queue',
          proposal: true,
          proposalId: 'prop-dlq',
        },
      ],
    }).xml;
    controller.updateCanvasXml(draft2Xml, { pushUndo: true });
    expect(controller.getState().pendingProposals).toHaveLength(1);

    await controller.rejectProposal(controller.getState().pendingProposals[0]!);
    expect(controller.getState().pendingProposals).toHaveLength(0);
    expect(controller.getState().xml).not.toContain('Dead Letter Queue');

    // Local Undo restores pre-reject XML
    const undone = await controller.undoAiPatch();
    expect(undone).toBe(true);
    expect(controller.getState().xml).toContain('Dead Letter Queue');

    controller.destroy();
  });

  it('handles qbot approval banner requests and sends validated QbotApprovalDecisionParams back over WS', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-qbot',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const controller = new WorkbenchStateController({ wsClient });
    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-qbot',
        providers: [],
      }),
    );
    await flushMicrotasks();

    // Bridge pushes incoming qbot approval request
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.QBOT_APPROVAL_REQUESTED, {
        toolCallId: 'tc-42',
        conversationId: 'conv-1',
        botId: 'architect-bot',
        toolName: 'mcp.qbotdraw.propose_patch',
        summary: 'Add Redis cache node in draft mode',
        argumentsPreview: { opsCount: 2 },
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().pendingApprovals).toHaveLength(1);
    expect(controller.getState().pendingApprovals[0]?.toolCallId).toBe('tc-42');

    // User clicks Approve (or Answer with reason)
    const decidePromise = controller.decideQbotApproval({
      toolCallId: 'tc-42',
      decision: 'approve',
      reason: 'Looks good, keep in draft layer',
    });

    const decideReq = mockWs.sent.find((m) => m.method === RPC_METHODS.QBOT_APPROVAL_DECIDE);
    expect(decideReq).toBeDefined();
    expect(decideReq?.params).toEqual({
      toolCallId: 'tc-42',
      decision: 'approve',
      reason: 'Looks good, keep in draft layer',
    });

    mockWs.serverSend(makeRpcResult(decideReq!.id as number, { ok: true }));
    await decidePromise;

    expect(controller.getState().pendingApprovals).toHaveLength(0);

    // Verify Roundtable clone + Dry-Run step highlight playback
    const clonedPageId = controller.cloneActivePageForRoundtable('Option B (Async)');
    expect(controller.getState().snapshot?.pages.some((p) => p.id === clonedPageId)).toBe(true);

    // Bridge responds to dry-run completion with steps
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CHAT_COMPLETE, {
        requestId: 'dry-1',
        text: 'Walkthrough complete.',
        dryRunSteps: [
          {
            stepIndex: 0,
            totalSteps: 2,
            title: 'Step 1: Ingress',
            explanation: 'Request hits API Gateway',
            nodeIds: ['n-gateway'],
            edgeIds: ['e-1'],
          },
          {
            stepIndex: 1,
            totalSteps: 2,
            title: 'Step 2: Order write',
            explanation: 'Order Service writes to Orders DB',
            nodeIds: ['n-orders', 'n-db'],
            edgeIds: ['e-3'],
          },
        ],
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().dryRunActiveIndex).toBe(0);
    expect(controller.getState().activeHighlight?.nodeIds).toEqual(['n-gateway']);

    controller.stepDryRun(1);
    expect(controller.getState().dryRunActiveIndex).toBe(1);
    expect(controller.getState().activeHighlight?.nodeIds).toEqual(['n-orders', 'n-db']);

    // Verify inbound Bridge RPC `canvas.get_snapshot` responds cleanly
    mockWs.serverSend(makeRpcRequest(99, RPC_METHODS.CANVAS_GET_SNAPSHOT, {}));
    await flushMicrotasks();
    const snapshotReply = mockWs.sent.find((m) => m.id === 99);
    expect(snapshotReply?.result).toMatchObject({
      activePageId: clonedPageId,
    });

    controller.destroy();
    wsClient.disconnect();
  });

  it('handles inbound canvas.sync & canvas.set_layer_visibility without echo, respects undo ok:false, omits generic qbot botId, and clears streaming placeholder on chat.error', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-contracts',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const loadedXmls: string[] = [];
    const controller = new WorkbenchStateController({
      initialXml: createDemoArchitectureXml(),
      wsClient,
      canvasBridge: {
        loadXml: (xml) => loadedXmls.push(xml),
      },
    });

    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-contracts',
        providers: [
          { id: 'qbot', provider: 'qbot', label: 'qbot', models: [], available: true },
          { id: 'qbot-with-bot', provider: 'qbot', label: 'qbot arch', models: ['bot-arch-1'], available: true },
          { id: 'anthropic', provider: 'llm', vendor: 'anthropic', label: 'Claude', models: ['claude-sonnet-4-5'], available: true },
        ],
      }),
    );
    await flushMicrotasks();

    // 1. Generic qbot provider omits botId so Bridge auto-discovers via /v1/bots; cached model sets botId
    expect(controller.buildAgentTarget('qbot')).toEqual({
      provider: 'qbot',
      label: 'qbot',
    });
    expect(controller.buildAgentTarget('qbot-with-bot')).toEqual({
      provider: 'qbot',
      botId: 'bot-arch-1',
      label: 'qbot arch',
    });

    // 2. Inbound canvas.sync notification updates canvas without echoing canvas.sync back
    const syncedXml = applyGraphPatchToXml(createDemoArchitectureXml(), {
      schemaVersion: '1.0',
      patchId: 'sync-rev',
      mode: 'direct',
      ops: [
        {
          op: 'add_review_note',
          targetId: 'n-gateway',
          agent: 'Claude',
          body: 'Synced from peer',
        },
      ],
    }).xml;
    const syncCountBefore = mockWs.sent.filter((m) => m.method === RPC_METHODS.CANVAS_SYNC).length;
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CANVAS_SYNC, {
        xml: syncedXml,
        activePageId: 'page-1',
        selectedIds: ['n-gateway'],
        revision: 12,
        docTitle: 'reloaded.drawio',
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().revision).toBe(12);
    expect(controller.getState().docTitle).toBe('reloaded.drawio');
    expect(controller.getState().reviewLayers).toHaveLength(1);
    expect(loadedXmls[loadedXmls.length - 1]).toBe(syncedXml);
    expect(mockWs.sent.filter((m) => m.method === RPC_METHODS.CANVAS_SYNC).length).toBe(syncCountBefore);

    // 3. Inbound canvas.set_layer_visibility notification toggles visibility with no echo
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CANVAS_SET_LAYER_VISIBILITY, {
        layerId: 'layer-review-claude',
        visible: false,
      }),
    );
    await flushMicrotasks();
    expect(controller.getState().reviewLayers[0]?.visible).toBe(false);
    expect(mockWs.sent.filter((m) => m.method === RPC_METHODS.CANVAS_SYNC).length).toBe(syncCountBefore);

    // 4. Bridge canvas.undo returning ok:false does NOT claim undo succeeded or drop local stack
    const undoPromise = controller.undoAiPatch();
    const undoReq = mockWs.sent.find((m) => m.method === 'canvas.undo');
    expect(undoReq).toBeDefined();
    mockWs.serverSend(
      makeRpcResult(undoReq!.id as number, {
        ok: false,
        revision: 12,
        xml: controller.getState().xml,
        canUndo: false,
        canRedo: false,
      }),
    );
    await expect(undoPromise).resolves.toBe(false);
    expect(controller.getState().bannerNotice).toBe('没有可撤销的修改');

    // 5. chat.error removes stuck empty streaming assistant placeholder for that requestId
    const chatPromise = controller.sendChatPrompt('Add caching');
    const chatReq = mockWs.sent.find((m) => m.method === RPC_METHODS.CHAT_SEND);
    const reqId = (chatReq!.params as { requestId: string }).requestId;
    mockWs.serverSend(makeRpcResult(chatReq!.id as number, { accepted: true }));
    await chatPromise;

    expect(
      controller.getState().chatMessages.some((m) => m.requestId === reqId && m.streaming),
    ).toBe(true);

    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CHAT_ERROR, {
        requestId: reqId,
        code: 'provider_error',
        message: 'API key missing',
      }),
    );
    await flushMicrotasks();

    expect(
      controller.getState().chatMessages.some((m) => m.requestId === reqId && m.streaming),
    ).toBe(false);
    expect(
      controller.getState().chatMessages.some((m) => m.requestId === reqId && m.role === 'error'),
    ).toBe(true);

    controller.destroy();
    wsClient.disconnect();
  });

  it('hydrates new tab from welcome.activeCanvas without pushing blank sync, and supports inspectProposal spotlight without dirtying XML', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'tab-new',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const bridgeXml = applyGraphPatchToXml(createEmptyMxFileXml('Page-1', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'prop-cua-split',
      author: 'Codex',
      summary: '把接入方式拆成 CLI 和 MCP',
      mode: 'draft',
      ops: [
        {
          op: 'add_node',
          id: 'n-cua',
          label: 'Computer Use 接入',
          kind: 'service',
          position: { x: 120, y: 140 },
        },
        {
          op: 'add_node',
          id: 'n-cli',
          label: 'CLI 接入',
          kind: 'service',
          nearNodeId: 'n-cua',
          direction: 'right',
        },
      ],
    }).xml;

    const loadedXmls: string[] = [];
    const tempXmls: string[] = [];
    const highlights: unknown[] = [];
    const controller = new WorkbenchStateController({
      wsClient, // Starts with blank Page-1 XML
      canvasBridge: {
        loadXml: (xml) => loadedXmls.push(xml),
        showTemporaryXml: (xml) => tempXmls.push(xml),
        highlightCells: (params) => highlights.push(params),
      },
    });

    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-tab-2',
        providers: [],
        activeCanvas: {
          docTitle: 'demo.drawio',
          xml: bridgeXml,
          activePageId: 'page-1',
          selectedIds: [],
          revision: 3,
          hasContent: true,
        },
      }),
    );
    await flushMicrotasks();

    // New tab hydrated Bridge canvas and NEVER pushed a blank canvas.sync overwrite
    expect(mockWs.sent.some((m) => m.method === RPC_METHODS.CANVAS_SYNC)).toBe(false);
    expect(controller.getState().revision).toBe(3);
    expect(controller.getState().docTitle).toBe('demo.drawio');
    expect(loadedXmls[loadedXmls.length - 1]).toBe(bridgeXml);

    // Proposal card carries purpose + itemLabels
    const proposals = controller.getState().pendingProposals;
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.purpose).toBe('把接入方式拆成 CLI 和 MCP');
    expect(proposals[0]!.itemLabels).toEqual(['Computer Use 接入', 'CLI 接入']);

    // Select an existing node BEFORE inspecting the proposal
    controller.setSelection(['n-cua'], { notifyBridge: false });
    expect(controller.getState().selectedIds).toEqual(['n-cua']);

    // "在图上查看" selects proposal items and pushes transient spotlight XML without dirtying stored XML or sending canvas.sync
    const syncCountBefore = mockWs.sent.filter((m) => m.method === RPC_METHODS.CANVAS_SYNC).length;
    controller.inspectProposal(proposals[0]!);
    expect(controller.getState().inspectedProposalId).toBe('prop-cua-split');
    expect(controller.getState().selectedIds).toEqual(['n-cua', 'n-cli']);
    expect(highlights.length).toBeGreaterThan(0);
    expect(tempXmls[tempXmls.length - 1]).toContain(TRANSIENT_SPOTLIGHT_ID);
    expect(controller.getState().xml).not.toContain(TRANSIENT_SPOTLIGHT_ID);
    expect(mockWs.sent.filter((m) => m.method === RPC_METHODS.CANVAS_SYNC).length).toBe(
      syncCountBefore,
    );

    // If Draw.io echoes the spotlight XML on edit, updateCanvasXml strips it cleanly
    const echoedSpotlightXml = tempXmls[tempXmls.length - 1]!;
    expect(stripTransientSpotlightFromXml(echoedSpotlightXml)).not.toContain(TRANSIENT_SPOTLIGHT_ID);
    controller.updateCanvasXml(echoedSpotlightXml, { pushUndo: false, syncToBridge: false });
    expect(controller.getState().xml).not.toContain(TRANSIENT_SPOTLIGHT_ID);

    // Clicking inspect again ("取消查看") restores pre-preview selection ('n-cua') and notifies Bridge
    const selCountBeforeExit = mockWs.sent.filter(
      (m) => m.method === RPC_METHODS.CANVAS_SELECTION_CHANGED,
    ).length;
    controller.inspectProposal(controller.getState().pendingProposals[0]!);
    expect(controller.getState().inspectedProposalId).toBeNull();
    expect(controller.getState().selectedIds).toEqual(['n-cua']);
    const selMessages = mockWs.sent.filter(
      (m) => m.method === RPC_METHODS.CANVAS_SELECTION_CHANGED,
    );
    expect(selMessages.length).toBeGreaterThan(selCountBeforeExit);
    expect((selMessages[selMessages.length - 1]!.params as { selectedIds: string[] }).selectedIds).toEqual([
      'n-cua',
    ]);

    controller.destroy();
    wsClient.disconnect();
  });

  it('preserves local edits on canvas.conflict and lets user pull remote or force-push local', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'tab-conflict',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const localXml = applyGraphPatchToXml(createEmptyMxFileXml('Page-1', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'local-edit',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n-local', label: '本地修改', kind: 'service' }],
    }).xml;
    const remoteXml = applyGraphPatchToXml(createEmptyMxFileXml('Page-1', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'remote-edit',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'n-local', label: '旧节点', kind: 'service' },
        { op: 'add_node', id: 'n-remote', label: '远端新增 B', kind: 'service' },
      ],
    }).xml;

    const loadedXmls: string[] = [];
    const controller = new WorkbenchStateController({
      initialXml: localXml,
      wsClient,
      canvasBridge: {
        loadXml: (xml) => loadedXmls.push(xml),
      },
    });

    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-conflict',
        providers: [],
        activeCanvas: {
          docTitle: 'shared.drawio',
          xml: localXml,
          activePageId: 'page-1',
          selectedIds: [],
          revision: 1,
          hasContent: true,
        },
      }),
    );
    await flushMicrotasks();

    // Simulate receiving canvas.conflict while user holds local edits
    const loadsBeforeConflict = loadedXmls.length;
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CANVAS_CONFLICT, {
        serverRevision: 2,
        clientBaseRevision: 1,
        serverXml: remoteXml,
        docTitle: 'shared.drawio',
        activePageId: 'page-1',
        selectedIds: ['n-remote'],
        reason: '共享画布已更新',
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().syncConflict?.serverRevision).toBe(2);
    // Local XML was preserved and NOT clobbered
    expect(controller.getState().xml).toContain('本地修改');
    expect(controller.getState().xml).not.toContain('远端新增 B');
    expect(loadedXmls.length).toBe(loadsBeforeConflict);

    // Option 1: acceptRemoteConflict loads remote while keeping local edit undoable
    controller.acceptRemoteConflict();
    expect(controller.getState().syncConflict).toBeNull();
    expect(controller.getState().xml).toContain('远端新增 B');
    expect(controller.getState().revision).toBe(2);
    expect(controller.getState().undoStackDepth).toBeGreaterThan(0);

    // Trigger another conflict to verify Option 2: forcePushLocalConflict
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CANVAS_CONFLICT, {
        serverRevision: 3,
        clientBaseRevision: 2,
        serverXml: remoteXml,
        activePageId: 'page-1',
        selectedIds: [],
      }),
    );
    await flushMicrotasks();

    controller.forcePushLocalConflict();
    expect(controller.getState().syncConflict).toBeNull();
    const forcedMsg = [...mockWs.sent]
      .reverse()
      .find((m) => m.method === RPC_METHODS.CANVAS_SYNC && (m.params as { force?: boolean }).force);
    expect(forcedMsg).toBeDefined();
    expect((forcedMsg!.params as { baseRevision: number; revision: number; force: boolean })).toMatchObject({
      baseRevision: 3,
      revision: 4,
      force: true,
    });

    controller.destroy();
    wsClient.disconnect();
  });
});
