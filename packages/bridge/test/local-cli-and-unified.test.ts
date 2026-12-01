import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  applyGraphPatchToXml,
  createEmptyMxFileXml,
  makeRpcRequest,
  parseMxGraphXml,
  PROTOCOL_VERSION,
  RPC_METHODS,
} from '@qbotdraw/protocol';
import {
  buildCleanCliSubprocessEnv,
  buildPiSubprocessEnv,
  buildUnifiedTurnPrompt,
  createBridgeServer,
  guardPiStdinPrompt,
  discoverLocalCliModels,
  findClaudeDesktopBinary,
  LocalCliAdapter,
  parseAgyModelsOutput,
  parseBailianModelListJson,
  parseClaudeStreamJsonOutput,
  parsePiModelSelector,
  parseUnifiedActionResponse,
  sanitizeModelArg,
  ThreadStore,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('LocalCliAdapter & zero-key CLI discovery', () => {
  it('discovers macOS Claude Desktop bundled CLI binary (highest semver)', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-cli-home-'));
    tempDirs.push(home);

    const oldBinDir = path.join(
      home,
      'Library',
      'Application Support',
      'Claude',
      'claude-code',
      '2.1.100',
      'abc',
      'claude.app',
      'Contents',
      'MacOS',
    );
    const newBinDir = path.join(
      home,
      'Library',
      'Application Support',
      'Claude',
      'claude-code',
      '2.1.331',
      'def',
      'claude.app',
      'Contents',
      'MacOS',
    );
    fs.mkdirSync(oldBinDir, { recursive: true });
    fs.mkdirSync(newBinDir, { recursive: true });
    const oldBin = path.join(oldBinDir, 'claude');
    const newBin = path.join(newBinDir, 'claude');
    fs.writeFileSync(oldBin, '#!/bin/sh\necho old\n', { mode: 0o755 });
    fs.writeFileSync(newBin, '#!/bin/sh\necho new\n', { mode: 0o755 });

    expect(findClaudeDesktopBinary(home)).toBe(newBin);
  });

  it('strips bridge/API key secrets from local CLI subprocess environment', () => {
    const clean = buildCleanCliSubprocessEnv({
      PATH: '/usr/bin',
      HOME: '/tmp/user',
      QBOTDRAW_BRIDGE_TOKEN: 'bridge-secret',
      QBOTDRAW_MCP_BEARER_TOKEN: 'mcp-secret',
      QBOT_TOKEN: 'qbot-secret',
      OPENAI_API_KEY: 'sk-openai-123456',
      ANTHROPIC_API_KEY: 'sk-ant-123456',
    });
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.HOME).toBe('/tmp/user');
    expect(clean.QBOTDRAW_BRIDGE_TOKEN).toBeUndefined();
    expect(clean.QBOTDRAW_MCP_BEARER_TOKEN).toBeUndefined();
    expect(clean.QBOT_TOKEN).toBeUndefined();
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('runs non-interactive CLI prompt via runner, forwards --model safely, and parses Claude stream-json model', async () => {
    let seenArgs: string[] = [];
    let seenStdin = '';
    const streamDeltas: string[] = [];
    const adapter = new LocalCliAdapter({
      disableLoginShellProbe: true,
      detectFn: (spec) => (spec.id === 'claude' ? '/mock/bin/claude' : undefined),
      runner: async ({ args, stdin, onDelta }) => {
        seenArgs = args;
        seenStdin = stdin ?? '';
        const line1 = `${JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6' })}\n`;
        const line2 = `${JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'hello world' }] },
        })}\n`;
        const line3 = `${JSON.stringify({ type: 'result', is_error: false, result: 'hello world' })}\n`;
        onDelta?.(line1);
        onDelta?.(line2);
        onDelta?.(line3);
        return { stdout: line1 + line2 + line3, stderr: '', exitCode: 0 };
      },
    });

    const providers = adapter.listProviders();
    const claude = providers.find((p) => p.id === 'cli:claude');
    const codex = providers.find((p) => p.id === 'cli:codex');
    expect(claude?.available).toBe(true);
    expect(claude?.binaryPath).toBe('/mock/bin/claude');
    expect(claude?.models).toEqual(expect.arrayContaining(['sonnet', 'opus', 'haiku']));
    expect(codex?.available).toBe(false);

    const res = await adapter.runPrompt({
      cliId: 'claude',
      prompt: '分析单点故障',
      model: 'sonnet',
      onDelta: (d) => streamDeltas.push(d),
    });
    expect(seenArgs).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'plan',
      '--no-session-persistence',
      '--model',
      'sonnet',
    ]);
    expect(seenStdin).toBe('分析单点故障');
    expect(res.text).toBe('hello world');
    expect(res.model).toBe('claude-sonnet-4-6');
    expect(res.agent).toBe('Claude Code (本机)');
    expect(streamDeltas).toEqual(['hello world']);
  });

  it('discovers non-secret local CLI models and rejects unsafe model flag strings', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-models-home-'));
    tempDirs.push(home);

    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ model: 'claude-opus-4-6', env: { ANTHROPIC_API_KEY: 'secret' } }),
    );

    fs.mkdirSync(path.join(home, '.kimi-code'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.kimi-code', 'config.toml'),
      [
        'default_model = "kimi-code/k3.1-pro-highspeed"',
        'api_key = "should-never-appear"',
        '[models."k3"]',
        'model = "k3"',
        '[models."kimi-for-coding"]',
        'model = "kimi-for-coding"',
      ].join('\n'),
    );

    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.3-codex"\n');

    const claudeModels = discoverLocalCliModels('claude', home);
    expect(claudeModels.defaultModel).toBe('claude-opus-4-6');
    expect(claudeModels.models).toEqual(['claude-opus-4-6', 'sonnet', 'opus', 'haiku']);

    const kimiModels = discoverLocalCliModels('kimi', home);
    expect(kimiModels.defaultModel).toBe('kimi-code/k3.1-pro-highspeed');
    expect(kimiModels.models).toEqual([
      'kimi-code/k3.1-pro-highspeed',
      'k3',
      'kimi-for-coding',
    ]);
    expect(JSON.stringify(kimiModels)).not.toContain('should-never-appear');

    const codexModels = discoverLocalCliModels('codex', home);
    expect(codexModels.defaultModel).toBe('gpt-5.3-codex');

    expect(sanitizeModelArg('--dangerously-skip-permissions')).toBeUndefined();
    expect(sanitizeModelArg('sonnet; rm -rf /')).toBeUndefined();
    expect(sanitizeModelArg('kimi-code/k3.1-pro-highspeed')).toBe('kimi-code/k3.1-pro-highspeed');

    const parsedFallback = parseClaudeStreamJsonOutput(
      [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }),
        JSON.stringify({
          type: 'result',
          is_error: false,
          result: 'ok',
          modelUsage: { 'claude-haiku-4-5': { inputTokens: 10 } },
        }),
      ].join('\n'),
    );
    expect(parsedFallback.model).toBe('claude-haiku-4-5');
    expect(parsedFallback.text).toBe('ok');
  });

  it('integrates bailian (bl) CLI with script attribution, stdin messages, and QBOTDRAW_BAILIAN_MODELS override', async () => {
    const defaultBailian = discoverLocalCliModels('bailian', os.tmpdir(), {});
    expect(defaultBailian.defaultModel).toBe('qwen3.8-max');
    expect(defaultBailian.models).toEqual(
      expect.arrayContaining(['qwen3.8-max', 'qwen4-max', 'qwen-plus']),
    );

    const customBailian = discoverLocalCliModels('bailian', os.tmpdir(), {
      QBOTDRAW_BAILIAN_MODELS: 'qwen4-max, qwen-flash',
    });
    expect(customBailian.defaultModel).toBe('qwen4-max');
    expect(customBailian.models).toEqual(['qwen4-max', 'qwen-flash']);

    let seenArgs: string[] = [];
    let seenStdin = '';
    let seenEnv: Record<string, string | undefined> = {};
    const adapter = new LocalCliAdapter({
      disableLoginShellProbe: true,
      env: { QBOTDRAW_BRIDGE_TOKEN: 'secret-token' },
      detectFn: (spec) => (spec.id === 'bailian' ? '/mock/bin/bl' : undefined),
      runner: async ({ args, stdin, env, onDelta }) => {
        seenArgs = args;
        seenStdin = stdin ?? '';
        seenEnv = env;
        onDelta?.('百炼答复');
        return { stdout: '百炼答复', stderr: '', exitCode: 0 };
      },
    });

    const bailianProvider = adapter.listProviders().find((p) => p.id === 'cli:bailian');
    expect(bailianProvider?.available).toBe(true);
    expect(bailianProvider?.label).toBe('阿里云百炼 (本机)');
    expect(bailianProvider?.defaultModel).toBe('qwen3.8-max');

    const res = await adapter.runPrompt({
      cliId: 'bailian',
      prompt: '检查单点故障',
      model: 'qwen4-max',
    });

    expect(seenArgs).toEqual([
      'text',
      'chat',
      '--messages-file',
      '-',
      '--model',
      'qwen4-max',
      '--enable-search',
      'false',
      '--max-tokens',
      '8192',
      '--stream',
      '--output',
      'text',
      '--biz-from',
      'qbotdraw',
    ]);
    expect(seenStdin).toBe(JSON.stringify([{ role: 'user', content: '检查单点故障' }]));
    expect(seenEnv.BAILIAN_CALLER_TYPE).toBe('script');
    expect(seenEnv.BAILIAN_CALLER_NAME).toBe('qbotdraw');
    expect(seenEnv.NO_COLOR).toBe('1');
    expect(seenEnv.QBOTDRAW_BRIDGE_TOKEN).toBeUndefined();
    expect(res.text).toBe('百炼答复');
    expect(res.agent).toBe('阿里云百炼 (本机)');
    expect(res.model).toBe('qwen4-max');
  });

  it('parses agy models and bl model list JSON outputs and merges probed models across refresh()', async () => {
    const agyStdout = [
      '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)',
      'claude-opus-5-5-high           Claude Opus 5.5 (High)',
      'gpt-oss-120b-medium            GPT-OSS 120B (Medium)',
      'Usage: ignore-prose-without-dash',
    ].join('\n');
    expect(parseAgyModelsOutput(agyStdout)).toEqual([
      'gemini-4-neon-high',
      'claude-opus-5-5-high',
      'gpt-oss-120b-medium',
    ]);

    const blStdout = JSON.stringify({
      items: [
        { model: 'qwen4-max', name: 'Qwen4-Max' },
        { model: 'qwen3.8-max', name: 'Qwen3.8-Max' },
        { model: 'deepseek-v3.2', name: 'DeepSeek-V3.2' },
        { model: 'qwen4-max', name: 'Duplicate' },
      ],
    });
    expect(parseBailianModelListJson(blStdout)).toEqual([
      'qwen4-max',
      'qwen3.8-max',
      'deepseek-v3.2',
    ]);

    const adapter = new LocalCliAdapter({
      disableLoginShellProbe: true,
      detectFn: (spec) =>
        spec.id === 'agy'
          ? '/mock/bin/agy'
          : spec.id === 'bailian'
            ? '/mock/bin/bl'
            : undefined,
      modelProbeRunner: async ({ cliId }) => {
        if (cliId === 'agy') {
          return { stdout: agyStdout, stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            items: [{ model: 'qwen4-max' }, { model: 'qwen-long' }],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });

    expect(adapter.getDetected('agy')?.models).toEqual([]);
    const changed = await adapter.probeAvailableModels();
    expect(changed).toBe(true);
    expect(adapter.getDetected('agy')?.models).toEqual([
      'gemini-4-neon-high',
      'claude-opus-5-5-high',
      'gpt-oss-120b-medium',
    ]);
    expect(adapter.getDetected('bailian')?.models).toEqual(
      expect.arrayContaining(['qwen3.8-max', 'qwen4-max', 'qwen-long']),
    );

    // Subsequent refresh() keeps cached probed models
    adapter.refresh();
    expect(adapter.getDetected('agy')?.models).toEqual([
      'gemini-4-neon-high',
      'claude-opus-5-5-high',
      'gpt-oss-120b-medium',
    ]);
    expect(adapter.getDetected('bailian')?.models).toContain('qwen-long');
  });

  it('strips every token name the qbot adapter reads from local CLI subprocesses', () => {
    const clean = buildCleanCliSubprocessEnv({
      PATH: '/usr/bin',
      QBOT_API_TOKEN: 'qbot-compat-secret',
      CF_ACCESS_CLIENT_ID: 'cf-id-secret',
      CF_ACCESS_CLIENT_SECRET: 'cf-secret',
      QBOT_CF_ACCESS_CLIENT_SECRET: 'cf-prefixed-secret',
    });
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.QBOT_API_TOKEN).toBeUndefined();
    expect(clean.CF_ACCESS_CLIENT_ID).toBeUndefined();
    expect(clean.CF_ACCESS_CLIENT_SECRET).toBeUndefined();
    expect(clean.QBOT_CF_ACCESS_CLIENT_SECRET).toBeUndefined();
  });

  it('parses Pi provider/model selectors and only lists QBOTDRAW_PI_MODELS entries', () => {
    expect(parsePiModelSelector('deepseek/deepseek-chat')).toEqual({
      provider: 'deepseek',
      modelId: 'deepseek-chat',
    });
    expect(parsePiModelSelector('openrouter/anthropic/claude-3.5-sonnet')).toEqual({
      provider: 'openrouter',
      modelId: 'anthropic/claude-3.5-sonnet',
    });
    expect(parsePiModelSelector('deepseek-chat')).toBeUndefined();
    expect(parsePiModelSelector('/deepseek-chat')).toBeUndefined();
    expect(parsePiModelSelector('deepseek/')).toBeUndefined();
    expect(parsePiModelSelector('deepseek/--yolo')).toBeUndefined();
    expect(parsePiModelSelector('--yolo/x')).toBeUndefined();
    expect(parsePiModelSelector('a b/c')).toBeUndefined();
    expect(parsePiModelSelector(undefined)).toBeUndefined();

    expect(discoverLocalCliModels('pi', os.tmpdir(), {})).toEqual({
      defaultModel: undefined,
      models: [],
    });
    const configured = discoverLocalCliModels('pi', os.tmpdir(), {
      QBOTDRAW_PI_MODELS:
        'zhipuai-coding-plan/glm-4.6, deepseek/deepseek-chat, no-provider, deepseek/deepseek-chat, x/--flag',
    });
    expect(configured.defaultModel).toBe('zhipuai-coding-plan/glm-4.6');
    expect(configured.models).toEqual(['zhipuai-coding-plan/glm-4.6', 'deepseek/deepseek-chat']);
  });

  it('restores only the selected provider among stripped keys for Pi, and never Bridge or qbot tokens', () => {
    const base = {
      PATH: '/usr/bin',
      DEEPSEEK_API_KEY: 'deepseek-secret',
      ZHIPU_API_KEY: 'zhipu-secret',
      OPENAI_API_KEY: 'openai-secret',
      KIMI_API_KEY: 'kimi-secret',
      QBOTDRAW_BRIDGE_TOKEN: 'bridge-secret',
      QBOT_TOKEN: 'qbot-secret',
      DASHSCOPE_API_KEY: 'dashscope-secret',
    };

    const deepseek = buildPiSubprocessEnv(base, 'deepseek');
    expect(deepseek.DEEPSEEK_API_KEY).toBe('deepseek-secret');
    expect(deepseek.ZHIPU_API_KEY).toBeUndefined();
    expect(deepseek.OPENAI_API_KEY).toBeUndefined();
    expect(deepseek.KIMI_API_KEY).toBeUndefined();
    expect(deepseek.QBOTDRAW_BRIDGE_TOKEN).toBeUndefined();
    expect(deepseek.QBOT_TOKEN).toBeUndefined();
    expect(deepseek.PATH).toBe('/usr/bin');

    const glm = buildPiSubprocessEnv(base, 'zhipuai-coding-plan');
    expect(glm.ZHIPU_API_KEY).toBe('zhipu-secret');
    expect(glm.DEEPSEEK_API_KEY).toBeUndefined();

    // A provider with no stripped key gets nothing added back; unstripped keys pass as for any CLI.
    const qwen = buildPiSubprocessEnv(base, 'alibaba-cn');
    expect(qwen.DASHSCOPE_API_KEY).toBe('dashscope-secret');
    expect(qwen.DEEPSEEK_API_KEY).toBeUndefined();
    expect(qwen.ZHIPU_API_KEY).toBeUndefined();
    expect(qwen.OPENAI_API_KEY).toBeUndefined();
  });

  it('runs Pi read-only on an explicit provider/model and refuses to run without one', async () => {
    const calls: Array<{
      args: string[];
      stdin?: string;
      env: Record<string, string | undefined>;
    }> = [];
    const makeAdapter = (env: Record<string, string | undefined>) =>
      new LocalCliAdapter({
        disableLoginShellProbe: true,
        env,
        detectFn: (spec) => (spec.id === 'pi' ? '/mock/bin/pi' : undefined),
        runner: async ({ args, stdin, env: childEnv }) => {
          calls.push({ args, stdin, env: childEnv });
          return { stdout: 'Pi 答复', stderr: '', exitCode: 0 };
        },
      });

    // Installed but no model configured: reported unavailable, and a turn never starts.
    const unconfigured = makeAdapter({ DEEPSEEK_API_KEY: 'deepseek-secret' });
    const unconfiguredProvider = unconfigured.listProviders().find((p) => p.id === 'cli:pi');
    expect(unconfiguredProvider?.available).toBe(false);
    expect(unconfiguredProvider?.binaryPath).toBe('/mock/bin/pi');
    expect(unconfiguredProvider?.reason).toContain('QBOTDRAW_PI_MODELS');
    await expect(unconfigured.runPrompt({ cliId: 'pi', prompt: '你好' })).rejects.toThrow(
      /provider\/model/,
    );
    await expect(
      unconfigured.runPrompt({ cliId: 'pi', prompt: '你好', model: 'deepseek/deepseek-chat' }),
    ).rejects.toThrow(/QBOTDRAW_PI_MODELS/);
    expect(calls).toHaveLength(0);

    const adapter = makeAdapter({
      QBOTDRAW_PI_MODELS: 'deepseek/deepseek-chat,zhipuai-coding-plan/glm-4.6',
      DEEPSEEK_API_KEY: 'deepseek-secret',
      ZHIPU_API_KEY: 'zhipu-secret',
      QBOTDRAW_BRIDGE_TOKEN: 'bridge-secret',
    });
    const provider = adapter.listProviders().find((p) => p.id === 'cli:pi');
    expect(provider?.available).toBe(true);
    expect(provider?.label).toBe('Pi (本机)');
    expect(provider?.defaultModel).toBe('deepseek/deepseek-chat');
    expect(provider?.models).toEqual(['deepseek/deepseek-chat', 'zhipuai-coding-plan/glm-4.6']);

    const res = await adapter.runPrompt({
      cliId: 'pi',
      prompt: '检查单点故障',
      model: 'zhipuai-coding-plan/glm-4.6',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      '-p',
      '--mode',
      'text',
      '--no-session',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--approval-mode',
      'always-ask',
      '--tools',
      'read,grep,find,ls',
      '--provider',
      'zhipuai-coding-plan',
      '--model',
      'glm-4.6',
    ]);
    // The prompt travels on stdin, so canvas text can never be parsed as a Pi flag or @file.
    expect(calls[0]!.stdin).toBe('检查单点故障');
    expect(calls[0]!.args).not.toContain('检查单点故障');
    expect(calls[0]!.env.ZHIPU_API_KEY).toBe('zhipu-secret');
    expect(calls[0]!.env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(calls[0]!.env.QBOTDRAW_BRIDGE_TOKEN).toBeUndefined();
    expect(res.text).toBe('Pi 答复');
    expect(res.agent).toBe('Pi (本机)');
    expect(res.model).toBe('zhipuai-coding-plan/glm-4.6');

    // No model on the turn: the first configured entry, never Pi's own default.
    const fallback = await adapter.runPrompt({ cliId: 'pi', prompt: '继续' });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args.slice(-4)).toEqual([
      '--provider',
      'deepseek',
      '--model',
      'deepseek-chat',
    ]);
    expect(calls[1]!.env.DEEPSEEK_API_KEY).toBe('deepseek-secret');
    expect(calls[1]!.env.ZHIPU_API_KEY).toBeUndefined();
    expect(fallback.model).toBe('deepseek/deepseek-chat');

    // A well-formed selector outside the allowlist is refused before anything is spawned.
    await expect(
      adapter.runPrompt({ cliId: 'pi', prompt: '你好', model: 'openai/gpt-4.1' }),
    ).rejects.toThrow(/QBOTDRAW_PI_MODELS/);
    expect(calls).toHaveLength(2);

    // Pi reads a piped prompt that starts with `@` as a file reference; it must stay text.
    await adapter.runPrompt({ cliId: 'pi', prompt: '  @.env 帮我看看' });
    expect(calls[2]!.stdin).toBe('User message:\n  @.env 帮我看看');
    expect(guardPiStdinPrompt('\n@secrets.txt')).toBe('User message:\n\n@secrets.txt');
    expect(guardPiStdinPrompt('邮件发给 @bob\n@alice')).toBe('邮件发给 @bob\n@alice');
    expect(guardPiStdinPrompt('--yolo')).toBe('--yolo');
  });
});

