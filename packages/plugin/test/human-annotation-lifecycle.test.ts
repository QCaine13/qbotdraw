import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyGraphPatchToXml,
  createEmptyMxFileXml,
  GraphPatch,
  HUMAN_PROPOSED_THEME,
  makeRpcResult,
  parseMxGraphXml,
  parseStyle,
  PROTOCOL_VERSION,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import {
  DrawioHostWindowLike,
  DrawioUiLike,
  HUMAN_SENDING_STALE_MS,
  installQbotDrawPlugin,
  MxCellLike,
} from '../src/drawio-plugin/index.js';
import { BridgeWsClient, WebSocketLike, WS_READY_STATE } from '../src/shared/ws-client.js';
import {
  countOpenHumanAnnotations,
  getActivePage,
  HumanAnnotationSummary,
  listHumanAnnotations,
  sortHumanAnnotationsOpenFirst,
  stripHtmlForDisplay,
} from '../src/shared/xml-helpers.js';
import { buildHumanAnnotationPanelView } from '../src/workbench/sidebar.js';
import { WorkbenchStateController } from '../src/workbench/state.js';

// ---------------------------------------------------------------------------
// Minimal fake DOM (the plugin only needs createElement / appendChild / attrs)
// ---------------------------------------------------------------------------

class FakeElement {
  id = '';
  className = '';
  type = '';
  title = '';
  textContent = '';
  disabled = false;
  readonly style: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  children: FakeElement[] = [];
  parent: FakeElement | null = null;

  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  appendChild(child: FakeElement): FakeElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  set innerHTML(_v: string) {
    this.children = [];
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(): void {}
  dispatch(type: string): { stopped: boolean; prevented: boolean } {
    const ev = {
      stopped: false,
      prevented: false,
      stopPropagation() {
        ev.stopped = true;
      },
      preventDefault() {
        ev.prevented = true;
      },
    };
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    return ev;
  }
  click(): void {
    this.dispatch('click');
  }
  descendants(): FakeElement[] {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }
}

class FakeDocument {
  readonly head: FakeElement;
  constructor() {
    this.head = new FakeElement('head', this);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  getElementById(id: string): FakeElement | null {
    return this.head.descendants().find((e) => e.id === id) ?? null;
  }
}

// ---------------------------------------------------------------------------
// Fake Draw.io graph with human annotation cards
// ---------------------------------------------------------------------------

function attrValue(initial: Record<string, string>) {
  const map: Record<string, string> = { ...initial };
  return {
    map,
    getAttribute: (k: string) => (k in map ? map[k]! : null),
    setAttribute: (k: string, v: string) => {
      map[k] = v;
    },
    removeAttribute: (k: string) => {
      delete map[k];
    },
  };
}

type FakeValue = ReturnType<typeof attrValue>;

const CARD_STYLE_WITH_USER_KEYS =
  'rounded=1;whiteSpace=wrap;html=1;fillColor=#fef3c7;strokeColor=#d97706;fontColor=#78350f;fontSize=17;opacity=80;';

function createPluginHarness(
  cards: Array<{ id: string; label: string; attrs?: Record<string, string> }>,
) {
  const doc = new FakeDocument();
  const container = new FakeElement('div', doc);
  const cells: Record<string, MxCellLike> = {
    target: { id: 'target', vertex: true, value: 'API Gateway', parent: { id: '1' } },
  };
  const modelListeners = new Set<() => void>();
  for (const card of cards) {
    const note: MxCellLike = {
      id: card.id,
      vertex: true,
      style: CARD_STYLE_WITH_USER_KEYS,
      parent: { id: 'layer-human-notes' },
      value: attrValue({
        label: card.label,
        owner: 'user',
        tags: 'human_opinion',
        qbotdraw_human: '1',
        qbotdraw_kind: 'human_annotation',
        target_id: 'target',
        ...card.attrs,
      }),
    };
    cells[card.id] = note;
    cells[`${card.id}-arrow`] = {
      id: `${card.id}-arrow`,
      edge: true,
      source: note,
      target: cells.target,
      style: 'endArrow=block;strokeColor=#d97706;jumpStyle=arc;',
      parent: { id: 'layer-human-notes' },
      value: attrValue({ qbotdraw_human: '1', tags: 'human_opinion' }),
    };
  }

  const ui: DrawioUiLike = {
    currentPage: { getId: () => 'page-1' },
    getFileData: () => createEmptyMxFileXml('Page-1', 'page-1'),
    editor: {
      graph: {
        container: container as unknown as HTMLElement,
        model: {
          cells,
          getCell: (id) => cells[id] ?? null,
          beginUpdate: vi.fn(),
          endUpdate: vi.fn(),
          setStyle: (cell, style) => {
            cell.style = style;
          },
          addListener: (_ev, fn) => {
            modelListeners.add(fn as () => void);
          },
        },
        view: {
          scale: 1,
          getState: (cell) => ({ cell, x: 10, y: 20, width: 240, height: 104 }),
        },
        getSelectionModel: () => ({ getCells: () => [], addListener: () => {} }),
        getSelectionCells: () => [],
        setSelectionCells: vi.fn(),
        startEditingAtCell: vi.fn(),
        stopEditing: vi.fn(),
        getCellStyle: () => ({}),
        getEdges: (cell) =>
          Object.values(cells).filter((c) => c.edge && (c.source === cell || c.target === cell)),
      },
    },
  };

  const parentPosts: unknown[] = [];
  const hostListeners = new Set<(ev: { data: unknown }) => void>();
  const hostWindow: DrawioHostWindowLike = {
    parent: { postMessage: (m) => parentPosts.push(m) },
    addEventListener: (_t, fn) => hostListeners.add(fn),
    removeEventListener: (_t, fn) => hostListeners.delete(fn),
  };

  const plugin = installQbotDrawPlugin(ui, { hostWindow, enableDirectWs: false });

  const overlayRoot = () => container.children.find((c) => c.className === 'qbotdraw-human-overlay-root')!;
  const footer = (id: string) =>
    overlayRoot().children.find(
      (c) => c.className === 'qbotdraw-card-footer' && c.getAttribute('data-qbotdraw-note-id') === id,
    );
  const control = (id: string, dataAttr: string) =>
    footer(id)?.children.find((c) => c.getAttribute(dataAttr) === id);
  const bubble = (id: string) =>
    overlayRoot().children.find((c) => c.getAttribute('data-qbotdraw-feedback') === id);
  const badgeText = (id: string) =>
    footer(id)
      ?.children.filter((c) => c.className.startsWith('qbotdraw-card-badge'))
      .map((c) => c.textContent)
      .join('|');
  const attr = (id: string, k: string) => (cells[id]!.value as FakeValue).getAttribute(k);

  return {
    plugin,
    cells,
    doc,
    parentPosts,
    footer,
    control,
    bubble,
    badgeText,
    attr,
    dispatch: (data: unknown) => {
      for (const fn of hostListeners) fn({ data });
    },
    fireModelChange: () => {
      for (const fn of modelListeners) fn();
    },
  };
}

describe('native plugin: human annotation card overlays', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders draft / feedback / proposed / resolved footers with the right controls and reply bubble', () => {
    const h = createPluginHarness([
      { id: 'c-draft', label: '加缓存', attrs: { human_state: 'draft' } },
      {
        id: 'c-fb',
        label: '要限流',
        attrs: { human_state: 'feedback', agent_reply: '按 IP 还是 UID？' },
      },
      {
        id: 'c-prop',
        label: '拆分服务',
        attrs: {
          human_state: 'proposed',
          agent_reply: '已画出草稿',
          reply_agent: 'Claude',
          pending_proposal: 'prop-1',
        },
      },
      {
        id: 'c-res',
        label: '加监控',
        attrs: { human_state: 'resolved', agent_reply: '已添加 Prometheus', reply_agent: 'Kimi' },
      },
    ]);

    // draft: send + delete, no bubble
    expect(h.control('c-draft', 'data-qbotdraw-send')?.textContent).toBe('✦ 发给 Agent');
    expect(h.control('c-draft', 'data-qbotdraw-delete')).toBeDefined();
    expect(h.bubble('c-draft')).toBeUndefined();

    // feedback: unchanged (send + delete + bubble)
    expect(h.control('c-fb', 'data-qbotdraw-send')).toBeDefined();
    expect(h.control('c-fb', 'data-qbotdraw-delete')).toBeDefined();
    expect(h.bubble('c-fb')?.textContent).toBe('🤖 按 IP 还是 UID？');

    // proposed: sky-blue badge, no send, delete, bubble with agent name
    expect(h.badgeText('c-prop')).toBe('📝 草稿待确认');
    expect(h.footer('c-prop')?.children.some((c) => c.className === 'qbotdraw-card-badge proposed')).toBe(true);
    expect(h.control('c-prop', 'data-qbotdraw-send')).toBeUndefined();
    expect(h.control('c-prop', 'data-qbotdraw-delete')).toBeDefined();
    expect(h.bubble('c-prop')?.textContent).toBe('🤖 Claude：已画出草稿');
    expect(h.bubble('c-prop')?.style.borderColor).toBe(HUMAN_PROPOSED_THEME.stroke);
    const css = h.doc.getElementById('qbotdraw-native-human-overlay-css')?.textContent ?? '';
    expect(css).toContain('.qbotdraw-card-badge.proposed');
    expect(css).toContain(HUMAN_PROPOSED_THEME.stroke);

    // resolved: badge + reopen + bubble
    expect(h.badgeText('c-res')).toBe('✓ 已调整');
    expect(h.control('c-res', 'data-qbotdraw-reopen')?.textContent).toBe('↺ 重新打开');
    expect(h.bubble('c-res')?.textContent).toBe('🤖 Kimi：已添加 Prometheus');

    // every control stops pointer/mouse down so it never starts a canvas gesture
    for (const [id, a] of [
      ['c-draft', 'data-qbotdraw-send'],
      ['c-prop', 'data-qbotdraw-delete'],
      ['c-res', 'data-qbotdraw-reopen'],
    ] as const) {
      const ctl = h.control(id, a)!;
      expect(ctl.dispatch('pointerdown').stopped).toBe(true);
      expect(ctl.dispatch('mousedown').stopped).toBe(true);
    }

    // reopen puts the resolved card back to draft (amber), clears the reply
    h.control('c-res', 'data-qbotdraw-reopen')!.click();
    expect(h.attr('c-res', 'human_state')).toBe('draft');
    expect(h.attr('c-res', 'agent_reply')).toBeNull();
    expect(parseStyle(h.cells['c-res']!.style).strokeColor).toBe('#d97706');
    expect(h.control('c-res', 'data-qbotdraw-send')).toBeDefined();
    expect(h.bubble('c-res')).toBeUndefined();

    h.plugin.dispose();
  });

