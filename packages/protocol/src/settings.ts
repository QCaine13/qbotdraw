import { z } from 'zod';
import { ActorRoleSchema, DiagramThemeIdSchema, HitlPolicySchema } from './ir.js';
import { GraphPatchOpSchema } from './patch.js';

export const CustomNodePresetSchema = z.object({
  kind: z.string().min(1),
  label: z.string().min(1),
  category: z.string().min(1),
  fillColor: z.string(),
  strokeColor: z.string(),
  fontColor: z.string(),
  shape: z.string().min(1),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
  defaultActorRole: ActorRoleSchema.optional(),
  defaultHitlPolicy: HitlPolicySchema.optional(),
});
export type CustomNodePreset = z.infer<typeof CustomNodePresetSchema>;

export const CustomEdgePresetSchema = z.object({
  edgeKind: z.string().min(1),
  label: z.string().min(1),
  strokeColor: z.string(),
  dashed: z.boolean(),
  strokeWidth: z.number().finite().positive(),
  endArrow: z.string(),
});
export type CustomEdgePreset = z.infer<typeof CustomEdgePresetSchema>;

export const ChatActionModeSchema = z.enum(['auto', 'ask', 'propose', 'review', 'dry_run']);
export type ChatActionMode = z.infer<typeof ChatActionModeSchema>;

export const PromptPresetSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().default(''),
  prompt: z.string().min(1),
  mode: ChatActionModeSchema,
});
export type PromptPreset = z.infer<typeof PromptPresetSchema>;

export const ReviewRubricSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  prompt: z.string().min(1),
});
export type ReviewRubric = z.infer<typeof ReviewRubricSchema>;

export const CustomLibraryEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  urlOrPath: z.string().min(1),
  enabled: z.boolean().default(true),
});
export type CustomLibraryEntry = z.infer<typeof CustomLibraryEntrySchema>;

export const InspectorFieldSpecSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  placeholder: z.string().optional(),
  options: z.array(z.string()).optional(),
});
export type InspectorFieldSpec = z.infer<typeof InspectorFieldSpecSchema>;

export const QbotdrawSettingsSchema = z.object({
  diagramTheme: DiagramThemeIdSchema.default('product-flow'),
  systemPromptAppendix: z.string().default(''),
  customNodePresets: z.array(CustomNodePresetSchema).default([]),
  customEdgePresets: z.array(CustomEdgePresetSchema).default([]),
  promptPresets: z.array(PromptPresetSchema).default([
    {
      id: 'hitl-approval-flow',
      label: '人机审批流设计',
      description: '补充人工审批关口及通过、驳回和超时路径。',
      prompt: '基于当前画布设计人机审批流，明确 AI 发起审批的条件、审批人和审批时限，并用草稿补充通过、驳回和超时升级路径。',
      mode: 'propose',
    },
    {
      id: 'safety-guardrails',
      label: '补全安全护栏',
      description: '标出高风险操作、校验规则和失败兜底。',
      prompt: '检查所选流程中的高风险操作和外部输入，提出草稿以补充权限校验、输入验证、拦截条件和失败后的人工接管路径。',
      mode: 'propose',
    },
    {
      id: 'human-intervention',
      label: '拆解人工介入点',
      description: '明确自动执行、人工确认与人工接管的边界。',
      prompt: '逐步分析所选流程，列出需要人工输入、确认、审批或接管的节点，并说明触发条件、责任人以及如何恢复自动执行。',
      mode: 'review',
    },
    {
      id: 'exception-escalation',
      label: '异常处理升级路径',
      description: '设计重试、超时和人工升级路径。',
      prompt: '为所选流程补充异常处理草稿，覆盖重试上限、超时、降级和人工升级，并标明每条路径的触发条件与恢复方式。',
      mode: 'propose',
    },
  ]),
  reviewRubrics: z.array(ReviewRubricSchema).default([
    {
      id: 'hitl-boundaries',
      name: '人机边界与兜底',
      prompt: '检查自动执行与人工决策的边界、审批责任和响应时限，指出拒绝、超时或无人响应时缺失的兜底路径。',
    },
    {
      id: 'performance-availability',
      name: '性能与高可用',
      prompt: '检查关键路径上的延迟、并发瓶颈和单点故障，评估限流、重试、故障转移和恢复机制。',
    },
    {
      id: 'security-compliance',
      name: '安全与合规',
      prompt: '检查信任边界、最小权限、敏感数据流向和审计覆盖，指出需要补充人工审批或合规控制的操作。',
    },
  ]),
  inspectorCustomFields: z.array(InspectorFieldSpecSchema).default([]),
  customLibraries: z.array(CustomLibraryEntrySchema).default([]),
  defaultEdgeKind: z.string().min(1).default('sync_call'),
});
export type QbotdrawSettings = z.infer<typeof QbotdrawSettingsSchema>;

export const DEFAULT_QBOTDRAW_SETTINGS = QbotdrawSettingsSchema.parse({});

export const DiagramTemplateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  category: z.string().min(1),
  description: z.string().default(''),
  builtIn: z.boolean().default(false),
  themeId: DiagramThemeIdSchema.optional(),
  ops: z.array(GraphPatchOpSchema).min(1),
});
export type DiagramTemplate = z.infer<typeof DiagramTemplateSchema>;
