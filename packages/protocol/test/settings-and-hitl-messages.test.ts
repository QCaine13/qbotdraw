import { describe, expect, it } from 'vitest';
import {
  ChatSendParamsSchema,
  DEFAULT_QBOTDRAW_SETTINGS,
  DiagramTemplateSchema,
  EmbedPluginMessageSchema,
  findUnknownGraphPatchKeys,
  GraphPatchSchema,
  QBOTDRAW_MCP_TOOLS,
  QbotdrawSettingsSchema,
  RPC_METHODS,
  SettingsUpdatedEventSchema,
} from '../src/index.js';

describe('QbotdrawSettingsSchema', () => {
  it('provides validated built-in prompts and rubrics with stable, distinct IDs', () => {
    expect(QbotdrawSettingsSchema.parse({})).toEqual(DEFAULT_QBOTDRAW_SETTINGS);
    expect(QbotdrawSettingsSchema.parse(DEFAULT_QBOTDRAW_SETTINGS)).toEqual(DEFAULT_QBOTDRAW_SETTINGS);
    expect(DEFAULT_QBOTDRAW_SETTINGS).toMatchObject({
      diagramTheme: 'product-flow',
      defaultEdgeKind: 'sync_call',
      systemPromptAppendix: '',
      customNodePresets: [],
      customEdgePresets: [],
      inspectorCustomFields: [],
      customLibraries: [],
    });
    const { promptPresets, reviewRubrics } = DEFAULT_QBOTDRAW_SETTINGS;
    expect(promptPresets.map(({ label }) => label)).toEqual([
      '人机审批流设计', '补全安全护栏', '拆解人工介入点', '异常处理升级路径',
    ]);
    expect(reviewRubrics.map(({ name }) => name)).toEqual([
      '人机边界与兜底', '性能与高可用', '安全与合规',
    ]);
    expect(new Set([...promptPresets, ...reviewRubrics].map(({ id }) => id)).size).toBe(7);
    for (const preset of promptPresets) {
      expect(ChatSendParamsSchema.shape.mode.parse(preset.mode)).toBe(preset.mode);
    }
  });

  it('retains custom settings and respects explicitly cleared collections', () => {
    const custom = {
      diagramTheme: 'high-contrast',
      systemPromptAppendix: 'Use the on-call rotation for escalations.',
      customNodePresets: [{
        kind: 'risk-reviewer', label: 'Risk reviewer', category: 'Approvals',
        fillColor: '#ffffff', strokeColor: '#111111', fontColor: '#222222',
        shape: 'rhombus', width: 160, height: 100,
        defaultActorRole: 'human', defaultHitlPolicy: 'approve_required',
      }],
      customEdgePresets: [{
        edgeKind: 'needs-review', label: 'Needs review', strokeColor: '#111111',
        dashed: true, strokeWidth: 2, endArrow: 'open',
      }],
      promptPresets: [],
      reviewRubrics: [],
      inspectorCustomFields: [{ key: 'region', label: 'Region', placeholder: 'Choose', options: ['UK', 'US'] }],
      customLibraries: [{ id: 'internal', name: 'Internal', urlOrPath: '/drawio/library.xml', enabled: false }],
      defaultEdgeKind: 'needs-review',
    };
    expect(QbotdrawSettingsSchema.parse(custom)).toEqual(custom);
    expect(SettingsUpdatedEventSchema.parse({ settings: custom })).toEqual({ settings: custom });
    expect(RPC_METHODS.SETTINGS_UPDATED).toBe('settings.updated');
    expect(SettingsUpdatedEventSchema.safeParse({}).success).toBe(false);
  });

  it.each([
    { diagramTheme: 'unknown' },
    { defaultEdgeKind: '' },
    { customNodePresets: [{ kind: 'empty', width: -20 }] },
    { customEdgePresets: [{ edgeKind: 'custom', label: 'Custom', strokeColor: 'red', dashed: true, strokeWidth: 0, endArrow: 'open' }] },
    { promptPresets: [{ id: 'p', label: 'Prompt', prompt: 'Review the diagram', mode: 'invalid' }] },
    { reviewRubrics: [{ id: 'r', name: 'Rubric', prompt: '' }] },
    { inspectorCustomFields: [{ key: 'region', label: 'Region', options: [42] }] },
    { customLibraries: [{ id: 'internal', name: 'Internal', urlOrPath: '/library.xml', enabled: 'yes' }] },
  ])('rejects invalid settings %j', (input) => {
    expect(QbotdrawSettingsSchema.safeParse(input).success).toBe(false);
    expect(SettingsUpdatedEventSchema.safeParse({ settings: input }).success).toBe(false);
  });

  it('validates templates with at least one GraphPatch op', () => {
    const template = {
      id: 'approval', name: 'Approval flow', category: 'HITL', description: 'Review a request.',
      builtIn: true, themeId: 'blueprint',
      ops: [{ op: 'add_node', label: 'Reviewer', kind: 'human_actor', metadata: { actor_role: 'human' } }],
    };
    expect(DiagramTemplateSchema.parse(template)).toEqual(template);
    expect(DiagramTemplateSchema.safeParse({ ...template, ops: [] }).success).toBe(false);
    expect(DiagramTemplateSchema.safeParse({ ...template, ops: [{ op: 'add_edge' }] }).success).toBe(false);
  });
});