  it('treats a sending card the plugin did not start as stale (resend + delete), and live ones as in flight until the timeout', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
    const h = createPluginHarness([
      { id: 'c-orphan', label: '刷新前发出的', attrs: { human_state: 'sending' } },
      { id: 'c-live', label: '加熔断', attrs: { human_state: 'draft' } },
    ]);

    // Plugin (re)loaded with a persisted `sending` card it never saw start → stale
    expect(h.badgeText('c-orphan')).toBe('⚠ 上次发送未完成');
    expect(h.control('c-orphan', 'data-qbotdraw-resend')?.textContent).toBe('重发');
    expect(h.control('c-orphan', 'data-qbotdraw-delete')).toBeDefined();

    // Sending from the card → live: spinner badge, no delete, no resend
    h.control('c-live', 'data-qbotdraw-send')!.click();
    expect(h.attr('c-live', 'human_state')).toBe('sending');
    expect(h.badgeText('c-live')).toBe('⏳ Agent 处理中…');
    expect(h.control('c-live', 'data-qbotdraw-delete')).toBeUndefined();
    expect(h.control('c-live', 'data-qbotdraw-resend')).toBeUndefined();
    expect(
      h.parentPosts.some(
        (m) => (m as { type?: string; noteId?: string }).type === 'qbotdraw:send_annotation_to_agent' &&
          (m as { noteId?: string }).noteId === 'c-live',
      ),
    ).toBe(true);

    // Host reports a card went `sending` (batch send) → registered as live too
    h.dispatch({ type: 'qbotdraw:update_annotation_state', noteId: 'c-orphan', state: 'sending' });
    expect(h.badgeText('c-orphan')).toBe('⏳ Agent 处理中…');

    // Crossing the timeout re-renders by itself (single timer) → both stale
    vi.advanceTimersByTime(HUMAN_SENDING_STALE_MS - 1);
    expect(h.badgeText('c-live')).toBe('⏳ Agent 处理中…');
    vi.advanceTimersByTime(1);
    expect(h.badgeText('c-live')).toBe('⚠ 上次发送未完成');
    expect(h.badgeText('c-orphan')).toBe('⚠ 上次发送未完成');
    expect(h.control('c-live', 'data-qbotdraw-delete')).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);

