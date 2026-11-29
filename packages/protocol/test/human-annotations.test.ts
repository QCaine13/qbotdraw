import { describe, expect, it } from 'vitest';
import {
  applyGraphPatch,
  buildHumanAnnotationStyle,
  buildHumanConnectorStyle,
  CanvasSnapshot,
  cleanHumanAnnotationLabel,
  createEmptyMxFileXml,
  extractSelectionContext,
  formatHumanOpinionLines,
  formatSnapshotForLlm,
  GraphPatch,
  GraphPatchSchema,
  HUMAN_ANNOTATION_OPEN_STATES,
  HUMAN_ANNOTATION_PLACEHOLDER,
  HUMAN_ANNOTATION_REPLY_MAX_CHARS,
  HUMAN_PROPOSED_THEME,
  HUMAN_RESOLVED_THEME,
  HUMAN_ANNOTATION_THEME,
  HumanAnnotationStateSchema,
  listHumanAnnotationInfos,
  parseMxGraphXml,
  parseStyle,
  serializeCanvasSnapshot,
} from '../src/index.js';

type Ops = GraphPatch['ops'];
let patchSeq = 0;

function apply(xml: string, ops: Ops, extra: Partial<GraphPatch> = {}) {
  patchSeq += 1;
  return applyGraphPatch(xml, {
    schemaVersion: '1.0',
    patchId: `p-${patchSeq}`,
    mode: 'direct',
    ...extra,
    ops,
  });
}

/** Base canvas: two confirmed services and one human card pointing at n-gw. */
function seed(): string {
  const base = apply(createEmptyMxFileXml('Arch'), [
    { op: 'add_node', id: 'n-gw', label: 'IM Gateway', kind: 'service' },
    { op: 'add_node', id: 'n-db', label: 'DB', kind: 'database' },
  ]);
  return apply(base.xml, [
    { op: 'add_human_annotation', id: 'h1', targetId: 'n-gw', text: '这里需要加连接限流' },
  ]).xml;
}

function node(snapshot: CanvasSnapshot, id: string) {
  const page = snapshot.pages.find((p) => p.id === snapshot.activePageId) ?? snapshot.pages[0]!;
  return page.nodes.find((n) => n.id === id);
}

function connectorsOf(snapshot: CanvasSnapshot, id: string) {
  return snapshot.pages[0]!.edges.filter((e) => e.isHumanConnector && e.source === id);
}

function themeKeys(style: string | undefined) {
  const p = parseStyle(style);
  return { fill: p.fillColor, stroke: p.strokeColor, font: p.fontColor };
}

describe('human annotation state: proposed', () => {
  it('is a valid state that round-trips through parse/serialize', () => {
    expect(HumanAnnotationStateSchema.options).toContain('proposed');
    const xml = apply(seed(), [
      { op: 'set_human_annotation_state', id: 'h1', state: 'proposed', proposalId: 'prop-x', agent: 'claude' },
    ]).xml;
    const snap = parseMxGraphXml(xml);
    expect(node(snap, 'h1')!.metadata.human_state).toBe('proposed');
    expect(node(snap, 'h1')!.metadata.extra).toMatchObject({
      pending_proposal: 'prop-x',
      reply_agent: 'claude',
    });
    const again = parseMxGraphXml(serializeCanvasSnapshot(snap));
    const n = node(again, 'h1')!;
    expect(n.metadata.human_state).toBe('proposed');
    expect(n.metadata.extra?.pending_proposal).toBe('prop-x');
    expect(n.metadata.extra?.reply_agent).toBe('claude');
  });

  it('uses a theme distinct from draft/feedback and resolved', () => {
    const proposed = themeKeys(buildHumanAnnotationStyle('proposed'));
    expect(proposed.fill).toBe(HUMAN_PROPOSED_THEME.fill);
    expect(proposed.stroke).toBe(HUMAN_PROPOSED_THEME.stroke);
    expect(HUMAN_PROPOSED_THEME.stroke).not.toBe(HUMAN_ANNOTATION_THEME.stroke);
    expect(HUMAN_PROPOSED_THEME.stroke).not.toBe(HUMAN_RESOLVED_THEME.stroke);
    expect(parseStyle(buildHumanConnectorStyle('proposed')).strokeColor).toBe(
      HUMAN_PROPOSED_THEME.stroke,
    );
  });
});

