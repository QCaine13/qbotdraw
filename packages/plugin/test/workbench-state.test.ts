import { describe, expect, it, vi } from 'vitest';
import {
  applyGraphPatchToXml,
  createEmptyMxFileXml,
  GraphPatch,
  makeRpcNotification,
  makeRpcRequest,
  makeRpcResult,
  parseMxGraphXml,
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
  listPendingProposals,
  stripHtmlForDisplay,
  stripTransientSpotlightFromXml,
  TRANSIENT_SPOTLIGHT_ID,
} from '../src/shared/xml-helpers.js';
import { renderChatMarkdown } from '../src/workbench/sidebar.js';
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

  it('strips HTML markup cleanly for sidebar labels and pending proposal item lists', () => {
    expect(
      stripHtmlForDisplay(
        '<b>Phone App</b><br/>iOS / Android 客户端<br/><font style="font-size:10px;">WSS 长连接</font>',
      ),
    ).toBe('Phone App');
    expect(stripHtmlForDisplay('<b>A &amp; B</b> &lt;网关&gt;')).toBe('A & B <网关>');
    expect(stripHtmlForDisplay('<b>超长标题会被截断</b>', 6)).toBe('超长标题会…');

    const xml = applyGraphPatchToXml(createEmptyMxFileXml('Page-1', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'html-draft',
      mode: 'draft',
      summary: '升级隧道池',
      ops: [
        {
          op: 'add_node',
          id: 'n-html-draft',
          proposal: true,
          proposalId: 'html-draft',
          label: '<b>[升级] 多活穿透隧道池</b><br/><font style="font-size:10px;">2+ Agent</font>',
          metadata: {
            status: 'draft',
            proposal_id: 'html-draft',
            proposal_summary: '升级隧道池',
          },
        },
      ],
    }).xml;

    const proposals = listPendingProposals(parseMxGraphXml(xml));
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.itemLabels).toEqual(['[升级] 多活穿透隧道池']);
    expect(proposals[0]!.summaryLabel).toBe('[升级] 多活穿透隧道池');
  });

  it('prefers available local CLI provider and sends unified auto mode with chat history', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'tab-cli-auto',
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
        sessionId: 'sess-cli',
        providers: [
          {
            id: 'cli:claude',
            provider: 'cli',
            vendor: 'claude',
            label: 'Claude Code (本机)',
            models: ['sonnet', 'opus'],
            available: false,
          },
          {
            id: 'cli:agy',
            provider: 'cli',
            vendor: 'agy',
            label: 'Antigravity (本机)',
            defaultModel: 'gemini-3-pro',
            models: ['gemini-3-pro', 'claude-sonnet'],
            available: true,
          },
        ],
      }),
    );
    await flushMicrotasks();

    // Auto-switched from unavailable cli:claude to available cli:agy
    expect(controller.getState().selectedAgentId).toBe('cli:agy');
    expect(controller.getState().selectedModel).toBe('');

    controller.setSelectedModel('claude-sonnet');
    const reqPromise = controller.sendChatPrompt('分析下目前的架构风险');
    const chatSendMsg = mockWs.sent.find((m) => m.method === RPC_METHODS.CHAT_SEND);
    expect(chatSendMsg?.params).toMatchObject({
      mode: 'auto',
      target: {
        provider: 'cli',
        cliId: 'agy',
        vendor: 'agy',
        model: 'claude-sonnet',
        label: 'Antigravity (本机)',
      },
    });
    const chatReqId = chatSendMsg!.id as number;
    const reqId = (chatSendMsg!.params as { requestId: string }).requestId;
    mockWs.serverSend(makeRpcResult(chatReqId, { ok: true }));
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.CHAT_COMPLETE, {
        requestId: reqId,
        text: '已经为你添上批注。',
        agent: 'Antigravity (本机)',
        model: 'claude-sonnet',
        detectedAction: 'review_notes',
      }),
    );
    await reqPromise;
    await flushMicrotasks();

    const assistantMsg = controller.getState().chatMessages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.detectedAction).toBe('review_notes');
    expect(assistantMsg?.model).toBe('claude-sonnet');

    // Switching provider resets selectedModel back to ''
    controller.setSelectedAgent('cli:claude');
    expect(controller.getState().selectedModel).toBe('');
    controller.setSelectedAgent('cli:agy');

    // Second turn carries recent history automatically
    const reqPromise2 = controller.sendChatPrompt('把刚才提到的点直接画成草稿');
    const allChatSends = mockWs.sent.filter((m) => m.method === RPC_METHODS.CHAT_SEND);
    const secondParams = allChatSends[1]!.params as {
      mode: string;
      history?: Array<{ role: string; text: string }>;
    };
    expect(secondParams.mode).toBe('auto');
    expect(secondParams.history).toEqual([
      { role: 'user', text: '分析下目前的架构风险' },
      { role: 'assistant', text: '已经为你添上批注。' },
    ]);
    mockWs.serverSend(makeRpcResult(allChatSends[1]!.id as number, { ok: true }));
    await reqPromise2;

    controller.destroy();
    wsClient.disconnect();
  });

  it('hydrates active thread on welcome, switches/creates/deletes threads, and formats Markdown safely', async () => {
    const mdHtml = renderChatMarkdown('**重点**：`edge-lb` 问题\n- 第一点\n<script>alert(1)</script>');
    expect(mdHtml).toContain('<strong>重点</strong>');
    expect(mdHtml).toContain('<code class="chat-md-code">edge-lb</code>');
    expect(mdHtml).toContain('<ul class="chat-md-list"><li>第一点</li></ul>');
    expect(mdHtml).not.toContain('<script>');
    expect(mdHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'tab-threads',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/api/threads') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            thread: { id: 'thread-new', title: '新对话', createdAt: 3000, updatedAt: 3000, messages: [] },
            threads: [
              { id: 'thread-new', title: '新对话', messageCount: 0, createdAt: 3000, updatedAt: 3000 },
              { id: 'thread-1', title: '旧讨论', messageCount: 2, createdAt: 1000, updatedAt: 2000 },
            ],
          }),
          { status: 201 },
        );
      }
      if (target.endsWith('/api/threads/thread-1') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            thread: {
              id: 'thread-1',
              title: '旧讨论',
              createdAt: 1000,
              updatedAt: 2000,
              messages: [
                { id: 'm1', role: 'user', text: '历史提问', timestamp: 1000 },
                { id: 'm2', role: 'assistant', agent: 'Claude', model: 'claude-sonnet-4-6', text: '历史回复', timestamp: 2000 },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (target.endsWith('/api/threads/thread-1') && init?.method === 'DELETE') {
        return new Response(
          JSON.stringify({
            ok: true,
            threads: [{ id: 'thread-new', title: '新对话', messageCount: 0, createdAt: 3000, updatedAt: 3000 }],
            activeThread: { id: 'thread-new', title: '新对话', createdAt: 3000, updatedAt: 3000, messages: [] },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const controller = new WorkbenchStateController({
      wsClient,
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-threads',
        providers: [],
        threads: [{ id: 'thread-1', title: '旧讨论', messageCount: 2, createdAt: 1000, updatedAt: 2000 }],
        activeThread: {
          id: 'thread-1',
          title: '旧讨论',
          createdAt: 1000,
          updatedAt: 2000,
          messages: [
            { id: 'm1', role: 'user', text: '历史提问', timestamp: 1000 },
            { id: 'm2', role: 'assistant', agent: 'Claude', text: '历史回复', timestamp: 2000 },
          ],
        },
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().activeThreadId).toBe('thread-1');
    expect(controller.getState().chatMessages.map((m) => m.text)).toEqual(['历史提问', '历史回复']);

    await controller.createNewThread();
    expect(controller.getState().activeThreadId).toBe('thread-new');
    expect(controller.getState().chatMessages).toEqual([]);

    await controller.selectThread('thread-1');
    expect(controller.getState().activeThreadId).toBe('thread-1');
    expect(controller.getState().chatMessages[1]?.model).toBe('claude-sonnet-4-6');

    await controller.deleteActiveThread();
    expect(controller.getState().activeThreadId).toBe('thread-new');

    controller.destroy();
    wsClient.disconnect();
  });

  it('adds/deletes human annotations and saves as a new file target', async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/api/file') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            filePath: '/tmp/demo.drawio',
            docTitle: 'demo.drawio',
            suggestedSaveAsPath: '/tmp/demo-v2.drawio',
          }),
          { status: 200 },
        );
      }
      if (target.endsWith('/api/file/save-as') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            filePath: '/tmp/arch-v2.drawio',
            docTitle: 'arch-v2.drawio',
            switched: true,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const controller = new WorkbenchStateController({
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    const baseXml = applyGraphPatchToXml(controller.getState().xml, {
      schemaVersion: '1.0',
      patchId: 'seed',
      mode: 'direct',
      ops: [{ op: 'add_node', id: 'n-api', label: 'API Gateway' }],
    }).xml;
    controller.updateCanvasXml(baseXml, { pushUndo: false });

    const noteId = controller.addHumanAnnotation({
      targetId: 'n-api',
      text: '这里需要熔断器',
    });
    expect(controller.getState().humanAnnotations).toHaveLength(1);
    expect(controller.getState().humanAnnotations[0]!.id).toBe(noteId);
    expect(controller.getState().humanAnnotations[0]!.targetId).toBe('n-api');
    expect(controller.getState().humanAnnotations[0]!.text).toContain('这里需要熔断器');

    const info = await controller.fetchFileInfo();
    expect(info.suggestedSaveAsPath).toBe('/tmp/demo-v2.drawio');
    expect(controller.getState().filePath).toBe('/tmp/demo.drawio');

    const saveRes = await controller.saveAsFile({
      targetPath: '/tmp/arch-v2.drawio',
      switchTarget: true,
    });
    expect(saveRes.ok).toBe(true);
    expect(controller.getState().filePath).toBe('/tmp/arch-v2.drawio');
    expect(controller.getState().docTitle).toBe('arch-v2.drawio');

    controller.deleteHumanAnnotation(noteId);
    expect(controller.getState().humanAnnotations).toHaveLength(0);

    controller.destroy();
  });

  it('flushes live Draw.io XML via canvasBridge.requestXml() before sending chat prompt', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-flush',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const staleXml = createEmptyMxFileXml('Arch');
    const noteXml = applyGraphPatchToXml(staleXml, {
      schemaVersion: '1.0',
      patchId: 'add-empty-note',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'im-gateway', label: 'IM Gateway' },
        { op: 'add_human_annotation', id: 'human-1', targetId: 'im-gateway', text: '' },
      ],
    }).xml;
    const flushedXml = noteXml.replace(
      '双击输入意见…',
      '把这个放大一些&lt;div&gt;&lt;br&gt;&lt;/div&gt;',
    );

    const requestXml = vi.fn(async () => flushedXml);
    const controller = new WorkbenchStateController({
      initialXml: noteXml,
      wsClient,
      canvasBridge: {
        loadXml: vi.fn(),
        requestXml,
      },
    });

    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-flush',
        providers: [{ id: 'cli:claude', provider: 'cli', label: 'Claude', models: [], available: true }],
      }),
    );
    await flushMicrotasks();

    const chatPromise = controller.sendChatPrompt('请按标注处理');
    await flushMicrotasks();
    expect(requestXml).toHaveBeenCalledTimes(1);

    const chatReq = mockWs.sent.find((m) => m.method === RPC_METHODS.CHAT_SEND);
    expect(chatReq).toBeDefined();
    expect((chatReq?.params as { xml: string }).xml).toContain('把这个放大一些');
    expect(controller.getState().humanAnnotations[0]?.text).toBe('把这个放大一些');

    mockWs.serverSend(makeRpcResult(chatReq!.id as number, { ok: true }));
    await chatPromise;

    const annPromise = controller.sendHumanAnnotationToAgent({
      noteId: 'human-1',
      targetId: 'im-gateway',
      text: '这个节点要扩容',
      xml: flushedXml,
    });
    const annReq = mockWs.sent.filter((m) => m.method === RPC_METHODS.CHAT_SEND).pop();
    expect(annReq?.params).toMatchObject({
      annotationId: 'human-1',
      selectedIds: ['im-gateway'],
    });
    mockWs.serverSend(makeRpcResult(annReq!.id as number, { ok: true }));
    await annPromise;

    controller.destroy();
    wsClient.disconnect();
  });

  it('switches activePageId on setSelectionFromCanvas, filters unavailable multi-review agents, avoids model leakage, and surfaces review progress + errors', async () => {
    const mockWs = new MockWebSocket();
    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-review',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });

    const multiPageXml = applyGraphPatchToXml(createEmptyMxFileXml('Page-1', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'add-p2',
      mode: 'direct',
      ops: [{ op: 'add_page', id: 'page-2', name: '毛利模型' }],
    }).xml;

    const controller = new WorkbenchStateController({
      initialXml: multiPageXml,
      wsClient,
      canvasBridge: {
        loadXml: vi.fn(),
        requestXml: async () => multiPageXml,
      },
    });

    wsClient.connect();
    mockWs.serverOpen();
    mockWs.serverSend(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 'sess-rev',
        providers: [
          { id: 'cli:claude', provider: 'cli', vendor: 'claude', label: 'Claude Code (本机)', models: ['sonnet'], available: true },
          { id: 'cli:agy', provider: 'cli', vendor: 'agy', label: 'Antigravity (本机)', models: ['gemini-3'], available: true },
          { id: 'cli:kimi', provider: 'cli', vendor: 'kimi', label: 'Kimi Code (本机)', models: [], available: false, reason: '未安装' },
        ],
      }),
    );
    await flushMicrotasks();

    // Unavailable cli:kimi must be filtered out of default multiReviewAgentIds
    expect(controller.getState().multiReviewAgentIds).toEqual(['cli:claude', 'cli:agy']);
    controller.toggleMultiReviewAgent('cli:kimi');
    expect(controller.getState().multiReviewAgentIds).toEqual(['cli:claude', 'cli:agy']);

    // selectedModel on claude must not leak to agy target
    controller.setSelectedAgent('cli:claude');
    controller.setSelectedModel('opus');
    expect(controller.buildAgentTarget('cli:claude').model).toBe('opus');
    expect(controller.buildAgentTarget('cli:agy').model).toBeUndefined();

    // Switching page inside Draw.io switches activePageId and notifies Bridge even when selection stays empty
    const switched = controller.setSelectionFromCanvas([], 'page-2');
    expect(switched).toBe(true);
    expect(controller.getState().activePageId).toBe('page-2');
    const pageSelMsg = mockWs.sent.filter((m) => m.method === RPC_METHODS.CANVAS_SELECTION_CHANGED).pop();
    expect(pageSelMsg?.params).toMatchObject({ pageId: 'page-2', selectedIds: [] });

    const requestSpy = vi.spyOn(wsClient, 'request');
    const reviewPromise = controller.runParallelReview('检查权限边界');
    await flushMicrotasks();
    expect(controller.getState().reviewRunning).toBe(true);
    expect(requestSpy).toHaveBeenCalledWith(
      RPC_METHODS.REVIEW_RUN_MULTI,
      expect.objectContaining({ pageId: 'page-2' }),
      210_000,
    );

    const revReq = mockWs.sent.find((m) => m.method === RPC_METHODS.REVIEW_RUN_MULTI)!;
    mockWs.serverSend(
      makeRpcResult(revReq.id as number, {
        requestId: (revReq.params as { requestId: string }).requestId,
        results: [
          {
            agent: 'Claude Code (本机)',
            status: 'done',
            layerId: 'layer-review-claude-code',
            noteCount: 2,
            summary: '需要补充异常回滚',
          },
          {
            agent: 'Antigravity (本机)',
            status: 'error',
            noteCount: 0,
            error: '超时 180s',
          },
        ],
      }),
    );
    await reviewPromise;

    expect(controller.getState().reviewRunning).toBe(false);
    expect(controller.getState().reviewProgress['Claude Code (本机)']).toMatchObject({
      status: 'done',
      noteCount: 2,
      summary: '需要补充异常回滚',
    });
    expect(controller.getState().reviewProgress['Antigravity (本机)']).toMatchObject({
      status: 'error',
      error: '超时 180s',
    });
    expect(controller.getState().chatMessages.at(-1)?.text).toContain('毛利模型');
    expect(controller.getState().chatMessages.at(-1)?.text).toContain('需要补充异常回滚');
    expect(controller.getState().chatMessages.at(-1)?.text).toContain('超时 180s');

    controller.destroy();
    wsClient.disconnect();
  });

  it('hydrates designContext from welcome, reacts to context.updated, and supports REST CRUD', async () => {
    const mockWs = new MockWebSocket();
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock: typeof fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      fetchCalls.push({ url, method, body });

      if (method === 'PUT' && url.endsWith('/api/context')) {
        const parsed = JSON.parse(body ?? '{}') as { documentBrief?: string; pageNote?: string; pageId?: string };
        return new Response(
          JSON.stringify({
            context: {
              schemaVersion: '1.0',
              documentBrief: parsed.documentBrief ?? '',
              pageNotes: parsed.pageId && parsed.pageNote ? { [parsed.pageId]: parsed.pageNote } : {},
              entries: [
                {
                  id: 'ctx-saved-1',
                  scope: 'document',
                  kind: 'decision',
                  content: '已确认采用双活网关',
                  source: 'user',
                  createdAt: 1000,
                  updatedAt: 1000,
                },
              ],
              updatedAt: 1000,
              updatedBy: 'user',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'DELETE' && url.includes('/api/context/entries/')) {
        return new Response(
          JSON.stringify({
            ok: true,
            context: {
              schemaVersion: '1.0',
              documentBrief: '核心目标：低延迟',
              pageNotes: {},
              entries: [],
              updatedAt: 2000,
              updatedBy: 'user',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'DELETE' && url.endsWith('/api/context')) {
        return new Response(
          JSON.stringify({
            ok: true,
            context: {
              schemaVersion: '1.0',
              documentBrief: '',
              pageNotes: {},
              entries: [],
              updatedAt: 3000,
              updatedBy: 'user',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-ctx',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });
    const controller = new WorkbenchStateController({ wsClient, fetchFn: fetchMock });
    wsClient.connect();
    mockWs.serverOpen();

    const helloReq = mockWs.sent.find((m) => m.method === RPC_METHODS.HELLO)!;
    mockWs.serverSend(
      makeRpcResult(helloReq.id as number, {
        protocolVersion: '1.0',
        bridgeVersion: '0.1.0',
        sessionId: 'sess-ctx',
        providers: [],
        designContext: {
          schemaVersion: '1.0',
          documentBrief: '初始背景：支付清结算系统',
          pageNotes: { 'page-1': 'P99 < 120ms' },
          entries: [],
          updatedAt: 500,
          updatedBy: 'Gemini',
        },
      }),
    );
    await flushMicrotasks();

    expect(controller.getState().designContext.documentBrief).toBe('初始背景：支付清结算系统');
    expect(controller.getState().designContext.pageNotes['page-1']).toBe('P99 < 120ms');

    // Inbound context.updated from external agent sets banner notice
    mockWs.serverSend(
      makeRpcNotification(RPC_METHODS.DESIGN_CONTEXT_UPDATED, {
        context: {
          schemaVersion: '1.0',
          documentBrief: '初始背景：支付清结算系统',
          pageNotes: { 'page-1': 'P99 < 120ms' },
          entries: [
            {
              id: 'ctx-g1',
              scope: 'document',
              kind: 'constraint',
              title: '幂等要求',
              content: '所有支付回调必须幂等',
              source: 'Gemini',
              createdAt: 600,
              updatedAt: 600,
            },
          ],
          updatedAt: 600,
          updatedBy: 'Gemini',
        },
      }),
    );
    expect(controller.getState().designContext.entries).toHaveLength(1);
    expect(controller.getState().bannerNotice).toContain('Gemini');

    // Save, delete entry, clear
    const saved = await controller.saveDesignContext({
      documentBrief: '核心目标：低延迟',
      pageId: 'page-1',
      pageNote: '注意限流',
    });
    expect(saved.documentBrief).toBe('核心目标：低延迟');
    expect(controller.getState().designContext.entries).toHaveLength(1);

    const afterDelete = await controller.deleteDesignContextEntry('ctx-saved-1');
    expect(afterDelete.entries).toHaveLength(0);

    const afterClear = await controller.clearDesignContext();
    expect(afterClear.documentBrief).toBe('');
    expect(fetchCalls.map((c) => `${c.method}:${c.url.split('/api')[1]}`)).toEqual([
      'PUT:/context',
      'DELETE:/context/entries/ctx-saved-1',
      'DELETE:/context',
    ]);

    controller.destroy();
    wsClient.disconnect();
  });
});