    // Resend restarts the clock
    h.control('c-live', 'data-qbotdraw-resend')!.click();
    expect(h.badgeText('c-live')).toBe('⏳ Agent 处理中…');
    expect(vi.getTimerCount()).toBe(1);

    // Bridge answer leaves `sending` → entry dropped; dispose clears the timer
    h.dispatch({
      type: 'qbotdraw:update_annotation_state',
      noteId: 'c-live',
      state: 'feedback',
      agentReply: '需要确认阈值',
      agentName: 'Claude',
    });
    expect(h.bubble('c-live')?.textContent).toBe('🤖 Claude：需要确认阈值');
    expect(vi.getTimerCount()).toBe(0);
    h.dispatch({ type: 'qbotdraw:update_annotation_state', noteId: 'c-live', state: 'sending' });
    expect(vi.getTimerCount()).toBe(1);
    h.plugin.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('updateAnnotationStateInModel merges theme keys, restyles connectors, and maintains reply / pending_proposal like the protocol op', () => {
    const h = createPluginHarness([
      {
        id: 'c1',
        label: '拆分',
        attrs: {
          human_state: 'proposed',
          agent_reply: '见草稿',
          reply_agent: 'Claude',
          pending_proposal: 'prop-9',
        },
      },
    ]);

    // proposed → resolved (no reply given): keeps reply, drops pending_proposal, merges style
    h.dispatch({ type: 'qbotdraw:update_annotation_state', noteId: 'c1', state: 'resolved' });
    expect(h.attr('c1', 'human_state')).toBe('resolved');
    expect(h.attr('c1', 'agent_reply')).toBe('见草稿');
    expect(h.attr('c1', 'reply_agent')).toBe('Claude');
    expect(h.attr('c1', 'pending_proposal')).toBeNull();
    const cardStyle = parseStyle(h.cells.c1!.style);
    expect(cardStyle.strokeColor).toBe('#16a34a');
    expect(cardStyle.fontSize).toBe('17'); // user key kept
    expect(cardStyle.opacity).toBe('80');
    const edgeStyle = parseStyle(h.cells['c1-arrow']!.style);
    expect(edgeStyle.strokeColor).toBe('#16a34a');
    expect(edgeStyle.jumpStyle).toBe('arc');

    // → feedback with a messy reply: normalised like the protocol
    h.dispatch({
      type: 'qbotdraw:update_annotation_state',
      noteId: 'c1',
      state: 'feedback',
      agentReply: '  需要\n  再确认  ',
    });
    expect(h.attr('c1', 'agent_reply')).toBe('需要 再确认');

    // → sending without reply clears it
    h.dispatch({ type: 'qbotdraw:update_annotation_state', noteId: 'c1', state: 'sending' });
    expect(h.attr('c1', 'agent_reply')).toBeNull();

    // Same rules as applyGraphPatchToXml for the same transition
    const xml = applyGraphPatchToXml(createEmptyMxFileXml('P', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 'seed',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'target', label: 'API' },
        { op: 'add_human_annotation', id: 'c1', targetId: 'target', text: '拆分' },
        { op: 'set_human_annotation_state', id: 'c1', state: 'proposed', agentReply: '见草稿', proposalId: 'prop-9' },
        { op: 'set_human_annotation_state', id: 'c1', state: 'resolved' },
      ],
    }).xml;
    const node = parseMxGraphXml(xml).pages[0]!.nodes.find((n) => n.id === 'c1')!;
    expect(node.metadata.agent_reply).toBe('见草稿');
    expect(node.metadata.extra?.pending_proposal).toBeUndefined();