describe('set_human_annotation_state', () => {
  const expectedTheme = {
    draft: HUMAN_ANNOTATION_THEME,
    sending: HUMAN_ANNOTATION_THEME,
    feedback: HUMAN_ANNOTATION_THEME,
    proposed: HUMAN_PROPOSED_THEME,
    resolved: HUMAN_RESOLVED_THEME,
  } as const;

  for (const state of HumanAnnotationStateSchema.options) {
    it(`sets state "${state}" with card + connector theme`, () => {
      const res = apply(seed(), [
        {
          op: 'set_human_annotation_state',
          id: 'h1',
          state,
          agentReply: 'ok',
          ...(state === 'proposed' ? { proposalId: 'prop-1' } : {}),
        },
      ]);
      expect(res.appliedOps).toBe(1);
      expect(res.warnings).toEqual([]);
      const card = node(res.snapshot, 'h1')!;
      expect(card.metadata.human_state).toBe(state);
      expect(themeKeys(card.style)).toEqual({
        fill: expectedTheme[state].fill,
        stroke: expectedTheme[state].stroke,
        font: expectedTheme[state].font,
      });
      const conns = connectorsOf(res.snapshot, 'h1');
      expect(conns).toHaveLength(1);
      expect(parseStyle(conns[0]!.style).strokeColor).toBe(expectedTheme[state].stroke);
      expect(card.metadata.agent_reply).toBe('ok');
      if (state === 'proposed') {
        expect(card.metadata.extra?.pending_proposal).toBe('prop-1');
      } else {
        expect(card.metadata.extra?.pending_proposal).toBeUndefined();
      }
    });
  }

  it('collapses whitespace and caps the reply', () => {
    const long = `  first\n\n  line   ${'x'.repeat(400)}  `;
    const res = apply(seed(), [
      { op: 'set_human_annotation_state', id: 'h1', state: 'feedback', agentReply: long },
    ]);
    const reply = node(res.snapshot, 'h1')!.metadata.agent_reply!;
    expect(reply.length).toBe(HUMAN_ANNOTATION_REPLY_MAX_CHARS);
    expect(reply.startsWith('first line xxx')).toBe(true);
    expect(reply.endsWith('…')).toBe(true);

    const short = apply(seed(), [
      { op: 'set_human_annotation_state', id: 'h1', state: 'resolved', agentReply: ' a \n b ' },
    ]);
    expect(node(short.snapshot, 'h1')!.metadata.agent_reply).toBe('a b');
  });

  it('clears a stale reply on draft/sending, keeps it otherwise', () => {
    const answered = apply(seed(), [
      { op: 'set_human_annotation_state', id: 'h1', state: 'feedback', agentReply: 'need more info' },
    ]).xml;
    const kept = apply(answered, [{ op: 'set_human_annotation_state', id: 'h1', state: 'resolved' }]);
    expect(node(kept.snapshot, 'h1')!.metadata.agent_reply).toBe('need more info');
    for (const state of ['draft', 'sending'] as const) {
      const cleared = apply(answered, [{ op: 'set_human_annotation_state', id: 'h1', state }]);
      expect(node(cleared.snapshot, 'h1')!.metadata.agent_reply).toBeUndefined();
    }
  });

  it('stores reply_agent and drops pending_proposal when leaving proposed', () => {
    const proposed = apply(seed(), [
      { op: 'set_human_annotation_state', id: 'h1', state: 'proposed', proposalId: 'prop-1', agent: 'claude' },
    ]).xml;
    const resolved = apply(proposed, [{ op: 'set_human_annotation_state', id: 'h1', state: 'resolved' }]);
    const extra = node(resolved.snapshot, 'h1')!.metadata.extra ?? {};
    expect(extra.reply_agent).toBe('claude');
    expect(extra.pending_proposal).toBeUndefined();
  });

  it('warns when proposed has no proposal id to track', () => {
    const res = apply(seed(), [{ op: 'set_human_annotation_state', id: 'h1', state: 'proposed' }]);
    expect(res.appliedOps).toBe(1);
    expect(node(res.snapshot, 'h1')!.metadata.human_state).toBe('proposed');
    expect(res.warnings.join('\n')).toMatch(/cannot be auto-resolved/);
  });

  it('preserves user geometry and unrelated user style keys', () => {
    const moved = apply(seed(), [
      { op: 'update_node', id: 'h1', position: { x: 777, y: 333 }, size: { width: 300, height: 150 } },
      { op: 'update_node', id: 'h1', stylePatch: { fontSize: '18', fillColor: '#ffffff' } },
    ]).xml;
    const res = apply(moved, [{ op: 'set_human_annotation_state', id: 'h1', state: 'resolved' }]);
    const card = node(res.snapshot, 'h1')!;
    expect(card.geometry).toEqual({ x: 777, y: 333, width: 300, height: 150 });
    const style = parseStyle(card.style);
    expect(style.fontSize).toBe('18');
    expect(style.fillColor).toBe(HUMAN_RESOLVED_THEME.fill);
    expect(card.label).toBe('这里需要加连接限流');
    expect(card.metadata.target_id).toBe('n-gw');
  });

  it('warns without applying when the card is missing, on another page, or not a human annotation', () => {
    const missing = apply(seed(), [{ op: 'set_human_annotation_state', id: 'nope', state: 'resolved' }]);
    expect(missing.appliedOps).toBe(0);
    expect(missing.warnings[0]).toMatch(/annotation "nope" not found on page/);

    const notHuman = apply(seed(), [{ op: 'set_human_annotation_state', id: 'n-gw', state: 'resolved' }]);
    expect(notHuman.appliedOps).toBe(0);
    expect(notHuman.warnings[0]).toMatch(/"n-gw" is not a human annotation/);
    expect(node(notHuman.snapshot, 'n-gw')!.metadata.human_state).toBeUndefined();

    const twoPages = apply(seed(), [{ op: 'add_page', id: 'page-b', name: 'Second' }]).xml;
    const onB = apply(twoPages, [
      { op: 'add_node', id: 'b-node', label: 'B', pageId: 'page-b' },
      { op: 'add_human_annotation', id: 'h-b', targetId: 'b-node', text: 'on B', pageId: 'page-b' },
    ]).xml;
    const firstPageId = parseMxGraphXml(onB).pages[0]!.id;
    const wrongPage = apply(onB, [
      { op: 'set_human_annotation_state', id: 'h-b', state: 'resolved', pageId: firstPageId },
    ]);
    expect(wrongPage.appliedOps).toBe(0);
    expect(wrongPage.warnings[0]).toMatch(/not found on page/);
    expect(wrongPage.warnings[0]).toMatch(/page "page-b"/);
  });

  it('is exposed in the GraphPatch schema', () => {
    const parsed = GraphPatchSchema.parse({
      patchId: 'x',
      ops: [{ op: 'set_human_annotation_state', id: 'h1', state: 'proposed', proposalId: 'p' }],
    });
    expect(parsed.ops[0]!.op).toBe('set_human_annotation_state');
    expect(() =>
      GraphPatchSchema.parse({
        patchId: 'x',
        ops: [{ op: 'set_human_annotation_state', id: 'h1', state: 'done' }],
      }),
    ).toThrow();
  });
});