describe('HITL patch and embed contracts', () => {
  it('accepts theme, metadata and connector fields through runtime patch validation', () => {
    const patch = {
      schemaVersion: '1.0', patchId: 'hitl', mode: 'draft', themeId: 'blueprint',
      ops: [
        { op: 'add_node', label: 'Reviewer', metadata: { actor_role: 'human', hitl_policy: 'confirm' } },
        { op: 'update_edge', id: 'e', edgeKind: 'human_command', waypoints: [{ x: 0, y: 1 }] },
      ],
    };
    expect(findUnknownGraphPatchKeys(patch)).toEqual([]);
    expect(GraphPatchSchema.parse(patch)).toEqual(patch);
    expect(GraphPatchSchema.safeParse({ ...patch, themeId: 'unsupported' }).success).toBe(false);
    expect(GraphPatchSchema.safeParse({ ...patch, ops: [{ op: 'add_node', label: 'Reviewer', metadata: { actor_role: 'robot' } }] }).success).toBe(false);
    expect(GraphPatchSchema.safeParse({ ...patch, ops: [{ op: 'update_edge', id: 'e', waypoints: [{ x: 0 }] }] }).success).toBe(false);
  });

  it('documents all HITL node and connector kinds in both MCP patch tools', () => {
    const nodeKinds = [
      'human_actor', 'ai_agent', 'agent_team', 'mcp_tool', 'approval_gate', 'human_input',
      'handoff', 'guardrail', 'feedback_loop', 'trigger', 'memory_store', 'artifact_card',
    ];
    const edgeKinds = [
      'sync_call', 'async_event', 'human_command', 'ai_stream', 'approval_pass',
      'approval_reject', 'fallback_escalation', 'context_read',
    ];
    for (const name of ['propose_patch', 'apply_patch']) {
      const description = QBOTDRAW_MCP_TOOLS.find((tool) => tool.name === name)!.description;
      for (const kind of [...nodeKinds, ...edgeKinds]) {
        expect(description).toMatch(new RegExp(`\\b${kind}\\b`));
      }
    }
  });

  it.each([
    { type: 'qbotdraw:insert_hitl_node', kind: 'approval_gate', label: 'Approve', nearNodeId: 'a' },
    { type: 'qbotdraw:insert_hitl_node', kind: 'custom-kind' },
    { type: 'qbotdraw:hitl_drag_move', kind: 'human_actor', x: -10.5, y: 12 },
    { type: 'qbotdraw:hitl_drag_drop', kind: 'human_actor', x: 0, y: 0 },
    { type: 'qbotdraw:hitl_drag_cancel' },
    { type: 'qbotdraw:refresh_libraries', libraryUrls: ['/library.xml'] },
    { type: 'qbotdraw:refresh_libraries' },
  ])('parses embed message %j', (message) => {
    expect(EmbedPluginMessageSchema.parse(message)).toEqual(message);
  });

  it.each([
    { type: 'qbotdraw:insert_hitl_node', kind: '' },
    { type: 'qbotdraw:insert_hitl_node', kind: 'ai_agent', nearNodeId: 1 },
    { type: 'qbotdraw:hitl_drag_move', kind: 'ai_agent', x: 0 },
    { type: 'qbotdraw:hitl_drag_drop', kind: 'ai_agent', x: '0', y: 0 },
    { type: 'qbotdraw:hitl_drag_drop', kind: '', x: 0, y: 0 },
    { type: 'qbotdraw:refresh_libraries', libraryUrls: [0] },
    { type: 'qbotdraw:hitl_drag_finish' },
  ])('rejects invalid embed message %j', (message) => {
    expect(EmbedPluginMessageSchema.safeParse(message).success).toBe(false);
  });
});