    h.plugin.dispose();
  });

  it('editing a proposed or resolved card re-opens it as draft, editing feedback keeps feedback', () => {
    const h = createPluginHarness([
      { id: 'c-prop', label: '旧意见', attrs: { human_state: 'proposed', pending_proposal: 'p-1', agent_reply: 'x' } },
      { id: 'c-fb', label: '旧问题', attrs: { human_state: 'feedback', agent_reply: '请说明' } },
    ]);

    (h.cells['c-prop']!.value as FakeValue).setAttribute('label', '新意见');
    h.fireModelChange();
    expect(h.attr('c-prop', 'human_state')).toBe('draft');
    expect(h.attr('c-prop', 'pending_proposal')).toBeNull();
    expect(h.attr('c-prop', 'agent_reply')).toBeNull();

    (h.cells['c-fb']!.value as FakeValue).setAttribute('label', '补充：按 UID');
    h.fireModelChange();
    expect(h.attr('c-fb', 'human_state')).toBe('feedback');
    expect(h.attr('c-fb', 'agent_reply')).toBe('请说明');

    h.plugin.dispose();
  });
});

// ---------------------------------------------------------------------------
// Workbench controller: send only what is open
// ---------------------------------------------------------------------------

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
  }
}

function seedAnnotationsXml(): string {
  const patch: GraphPatch = {
    schemaVersion: '1.0',
    patchId: 'seed',
    mode: 'direct',
    ops: [
      { op: 'add_node', id: 'n-api', label: 'API Gateway' },
      { op: 'add_node', id: 'n-db', label: 'Orders DB' },
      { op: 'add_human_annotation', id: 'h-res', targetId: 'n-api', text: '已经搞定的' },
      { op: 'add_human_annotation', id: 'h-draft', targetId: 'n-api', text: '加限流' },
      { op: 'add_human_annotation', id: 'h-empty', targetId: 'n-db', text: '' },
      { op: 'add_human_annotation', id: 'h-fb', targetId: 'n-db', text: '要分库吗' },
      { op: 'add_human_annotation', id: 'h-prop', text: '拆服务' },
      { op: 'add_human_annotation', id: 'h-send', text: '处理中的' },
      { op: 'set_human_annotation_state', id: 'h-res', state: 'resolved', agentReply: '已加' },
      {
        op: 'set_human_annotation_state',
        id: 'h-fb',
        state: 'feedback',
        agentReply: '按用户还是按订单分？',
        agent: 'Claude',
      },
      { op: 'set_human_annotation_state', id: 'h-prop', state: 'proposed', agentReply: '见草稿', proposalId: 'p-1' },
      { op: 'set_human_annotation_state', id: 'h-send', state: 'sending' },
    ],
  };
  return applyGraphPatchToXml(createEmptyMxFileXml('Arch', 'page-1'), patch).xml;
}