describe('accept/reject drive proposed cards', () => {
  /** Seed + a 2-node draft proposal `prop-1`, card h1 proposed on it, card h2 proposed on another id. */
  function withProposal(): string {
    const withH2 = apply(seed(), [
      { op: 'add_human_annotation', id: 'h2', targetId: 'n-db', text: '另一个意见' },
    ]).xml;
    const drafted = applyGraphPatch(withH2, {
      schemaVersion: '1.0',
      patchId: 'prop-1',
      mode: 'draft',
      ops: [
        { op: 'add_node', id: 'd-limit', label: 'Rate Limiter', kind: 'service' },
        { op: 'add_node', id: 'd-cache', label: 'Cache', kind: 'service' },
      ],
    }).xml;
    return apply(drafted, [
      { op: 'set_human_annotation_state', id: 'h1', state: 'proposed', proposalId: 'prop-1', agentReply: '已提交限流草稿' },
      { op: 'set_human_annotation_state', id: 'h2', state: 'proposed', proposalId: 'prop-other' },
    ]).xml;
  }

  it('accept resolves the card and drops pending_proposal', () => {
    const res = apply(withProposal(), [{ op: 'accept_proposal', proposalId: 'prop-1' }]);
    const card = node(res.snapshot, 'h1')!;
    expect(card.metadata.human_state).toBe('resolved');
    expect(card.metadata.agent_reply).toBe('已提交限流草稿');
    expect(card.metadata.extra?.pending_proposal).toBeUndefined();
    expect(parseStyle(card.style).fillColor).toBe(HUMAN_RESOLVED_THEME.fill);
    expect(parseStyle(connectorsOf(res.snapshot, 'h1')[0]!.style).strokeColor).toBe(
      HUMAN_RESOLVED_THEME.stroke,
    );
    const other = node(res.snapshot, 'h2')!;
    expect(other.metadata.human_state).toBe('proposed');
    expect(other.metadata.extra?.pending_proposal).toBe('prop-other');
  });

  it('partial accept leaves the card proposed until the last draft is handled', () => {
    const partial = apply(withProposal(), [{ op: 'accept_proposal', ids: ['d-limit'] }]);
    expect(node(partial.snapshot, 'h1')!.metadata.human_state).toBe('proposed');
    expect(node(partial.snapshot, 'h1')!.metadata.extra?.pending_proposal).toBe('prop-1');
    const rest = apply(partial.xml, [{ op: 'accept_proposal', ids: ['d-cache'] }]);
    expect(node(rest.snapshot, 'h1')!.metadata.human_state).toBe('resolved');
  });

  it('reject reopens the card as feedback with the suffix appended once', () => {
    const res = apply(withProposal(), [{ op: 'reject_proposal', proposalId: 'prop-1' }]);
    const card = node(res.snapshot, 'h1')!;
    expect(card.metadata.human_state).toBe('feedback');
    expect(card.metadata.agent_reply).toBe('已提交限流草稿 （草稿已被驳回）');
    expect(card.metadata.extra?.pending_proposal).toBeUndefined();
    expect(parseStyle(card.style).fillColor).toBe(HUMAN_ANNOTATION_THEME.fill);
    expect(node(res.snapshot, 'h2')!.metadata.human_state).toBe('proposed');

    // A second proposal for the same card that is also rejected does not repeat the suffix.
    const redrafted = applyGraphPatch(res.xml, {
      schemaVersion: '1.0',
      patchId: 'prop-2',
      mode: 'draft',
      ops: [
        { op: 'add_node', id: 'd-two', label: 'Try 2' },
        { op: 'set_human_annotation_state', id: 'h1', state: 'proposed', proposalId: 'prop-2' },
      ],
    }).xml;
    const again = apply(redrafted, [{ op: 'reject_proposal', proposalId: 'prop-2' }]);
    expect(node(again.snapshot, 'h1')!.metadata.agent_reply).toBe('已提交限流草稿 （草稿已被驳回）');
  });

  it('keeps the reply within the cap when appending the suffix', () => {
    const xml = apply(withProposal(), [
      { op: 'set_human_annotation_state', id: 'h1', state: 'proposed', agentReply: 'y'.repeat(500) },
    ]).xml;
    const res = apply(xml, [{ op: 'reject_proposal', proposalId: 'prop-1' }]);
    const reply = node(res.snapshot, 'h1')!.metadata.agent_reply!;
    expect(reply.length).toBeLessThanOrEqual(HUMAN_ANNOTATION_REPLY_MAX_CHARS);
    expect(reply.endsWith('（草稿已被驳回）')).toBe(true);
  });

  it('never removes human cards on reject_proposal', () => {
    const all = apply(withProposal(), [{ op: 'reject_proposal' }]);
    expect(node(all.snapshot, 'h1')).toBeDefined();
    expect(node(all.snapshot, 'h2')).toBeDefined();
    expect(connectorsOf(all.snapshot, 'h1')).toHaveLength(1);
    expect(all.deletedIds.sort()).toEqual(['d-cache', 'd-limit']);

    const byId = apply(withProposal(), [{ op: 'reject_proposal', ids: ['h1'] }]);
    expect(byId.appliedOps).toBe(0);
    expect(byId.warnings.join('\n')).toMatch(/"h1" is not a draft proposal/);
    expect(node(byId.snapshot, 'h1')!.metadata.human_state).toBe('proposed');
  });
});