describe('Unified Auto-Action prompt & parser', () => {
  it('parses answer, propose_patch, review_notes, compare_pages, and dry_run cleanly', () => {
    // 1. Plain Q&A
    const ans = parseUnifiedActionResponse(
      '建议把 IM Gateway 上移到公网 DMZ。',
      'Claude Code (本机)',
      'page-1',
    );
    expect(ans.detectedAction).toBe('answer');
    expect(ans.patch).toBeUndefined();
    expect(ans.text).toBe('建议把 IM Gateway 上移到公网 DMZ。');

    // 2. Draft Patch
    const prop = parseUnifiedActionResponse(
      `已补充 Redis 哨兵节点：\n\n\`\`\`qbotdraw-action\n${JSON.stringify({
        action: 'propose_patch',
        summary: '补充 Redis 哨兵',
        patch: {
          schemaVersion: '1.0',
          patchId: 'prop-redis',
          mode: 'direct',
          ops: [{ op: 'add_node', id: 'n-sentinel', label: 'Redis Sentinel', kind: 'database' }],
        },
      })}\n\`\`\``,
      'Claude Code (本机)',
      'page-1',
    );
    expect(prop.detectedAction).toBe('propose_patch');
    expect(prop.text).toBe('已补充 Redis 哨兵节点：');
    expect(prop.patch?.mode).toBe('draft');
    expect(prop.patch?.ops[0]).toMatchObject({
      op: 'add_node',
      id: 'n-sentinel',
      proposal: true,
      proposalId: 'prop-redis',
    });

    // 3. Review notes
    const rev = parseUnifiedActionResponse(
      `发现 1 处风险。\n\`\`\`qbotdraw-action\n${JSON.stringify({
        action: 'review_notes',
        summary: '发现单点风险',
        notes: [
          {
            targetId: 'tunnel-server',
            severity: 'blocker',
            title: '单点故障',
            body: '建议至少部署两台跨可用区中继节点。',
          },
        ],
      })}\n\`\`\``,
      'Antigravity (本机)',
      'page-1',
    );
    expect(rev.detectedAction).toBe('review_notes');
    expect(rev.text).toBe('发现 1 处风险。');
    expect(rev.patch?.ops[0]).toMatchObject({
      op: 'add_review_note',
      targetId: 'tunnel-server',
      severity: 'blocker',
    });

    // 4. Compare pages (with optional Option B clone)
    const cmp = parseUnifiedActionResponse(
      `方案 A vs 方案 B 对比如下。\n\`\`\`qbotdraw-action\n${JSON.stringify({
        action: 'compare_pages',
        summary: '克隆对比方案',
        clonePageName: '方案 B (双活)',
      })}\n\`\`\``,
      'Kimi Code (本机)',
      'page-1',
    );
    expect(cmp.detectedAction).toBe('compare_pages');
    expect(cmp.patch?.ops[0]).toMatchObject({
      op: 'add_page',
      name: '方案 B (双活)',
      cloneFromPageId: 'page-1',
    });

    // 5. Dry-run walkthrough
    const dry = parseUnifiedActionResponse(
      `重连路径如下。\n\`\`\`qbotdraw-action\n${JSON.stringify({
        action: 'dry_run',
        summary: '断线重连推演',
        steps: [
          {
            title: '发起 WSS 重连',
            explanation: '客户端带随机抖动重连公网入口',
            nodeIds: ['phone-app', 'edge-lb'],
            edgeIds: ['e-app-lb'],
          },
        ],
      })}\n\`\`\``,
      'Codex (本机)',
      'page-1',
    );
    expect(dry.detectedAction).toBe('dry_run');
    expect(dry.dryRunSteps).toHaveLength(1);
    expect(dry.dryRunSteps?.[0]).toMatchObject({
      stepIndex: 0,
      totalSteps: 1,
      pageId: 'page-1',
      nodeIds: ['phone-app', 'edge-lb'],
    });
  });

  it('includes history and other pages when user asks to compare diagrams', () => {
    const base = createEmptyMxFileXml('Page-1', 'page-1');
    const twoPageXml = applyGraphPatchToXml(base, {
      schemaVersion: '1.0',
      patchId: 'setup',
      mode: 'direct',
      ops: [
        { op: 'add_node', pageId: 'page-1', id: 'n1', label: 'Node A', kind: 'service' },
        { op: 'add_page', id: 'page-2', name: '基础版' },
        { op: 'add_node', pageId: 'page-2', id: 'n2', label: 'Node B', kind: 'service' },
      ],
    }).xml;

    const { parseMxGraphXml } = require('@qbotdraw/protocol');
    const snapshot = parseMxGraphXml(twoPageXml);
    const built = buildUnifiedTurnPrompt({
      snapshot,
      pageId: 'page-1',
      contextMode: 'selection',
      prompt: '对比当前页和基础版哪个更稳',
      history: [{ role: 'user', text: '刚才加了双活节点' }],
    });

    expect(built.promptText).toContain('Document Pages');
    expect(built.promptText).toContain('Other Pages for Comparison');
    expect(built.promptText).toContain('Recent Conversation');
    expect(built.promptText).toContain('Node B');
  });
});