async function connect(mockWs: MockWebSocket, wsClient: BridgeWsClient): Promise<void> {
  wsClient.connect();
  mockWs.readyState = WS_READY_STATE.OPEN;
  mockWs.onopen?.();
  mockWs.onmessage?.({
    data: JSON.stringify(
      makeRpcResult(mockWs.sent[0]!.id as number, {
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: '0.1.0',
        sessionId: 's',
        providers: [],
      }),
    ),
  });
  await Promise.resolve();
  await Promise.resolve();
}

function stateOf(controller: WorkbenchStateController, id: string) {
  return controller.getState().humanAnnotations.find((a) => a.id === id);
}

describe('WorkbenchStateController.sendOpenHumanAnnotationsToAgent', () => {
  let mockWs: MockWebSocket;
  let wsClient: BridgeWsClient;
  beforeEach(() => {
    mockWs = new MockWebSocket();
    wsClient = new BridgeWsClient({
      url: 'ws://127.0.0.1:17734/ws',
      clientId: 'test-human',
      frontendMode: 'embed-workbench',
      autoReconnect: false,
      createWebSocket: () => mockWs,
    });
  });

  it('sends only open non-empty cards in one turn with annotationIds and marks them sending', async () => {
    const loaded: string[] = [];
    const pluginMsgs: Array<{ noteId: string; state: string }> = [];
    const controller = new WorkbenchStateController({
      initialXml: seedAnnotationsXml(),
      wsClient,
      canvasBridge: {
        loadXml: (xml) => loaded.push(xml),
        updateAnnotationState: (p) => pluginMsgs.push(p),
      },
    });
    controller.setNativePluginActive(true);
    await connect(mockWs, wsClient);

    const pending = controller.sendOpenHumanAnnotationsToAgent();
    await Promise.resolve();
    const req = mockWs.sent.find((m) => m.method === RPC_METHODS.CHAT_SEND)!;
    const params = req.params as {
      prompt: string;
      annotationIds: string[];
      annotationId?: string;
      xml: string;
      selectedIds: string[];
    };
    expect(params.annotationIds).toEqual(['h-draft', 'h-fb']);
    expect(params.annotationId).toBeUndefined();
    expect(params.prompt).toContain('[h-draft] → 指向节点 [n-api]「API Gateway」: "加限流"');
    expect(params.prompt).toContain('[h-fb] → 指向节点 [n-db]「Orders DB」: "要分库吗"');
    expect(params.prompt).toContain('按用户还是按订单分？');
    expect(params.prompt).not.toContain('h-res');
    expect(params.prompt).not.toContain('h-prop');
    expect(params.prompt).not.toContain('h-empty');
    expect(params.selectedIds).toEqual(expect.arrayContaining(['h-draft', 'h-fb', 'n-api', 'n-db']));

    // Marked sending locally, in the XML sent to the Bridge, on the canvas, and in the plugin
    expect(stateOf(controller, 'h-draft')?.humanState).toBe('sending');
    expect(stateOf(controller, 'h-fb')?.humanState).toBe('sending');
    expect(stateOf(controller, 'h-res')?.humanState).toBe('resolved');
    const sentNodes = parseMxGraphXml(params.xml).pages[0]!.nodes;
    expect(sentNodes.find((n) => n.id === 'h-fb')?.metadata.human_state).toBe('sending');
    expect(loaded.at(-1)).toContain('human_state="sending"');
    expect(pluginMsgs).toEqual([
      { noteId: 'h-draft', state: 'sending' },
      { noteId: 'h-fb', state: 'sending' },
    ]);
    expect(
      mockWs.sent.some(
        (m) => m.method === RPC_METHODS.CANVAS_SYNC && String((m.params as { xml: string }).xml).includes('human_state="sending"'),
      ),
    ).toBe(true);

    mockWs.onmessage?.({ data: JSON.stringify(makeRpcResult(req.id as number, { ok: true })) });
    expect(typeof (await pending)).toBe('string');
    controller.destroy();
  });

  it('returns null with a notice when nothing is open', async () => {
    const xml = applyGraphPatchToXml(createEmptyMxFileXml('Arch', 'page-1'), {
      schemaVersion: '1.0',
      patchId: 's',
      mode: 'direct',
      ops: [
        { op: 'add_human_annotation', id: 'h-res', text: '完成' },
        { op: 'add_human_annotation', id: 'h-empty', text: '' },
        { op: 'set_human_annotation_state', id: 'h-res', state: 'resolved' },
      ],
    }).xml;
    const controller = new WorkbenchStateController({ initialXml: xml, wsClient, canvasBridge: { loadXml: vi.fn() } });
    await connect(mockWs, wsClient);
    expect(await controller.sendOpenHumanAnnotationsToAgent()).toBeNull();
    expect(controller.getState().bannerNotice).toContain('没有待处理');
    expect(mockWs.sent.some((m) => m.method === RPC_METHODS.CHAT_SEND)).toBe(false);
    controller.destroy();
  });

  it('restores the previous states (and replies) when the socket is down', async () => {
    const pluginMsgs: Array<{ noteId: string; state: string; agentReply?: string }> = [];
    const controller = new WorkbenchStateController({
      initialXml: seedAnnotationsXml(),
      wsClient: null,
      canvasBridge: { loadXml: vi.fn(), updateAnnotationState: (p) => pluginMsgs.push(p) },
    });
    controller.setNativePluginActive(true);

    const requestId = await controller.sendOpenHumanAnnotationsToAgent();
    expect(typeof requestId).toBe('string');
    expect(stateOf(controller, 'h-draft')?.humanState).toBe('draft');
    expect(stateOf(controller, 'h-fb')?.humanState).toBe('feedback');
    expect(stateOf(controller, 'h-fb')?.agentReply).toBe('按用户还是按订单分？');
    expect(stateOf(controller, 'h-fb')?.replyAgent).toBe('Claude');
    expect(controller.getState().chatMessages.some((m) => m.role === 'error')).toBe(true);
    expect(pluginMsgs.slice(-2)).toEqual([
      { noteId: 'h-draft', state: 'draft' },
      { noteId: 'h-fb', state: 'feedback', agentReply: '按用户还是按订单分？', agentName: 'Claude' },
    ]);
    controller.destroy();
  });

  it('single-card send threads the previous agent reply even after the plugin XML cleared it', async () => {
    const controller = new WorkbenchStateController({
      initialXml: seedAnnotationsXml(),
      wsClient,
      canvasBridge: { loadXml: vi.fn() },
    });
    await connect(mockWs, wsClient);
    // What the plugin posts: the card already `sending`, reply cleared
    const pluginXml = applyGraphPatchToXml(controller.getState().xml, {
      schemaVersion: '1.0',
      patchId: 'p',
      mode: 'direct',
      ops: [{ op: 'set_human_annotation_state', id: 'h-fb', state: 'sending' }],
    }).xml;
    const pending = controller.sendHumanAnnotationToAgent({
      noteId: 'h-fb',
      targetId: 'n-db',
      text: '按用户分',
      xml: pluginXml,
    });
    await Promise.resolve();
    const req = mockWs.sent.filter((m) => m.method === RPC_METHODS.CHAT_SEND).pop()!;
    const params = req.params as { prompt: string; annotationId: string };
    expect(params.annotationId).toBe('h-fb');
    expect(params.prompt).toContain('按用户分');
    expect(params.prompt).toContain('按用户还是按订单分？');
    mockWs.onmessage?.({ data: JSON.stringify(makeRpcResult(req.id as number, { ok: true })) });
    await pending;
    expect(stateOf(controller, 'h-fb')?.humanState).toBe('sending');
    controller.destroy();
  });
});