describe('human annotation listing and LLM markdown', () => {
  function mixed(): CanvasSnapshot {
    const xml = apply(seed(), [
      { op: 'add_human_annotation', id: 'h-done', targetId: 'n-db', text: '已处理的意见' },
      { op: 'add_human_annotation', id: 'h-empty', text: '' },
      { op: 'add_human_annotation', id: 'h-fb', text: '还有问题' },
    ]).xml;
    return apply(xml, [
      { op: 'set_human_annotation_state', id: 'h1', state: 'resolved', agentReply: '已添加限流', agent: 'claude' },
      { op: 'set_human_annotation_state', id: 'h-fb', state: 'feedback', agentReply: '请说明 "哪个" 模块' },
    ]).snapshot;
  }

  it('treats the placeholder as empty', () => {
    expect(cleanHumanAnnotationLabel(HUMAN_ANNOTATION_PLACEHOLDER)).toBe('');
    expect(cleanHumanAnnotationLabel(`💬 ${HUMAN_ANNOTATION_PLACEHOLDER}`)).toBe('');
    expect(HUMAN_ANNOTATION_OPEN_STATES).toEqual(['draft', 'feedback']);
  });

  it('lists infos with state, reply and filters', () => {
    const snap = mixed();
    const infos = listHumanAnnotationInfos(snap);
    expect(infos.map((i) => i.id)).toEqual(['h1', 'h-done', 'h-fb']);
    const h1 = infos.find((i) => i.id === 'h1')!;
    expect(h1).toMatchObject({
      state: 'resolved',
      text: '这里需要加连接限流',
      isEmpty: false,
      targetId: 'n-gw',
      targetLabel: 'IM Gateway',
      agentReply: '已添加限流',
      replyAgent: 'claude',
      owner: 'user',
      tags: ['human_opinion'],
    });
    expect(infos.find((i) => i.id === 'h-done')!.state).toBe('draft');

    const withEmpty = listHumanAnnotationInfos(snap, { includeEmpty: true });
    expect(withEmpty.find((i) => i.id === 'h-empty')).toMatchObject({ isEmpty: true, text: '' });

    const open = listHumanAnnotationInfos(snap, { states: HUMAN_ANNOTATION_OPEN_STATES });
    expect(open.map((i) => i.id)).toEqual(['h-done', 'h-fb']);
    expect(listHumanAnnotationInfos(snap, { states: ['resolved'] }).map((i) => i.id)).toEqual(['h1']);
    expect(listHumanAnnotationInfos(snap, { pageId: 'missing' })).toEqual([]);
  });

  it('prints state, reply, counts, open-first ordering and empty cards', () => {
    const md = formatSnapshotForLlm(mixed());
    expect(md).toContain('### Human Opinions / User Annotations (4 total, 3 open)');
    expect(md).toContain('Only state=draft and state=feedback items are waiting for an agent');
    expect(md).not.toContain(HUMAN_ANNOTATION_PLACEHOLDER);
    const lines = md.split('\n').filter((l) => l.includes('HUMAN_OPINION, state='));
    expect(lines).toHaveLength(4);
    const order = lines.map((l) => /^- \[([^\]]+)\]/.exec(l)![1]);
    expect(order.indexOf('h1')).toBe(3); // the only resolved item comes last
    const h1Line = lines.find((l) => l.startsWith('- [h1]'))!;
    expect(h1Line).toBe(
      '- [h1] (points to [n-gw] "IM Gateway") "这里需要加连接限流" {HUMAN_OPINION, state=resolved, owner=user, tags=[human_opinion], reply_agent=claude, agent_reply="已添加限流"}',
    );
    expect(lines.find((l) => l.startsWith('- [h-empty]'))).toContain('"(empty)" {HUMAN_OPINION, state=draft');
    expect(lines.find((l) => l.startsWith('- [h-fb]'))).toContain(`agent_reply="请说明 '哪个' 模块"`);

    expect(formatHumanOpinionLines(mixed())).toEqual(lines);
  });

  it('selection summary uses the same section format', () => {
    const ctx = extractSelectionContext(mixed(), ['n-gw']);
    expect(ctx.summary).toContain('#### Human Opinions on Selected Nodes (1 total, 0 open)');
    expect(ctx.summary).toContain('state=resolved');
  });
});