describe('BridgeServer E2E unified auto chat via LocalCliAdapter', () => {
  it('routes chat.send (mode: auto) to local CLI and broadcasts detectedAction + draft patch', async () => {
    const cliAdapter = new LocalCliAdapter({
      disableLoginShellProbe: true,
      detectFn: (spec) => (spec.id === 'claude' ? '/mock/bin/claude' : undefined),
      runner: async () => ({
        stdout: [
          JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6' }),
          JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'text',
                  text: `为你生成了限流网关草稿。\n\`\`\`qbotdraw-action\n${JSON.stringify({
                    action: 'propose_patch',
                    summary: '增加公网限流层',
                    patch: {
                      schemaVersion: '1.0',
                      patchId: 'cli-draft-1',
                      mode: 'draft',
                      ops: [
                        {
                          op: 'add_node',
                          id: 'n-rate-limit',
                          label: 'WAF Rate Limiter',
                          kind: 'service',
                        },
                      ],
                    },
                  })}\n\`\`\``,
                },
              ],
            },
          }),
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      }),
    });

    const bridge = createBridgeServer({
      config: { port: 0 },
      localCliAdapter: cliAdapter,
    });
    const addr = await bridge.start();

    try {
      const ws = new WebSocket(addr.wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      const messages: Array<Record<string, unknown>> = [];
      ws.on('message', (data) => {
        messages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });

      // Hello
      ws.send(
        JSON.stringify(
          makeRpcRequest(1, RPC_METHODS.HELLO, {
            protocolVersion: PROTOCOL_VERSION,
            clientId: 'test-client',
            frontendMode: 'embed-workbench',
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 40));

      // Unified auto chat.send
      ws.send(
        JSON.stringify(
          makeRpcRequest(2, RPC_METHODS.CHAT_SEND, {
            requestId: 'req-cli-1',
            prompt: '在架构里加上一层限流保护',
            target: {
              provider: 'cli',
              cliId: 'claude',
              vendor: 'claude',
              label: 'Claude Code (本机)',
            },
            contextMode: 'page',
            mode: 'auto',
          }),
        ),
      );

      await new Promise((r) => setTimeout(r, 80));

      const completeNotif = messages.find(
        (m) => m.method === RPC_METHODS.CHAT_COMPLETE,
      ) as
        | { params?: { detectedAction?: string; text?: string; agent?: string; model?: string } }
        | undefined;
      expect(completeNotif?.params?.detectedAction).toBe('propose_patch');
      expect(completeNotif?.params?.text).toBe('为你生成了限流网关草稿。');
      expect(completeNotif?.params?.agent).toBe('Claude Code (本机)');
      expect(completeNotif?.params?.model).toBe('claude-sonnet-4-6');
      expect(bridge.store.getXml()).toContain('WAF Rate Limiter');

      // Check persisted thread via HTTP REST /api/threads and second WebSocket hello hydration
      const listRes = await fetch(`${addr.url}/api/threads`);
      const listBody = (await listRes.json()) as {
        threads: Array<{ id: string; title: string; messageCount: number }>;
        activeThread: { id: string; messages: Array<{ role: string; text: string; model?: string }> };
      };
      expect(listRes.status).toBe(200);
      expect(listBody.threads).toHaveLength(1);
      expect(listBody.threads[0]!.title).toContain('限流保护');
      expect(listBody.threads[0]!.messageCount).toBe(2);
      expect(listBody.activeThread.messages[1]!.model).toBe('claude-sonnet-4-6');

      // Create & delete thread via REST
      const createRes = await fetch(`${addr.url}/api/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '备用会话' }),
      });
      const createBody = (await createRes.json()) as { thread: { id: string } };
      expect(createRes.status).toBe(201);
      expect(listBody.threads[0]!.id).not.toBe(createBody.thread.id);

      const delRes = await fetch(`${addr.url}/api/threads/${createBody.thread.id}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);

      ws.close();
    } finally {
      await bridge.stop();
    }
  });

  it('persists ThreadStore across restarts on disk with 0700/0600 permissions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-threads-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'threads', 'demo.json');

    const store1 = new ThreadStore({ filePath, persist: true });
    const t1 = store1.appendMessage(undefined, {
      id: 'm1',
      role: 'user',
      text: '宝贝你看看这个架构',
      timestamp: 1000,
    });
    store1.appendMessage(t1.id, {
      id: 'm2',
      role: 'assistant',
      agent: 'Claude Code (本机)',
      model: 'claude-sonnet-4-6',
      text: '整体设计是对的。',
      timestamp: 2000,
    });

    const store2 = new ThreadStore({ filePath, persist: true });
    const summaries = store2.listSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.title).toBe('宝贝你看看这个架构');
    expect(summaries[0]!.messageCount).toBe(2);
    const reloaded = store2.getThread(t1.id);
    expect(reloaded?.messages[1]?.model).toBe('claude-sonnet-4-6');
  });

  it('supports GET /api/file and POST /api/file/save-as with overwrite guard and target switching', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-saveas-'));
    tempDirs.push(dir);
    const originalPath = path.join(dir, 'demo.drawio');
    const copyPath = path.join(dir, 'demo-copy.drawio');
    const switchedPath = path.join(dir, 'arch-v2.drawio');
    fs.writeFileSync(originalPath, createEmptyMxFileXml('Initial'), 'utf8');

    const bridge = createBridgeServer({
      config: { port: 0, filePath: originalPath },
    });
    const addr = await bridge.start();
    try {
      const infoRes = await fetch(`${addr.url}/api/file`);
      expect(infoRes.status).toBe(200);
      const info = (await infoRes.json()) as {
        filePath: string;
        docTitle: string;
        suggestedSaveAsPath: string;
      };
      expect(info.filePath).toBe(path.resolve(originalPath));
      expect(info.docTitle).toBe('demo.drawio');
      expect(info.suggestedSaveAsPath).toContain('demo-v2.drawio');

      // Save copy without switching active target
      const copyRes = await fetch(`${addr.url}/api/file/save-as`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: copyPath, switchTarget: false }),
      });
      expect(copyRes.status).toBe(200);
      expect(fs.existsSync(copyPath)).toBe(true);
      expect(bridge.store.getFilePath()).toBe(path.resolve(originalPath));

      // Overwrite guard returns 409 when file exists and overwrite=false
      const conflictRes = await fetch(`${addr.url}/api/file/save-as`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: copyPath, overwrite: false }),
      });
      expect(conflictRes.status).toBe(409);

      // Overwrite succeeds when overwrite=true
      const overwriteRes = await fetch(`${addr.url}/api/file/save-as`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: copyPath, switchTarget: false, overwrite: true }),
      });
      expect(overwriteRes.status).toBe(200);

      // Invalid extension rejected
      const badExtRes = await fetch(`${addr.url}/api/file/save-as`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path.join(dir, 'bad.txt') }),
      });
      expect(badExtRes.status).toBe(400);

      // Save as new path and switch active file target
      const switchRes = await fetch(`${addr.url}/api/file/save-as`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: switchedPath, switchTarget: true }),
      });
      expect(switchRes.status).toBe(200);
      expect(bridge.store.getFilePath()).toBe(path.resolve(switchedPath));

      // Subsequent patch persists to switchedPath and leaves originalPath untouched
      bridge.store.applyPatch({
        schemaVersion: '1.0',
        patchId: 'p-after-switch',
        mode: 'direct',
        ops: [{ op: 'add_node', id: 'n-after', label: 'After Switch Node' }],
      });
      expect(fs.readFileSync(switchedPath, 'utf8')).toContain('After Switch Node');
      expect(fs.readFileSync(originalPath, 'utf8')).not.toContain('After Switch Node');
    } finally {
      await bridge.stop();
    }
  });

  it('includes pinned HUMAN_OPINION annotations in unified prompt even in selection mode', () => {
    const base = createEmptyMxFileXml('Main');
    const xml = applyGraphPatchToXml(base, {
      schemaVersion: '1.0',
      patchId: 'seed',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'n-gw', label: 'Gateway' },
        { op: 'add_node', id: 'n-db', label: 'Database' },
        {
          op: 'add_human_annotation',
          id: 'h-opinion-1',
          targetId: 'n-db',
          text: '需要拆分读写分离库',
        },
      ],
    }).xml;
    const snapshot = parseMxGraphXml(xml);
    const built = buildUnifiedTurnPrompt({
      snapshot,
      selectedIds: ['n-gw'],
      contextMode: 'selection',
      prompt: '检查当前架构',
    });
    expect(built.promptText).toContain('Human Opinions Pinned on This Page');
    expect(built.promptText).toContain('需要拆分读写分离库');
    expect(built.promptText).toContain('HUMAN_OPINION');
  });

  it('serves GET /api/config, PreConfig.js / PostConfig.js plugin injection, and feedbacks/proposes annotationId turns', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbotdraw-drawio-web-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'js'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<html>drawio</html>', 'utf8');
    fs.writeFileSync(path.join(dir, 'js', 'PreConfig.js'), 'window.ORIG_PRE = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'js', 'PostConfig.js'), 'window.ORIG_POST = true;\n', 'utf8');

    const baseXml = applyGraphPatchToXml(createEmptyMxFileXml('Main'), {
      schemaVersion: '1.0',
      patchId: 'seed-ann',
      mode: 'direct',
      ops: [
        { op: 'add_node', id: 'n-gw', label: 'Gateway' },
        { op: 'add_human_annotation', id: 'h-1', targetId: 'n-gw', text: '放大一点' },
      ],
    }).xml;

    const fakeCliAdapter = {
      listProviders: () => [
        { id: 'cli:claude', provider: 'cli', vendor: 'claude', label: 'Claude', models: [], available: true },
      ],
      refresh: () => [],
      runPrompt: async ({ prompt }: { prompt: string }) => ({
        text: prompt.includes('只讨论')
          ? '这里需要确认一下 QPS 上限。'
          : `已扩大。\n\`\`\`qbotdraw-action\n${JSON.stringify({
              action: 'propose_patch',
              summary: '扩大节点尺寸',
              patch: {
                schemaVersion: '1.0',
                patchId: 'p-resize',
                mode: 'draft',
                ops: [{ op: 'add_node', id: 'n-new', label: 'Limiter' }],
              },
            })}\n\`\`\``,
        agent: 'Claude',
        model: 'claude-sonnet',
      }),
    };

    const bridge = createBridgeServer({
      config: { port: 0, drawioWebDir: dir },
      storeOptions: { initialXml: baseXml },
      localCliAdapter: fakeCliAdapter as never,
    });
    const addr = await bridge.start();
    try {
      const cfgRes = await fetch(`${addr.url}/api/config`);
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as { nativeDrawioAvailable: boolean; drawioEmbedUrl: string };
      expect(cfg.nativeDrawioAvailable).toBe(true);
      expect(cfg.drawioEmbedUrl).toContain('/drawio/index.html');

      const preText = await (await fetch(`${addr.url}/drawio/js/PreConfig.js`)).text();
      expect(preText).toContain('ALLOW_CUSTOM_PLUGINS = true');
      expect(preText).toContain('/plugin/qbotdraw-plugin.js');

      const postText = await (await fetch(`${addr.url}/drawio/js/PostConfig.js`)).text();
      expect(postText).toContain('qbotdraw-plugin.js');

      const ws = new WebSocket(addr.wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      const callRpc = (id: number, method: string, rpcParams: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const onMsg = (raw: WebSocket.RawData) => {
            const msg = JSON.parse(String(raw)) as { id?: number; result?: Record<string, unknown> };
            if (msg.id === id) {
              ws.off('message', onMsg);
              resolve(msg.result ?? {});
            }
          };
          ws.on('message', onMsg);
          ws.send(JSON.stringify(makeRpcRequest(id, method, rpcParams)));
        });

      await callRpc(1, RPC_METHODS.HELLO, {
        clientId: 'test-ann',
        frontendMode: 'embed-workbench',
      });

      // 1. Prose-only response marks annotation as feedback
      await callRpc(2, RPC_METHODS.CHAT_SEND, {
        requestId: 'r-fb',
        prompt: '只讨论不改图',
        target: { provider: 'cli', cliId: 'claude', label: 'Claude' },
        annotationId: 'h-1',
      });
      let annNode = bridge.store.getSnapshot().pages[0]!.nodes.find((n) => n.id === 'h-1')!;
      expect(annNode.metadata.human_state).toBe('feedback');
      expect(annNode.metadata.agent_reply).toContain('QPS');

      // 2. A draft proposal answers the card: proposed until the human accepts it
      await callRpc(3, RPC_METHODS.CHAT_SEND, {
        requestId: 'r-res',
        prompt: '直接帮我加限流草稿',
        target: { provider: 'cli', cliId: 'claude', label: 'Claude' },
        annotationId: 'h-1',
      });
      annNode = bridge.store.getSnapshot().pages[0]!.nodes.find((n) => n.id === 'h-1')!;
      expect(annNode.metadata.human_state).toBe('proposed');
      expect(annNode.metadata.extra?.pending_proposal).toBe('p-resize');
      expect(annNode.style).toContain('#0284c7');

      ws.close();
    } finally {
      await bridge.stop();
    }
  });
});