// ---------------------------------------------------------------------------
// listHumanAnnotations parity + sidebar view
// ---------------------------------------------------------------------------

/** The pre-refactor implementation, kept here as the parity oracle. */
function legacyListHumanAnnotations(xml: string) {
  const snapshot = parseMxGraphXml(xml);
  const page = getActivePage(snapshot)!;
  const nodeById = new Map(page.nodes.map((n) => [n.id, n]));
  return page.nodes
    .filter((n) => n.isHumanAnnotation)
    .map((n) => {
      const normalized = n.label
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:div|p|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/ /g, ' ');
      const allLines = normalized
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter((line) => line.length > 0)
        .join(' ');
      const text = allLines.replace(/^💬\s*(?:\[用户意见\])?\s*/i, '').trim() || allLines || '双击输入意见…';
      const targetId = n.metadata.target_id;
      const targetNode = targetId ? nodeById.get(targetId) : undefined;
      const targetLabel = targetNode
        ? stripHtmlForDisplay(targetNode.label || targetNode.id, 28) || targetNode.id
        : targetId;
      return {
        id: n.id,
        text,
        rawLabel: n.label,
        ...(targetId ? { targetId } : {}),
        ...(targetLabel ? { targetLabel } : {}),
        tag: n.metadata.tags?.[0] ?? 'human_opinion',
        author: n.metadata.owner ?? 'user',
        humanState: n.metadata.human_state ?? 'draft',
        ...(n.metadata.agent_reply ? { agentReply: n.metadata.agent_reply } : {}),
      };
    });
}

describe('listHumanAnnotations & Human Tools list view', () => {
  it('keeps parity with the previous output for the fields that existed', () => {
    const xml = seedAnnotationsXml().replace('加限流', '💬 [用户意见] 加&lt;br&gt;限流&amp;nbsp;');
    const current = listHumanAnnotations(parseMxGraphXml(xml));
    const legacy = legacyListHumanAnnotations(xml);
    expect(current.map(({ isEmpty: _e, replyAgent: _r, pendingProposalId: _p, ...rest }) => rest)).toEqual(legacy);
    expect(current.find((a) => a.id === 'h-empty')).toMatchObject({ isEmpty: true, text: '双击输入意见…' });
    expect(current.find((a) => a.id === 'h-prop')).toMatchObject({ pendingProposalId: 'p-1', humanState: 'proposed' });
    expect(current.find((a) => a.id === 'h-fb')?.replyAgent).toBe('Claude');
  });

  it('sorts open cards first, counts open non-empty cards, badges proposed, and shows the agent reply', () => {
    const items = listHumanAnnotations(parseMxGraphXml(seedAnnotationsXml()));
    expect(sortHumanAnnotationsOpenFirst(items).map((a) => a.id)).toEqual([
      'h-draft',
      'h-empty',
      'h-fb',
      'h-res',
      'h-prop',
      'h-send',
    ]);
    expect(countOpenHumanAnnotations(items)).toBe(2);

    const view = buildHumanAnnotationPanelView(items);
    expect(view).toMatchObject({
      total: 6,
      open: 2,
      countText: '2',
      sendLabel: '发给 Agent 处理 2 条未处理标注',
      sendDisabled: false,
    });
    expect(view.countTitle).toContain('共 6 条');
    expect(view.rowsHtml).toContain('· 📝 草稿待确认');
    expect(view.rowsHtml).toContain('🤖 Claude：按用户还是按订单分？');
    expect(view.rowsHtml).toContain('🤖 见草稿');
    expect(view.rowsHtml).toContain('🤖 已加');
    expect(view.rowsHtml.indexOf('data-locate-human="h-draft"')).toBeLessThan(
      view.rowsHtml.indexOf('data-locate-human="h-res"'),
    );

    const closedOnly: HumanAnnotationSummary[] = items.filter((a) => a.humanState === 'resolved');
    expect(buildHumanAnnotationPanelView(closedOnly)).toMatchObject({ open: 0, sendDisabled: true });
  });
});
