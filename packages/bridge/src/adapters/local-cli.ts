import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderInfo } from '@qbotdraw/protocol';
import { sanitizeErrorMessage } from '../config.js';

export type LocalCliId =
  | 'claude'
  | 'agy'
  | 'bailian'
  | 'codex'
  | 'kimi'
  | 'gemini'
  | 'opencode'
  | 'grok'
  | 'pi';

export interface LocalCliSpec {
  id: LocalCliId;
  displayName: string;
  binaryNames: string[];
  envOverride: string;
  candidateDirs: string[];
  /** Plan/read-only non-interactive invocation builder. Never skips permission checks. */
  buildInvocation: (
    prompt: string,
    model?: string,
  ) => {
    args: string[];
    stdin?: string;
    retryArgsOnUnsupportedFlag?: { flag: string; args: string[] };
  };
}

export interface LocalCliExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type LocalCliRunner = (options: {
  cliId: LocalCliId;
  binaryPath: string;
  args: string[];
  stdin?: string;
  env: Record<string, string | undefined>;
  cwd: string;
  timeoutMs: number;
  onDelta?: (delta: string) => void;
}) => Promise<LocalCliExecutionResult>;

export interface DetectedLocalCli {
  id: LocalCliId;
  displayName: string;
  binaryPath?: string;
  available: boolean;
  defaultModel?: string;
  models: string[];
  reason?: string;
}

export interface LocalCliAdapterOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  cwd?: string;
  timeoutMs?: number;
  disableLoginShellProbe?: boolean;
  disableDynamicModelProbe?: boolean;
  runner?: LocalCliRunner;
  modelProbeRunner?: LocalCliRunner;
  detectFn?: (spec: LocalCliSpec) => string | undefined;
}

const DEFAULT_TIMEOUT_MS = 180_000;
const CLAUDE_DEFAULT_ALIASES = ['sonnet', 'opus', 'haiku'] as const;
const BAILIAN_DEFAULT_MODELS = [
  'qwen3.8-max',
  'qwen4-max',
  'qwen3-max',
  'qwen-plus',
  'qwen-flash',
  'qwen3-coder-plus',
  'qwq-plus',
  'deepseek-v3.2',
] as const;

const STRIPPED_SUBPROCESS_SECRET_ENVS = [
  'QBOTDRAW_BRIDGE_TOKEN',
  'QBOTDRAW_MCP_BEARER_TOKEN',
  'QBOTDRAW_MCP_TOKEN',
  'QBOT_TOKEN',
  'QBOT_API_TOKEN',
  'QBOT_CF_ACCESS_CLIENT_ID',
  'QBOT_CF_ACCESS_CLIENT_SECRET',
  'CF_ACCESS_CLIENT_ID',
  'CF_ACCESS_CLIENT_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'KIMI_API_KEY',
  'MOONSHOT_API_KEY',
  'GLM_API_KEY',
  'ZHIPU_API_KEY',
] as const;

export function sanitizeModelArg(model?: string): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > 120 || trimmed.startsWith('-')) {
    return undefined;
  }
  if (!/^[A-Za-z0-9._:/@-]+$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/** Read-only built-in tool set handed to Pi; no bash / edit / write. */
export const PI_READ_ONLY_TOOLS = 'read,grep,find,ls' as const;

/**
 * Splits a Pi model selector `provider/model-id` (the form Pi's own
 * `get_available_models` reports). Model ids may contain further slashes.
 */
export function parsePiModelSelector(
  model?: string,
): { provider: string; modelId: string } | undefined {
  const safe = sanitizeModelArg(model);
  if (!safe) return undefined;
  const slash = safe.indexOf('/');
  if (slash <= 0) return undefined;
  const provider = safe.slice(0, slash);
  const modelId = safe.slice(slash + 1);
  if (!/^[A-Za-z0-9._-]+$/.test(provider)) return undefined;
  if (!modelId || modelId.startsWith('-') || modelId.startsWith('/')) return undefined;
  return { provider, modelId };
}

/**
 * Pi trims a piped prompt and, when it then starts with `@`, reads the whole text as a
 * file reference instead of sending it. A fixed first line keeps such a prompt literal;
 * `@` anywhere later in the text is already literal.
 */
export function guardPiStdinPrompt(prompt: string): string {
  return /^\s*@/.test(prompt) ? `User message:\n${prompt}` : prompt;
}

/**
 * Vendor API key variables that the Bridge strips from every local CLI, keyed by the
 * Pi provider ids (and aliases) that read them. Pi is the only local CLI that talks to
 * a vendor API with a directly configured key, so it gets back the key of the one
 * provider selected for the turn — never the others, and never a Bridge / qbot token.
 */
const PI_PROVIDER_KEY_ENVS: Readonly<Record<string, readonly string[]>> = {
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  'deep-seek': ['DEEPSEEK_API_KEY'],
  zhipuai: ['ZHIPU_API_KEY'],
  zhipu: ['ZHIPU_API_KEY'],
  glm: ['ZHIPU_API_KEY'],
  'zhipuai-coding-plan': ['ZHIPU_API_KEY'],
  zai: ['ZHIPU_API_KEY'],
  'zai-coding-plan': ['ZHIPU_API_KEY'],
  moonshotai: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
  kimi: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
  'moonshotai-cn': ['MOONSHOT_API_KEY'],
  'kimi-for-coding': ['KIMI_API_KEY'],
  'kimi-coding': ['KIMI_API_KEY'],
  'kimi-code': ['KIMI_API_KEY'],
};

/**
 * Environment for a Pi turn: the clean local CLI environment plus the API key
 * variable(s) of the selected Pi provider, when the Bridge had stripped them.
 */
export function buildPiSubprocessEnv(
  baseEnv: Record<string, string | undefined>,
  piProvider: string,
): Record<string, string | undefined> {
  const env = buildCleanCliSubprocessEnv(baseEnv);
  for (const key of PI_PROVIDER_KEY_ENVS[piProvider.toLowerCase()] ?? []) {
    const value = baseEnv[key];
    if (value !== undefined && value !== '') {
      env[key] = value;
    }
  }
  return env;
}

const PI_MODEL_REQUIRED_MESSAGE =
  'Pi 需要明确的 provider/model（例如 deepseek/deepseek-chat）：请在 QBOTDRAW_PI_MODELS 中配置，并在模型选择器里选择其中一个。';

export const LOCAL_CLI_SPECS: readonly LocalCliSpec[] = [
  {
    id: 'claude',
    displayName: 'Claude Code',
    binaryNames: ['claude'],
    envOverride: 'QBOTDRAW_CLAUDE_BIN',
    candidateDirs: ['.local/bin', '.claude/local', '.npm-global/bin', '.bun/bin'],
    buildInvocation: (_prompt, model) => {
      const m = sanitizeModelArg(model);
      const modelArgs = m ? ['--model', m] : [];
      return {
        args: [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '--permission-mode',
          'plan',
          '--no-session-persistence',
          ...modelArgs,
        ],
        stdin: _prompt,
        retryArgsOnUnsupportedFlag: {
          flag: '--no-session-persistence',
          args: [
            '-p',
            '--output-format',
            'stream-json',
            '--verbose',
            '--permission-mode',
            'plan',
            ...modelArgs,
          ],
        },
      };
    },
  },
  {
    id: 'agy',
    displayName: 'Antigravity',
    binaryNames: ['agy'],
    envOverride: 'QBOTDRAW_AGY_BIN',
    candidateDirs: ['.local/bin', '.gemini/antigravity/bin'],
    buildInvocation: (prompt, model) => {
      const m = sanitizeModelArg(model);
      return {
        args: [
          '--mode',
          'plan',
          '--output-format',
          'text',
          '--disable-slash-commands',
          '--print-timeout',
          '180s',
          ...(m ? ['--model', m] : []),
          '--print',
          prompt,
        ],
      };
    },
  },
  {
    id: 'bailian',
    displayName: '阿里云百炼',
    binaryNames: ['bl'],
    envOverride: 'QBOTDRAW_BAILIAN_BIN',
    candidateDirs: ['.local/bin', '.npm-global/bin', '.bun/bin'],
    buildInvocation: (prompt, model) => {
      const m = sanitizeModelArg(model);
      return {
        args: [
          'text',
          'chat',
          '--messages-file',
          '-',
          ...(m ? ['--model', m] : []),
          '--enable-search',
          'false',
          '--max-tokens',
          '8192',
          '--stream',
          '--output',
          'text',
          '--biz-from',
          'qbotdraw',
        ],
        stdin: JSON.stringify([{ role: 'user', content: prompt }]),
      };
    },
  },
  {
    id: 'codex',
    displayName: 'Codex',
    binaryNames: ['codex'],
    envOverride: 'QBOTDRAW_CODEX_BIN',
    candidateDirs: ['.local/bin', '.codex/bin', '.npm-global/bin', '.bun/bin'],
    buildInvocation: (prompt, model) => {
      const m = sanitizeModelArg(model);
      return {
        args: [
          'exec',
          '--sandbox',
          'read-only',
          '--skip-git-repo-check',
          ...(m ? ['-m', m] : []),
          '-',
        ],
        stdin: prompt,
      };
    },
  },
  {
    id: 'kimi',
    displayName: 'Kimi Code',
    binaryNames: ['kimi'],
    envOverride: 'QBOTDRAW_KIMI_BIN',
    candidateDirs: ['.kimi-code/bin', '.local/bin'],
    buildInvocation: (prompt, model) => {
      const m = sanitizeModelArg(model);
      return {
        args: [...(m ? ['-m', m] : []), '--prompt', prompt, '--output-format', 'text'],
      };
    },
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    binaryNames: ['gemini'],
    envOverride: 'QBOTDRAW_GEMINI_BIN',
    candidateDirs: ['.local/bin', '.npm-global/bin', '.bun/bin'],
    buildInvocation: (prompt, model) => {
      const m = sanitizeModelArg(model);
      return {
        args: [...(m ? ['-m', m] : []), '-p', prompt],
      };
    },
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    binaryNames: ['opencode'],
    envOverride: 'QBOTDRAW_OPENCODE_BIN',
    candidateDirs: ['.opencode/bin', '.local/bin'],
    buildInvocation: (prompt, model) => {
      const m = sanitizeModelArg(model);
      return {
        args: ['run', ...(m ? ['-m', m] : []), prompt],
      };
    },
  },
  {
    id: 'grok',
    displayName: 'Grok CLI',
    binaryNames: ['grok'],
    envOverride: 'QBOTDRAW_GROK_BIN',
    candidateDirs: ['.grok/bin', '.local/bin'],
    buildInvocation: (prompt, model) => {
      const m = sanitizeModelArg(model);
      return {
        args: [
          ...(m ? ['--model', m] : []),
          '--permission-mode',
          'plan',
          '--output-format',
          'plain',
          '-p',
          prompt,
        ],
      };
    },
  },
  {
    id: 'pi',
    displayName: 'Pi',
    binaryNames: ['pi'],
    envOverride: 'QBOTDRAW_PI_BIN',
    candidateDirs: ['.local/bin', '.npm-global/bin', '.bun/bin'],
    buildInvocation: (prompt, model) => {
      // Pi without an explicit model falls back to whatever login it finds on the
      // machine, so a turn is only ever built for a concrete `provider/model`.
      const selector = parsePiModelSelector(model);
      if (!selector) {
        throw new Error(PI_MODEL_REQUIRED_MESSAGE);
      }
      return {
        args: [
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
          PI_READ_ONLY_TOOLS,
          '--provider',
          selector.provider,
          '--model',
          selector.modelId,
        ],
        stdin: guardPiStdinPrompt(prompt),
      };
    },
  },
];

export function stripAnsiSequences(text: string): string {
  // Strip CSI & OSC terminal escape sequences cleanly before surfacing prose to chat UI.
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
}

function compareSemverDescending(a: string, b: string): number {
  const partsA = a.split(/[.-]/).map((s) => Number.parseInt(s, 10));
  const partsB = b.split(/[.-]/).map((s) => Number.parseInt(s, 10));
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(partsA[i]) ? (partsA[i] as number) : 0;
    const nb = Number.isFinite(partsB[i]) ? (partsB[i] as number) : 0;
    if (na !== nb) return nb - na;
  }
  return b.localeCompare(a);
}

function isExecutableFile(candidatePath: string): boolean {
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidatePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Discovers non-secret default & available model names from local CLI configuration files
 * without ever reading or exposing API keys or login tokens.
 */
export function discoverLocalCliModels(
  cliId: LocalCliId,
  homeDir: string,
  env: Record<string, string | undefined> = {},
): { defaultModel?: string; models: string[] } {
  const dedupe = (items: Array<string | undefined>): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of items) {
      const m = sanitizeModelArg(raw);
      if (m && !seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
    return out;
  };

  if (cliId === 'claude') {
    let defaultModel: string | undefined;
    try {
      const raw = fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8');
      const parsed = JSON.parse(raw) as { model?: unknown; defaultModel?: unknown };
      if (typeof parsed.model === 'string') {
        defaultModel = sanitizeModelArg(parsed.model);
      } else if (typeof parsed.defaultModel === 'string') {
        defaultModel = sanitizeModelArg(parsed.defaultModel);
      }
    } catch {
      // Ignore missing or unreadable settings.json
    }
    return {
      defaultModel,
      models: dedupe([defaultModel, ...CLAUDE_DEFAULT_ALIASES]),
    };
  }

  if (cliId === 'kimi') {
    const configPaths = [
      path.join(homeDir, '.kimi-code', 'config.toml'),
      path.join(homeDir, '.kimi', 'config.toml'),
    ];
    let defaultModel: string | undefined;
    const sectionModels: string[] = [];
    const bareModels: string[] = [];

    for (const cfgPath of configPaths) {
      if (!fs.existsSync(cfgPath)) continue;
      try {
        const text = fs.readFileSync(cfgPath, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          const defMatch = /^\s*default_model\s*=\s*"([^"]+)"/.exec(line);
          if (defMatch && !defaultModel) {
            defaultModel = sanitizeModelArg(defMatch[1]);
          }
          const tableMatch = /^\s*\[models\."([^"]+)"\]/.exec(line);
          if (tableMatch?.[1]) {
            sectionModels.push(tableMatch[1]);
            continue;
          }
          const modelMatch = /^\s*model\s*=\s*"([^"]+)"/.exec(line);
          if (modelMatch?.[1]) {
            bareModels.push(modelMatch[1]);
          }
        }
        break;
      } catch {
        // Ignore unreadable config
      }
    }
    const models = sectionModels.length > 0 ? sectionModels : bareModels;
    return {
      defaultModel,
      models: dedupe([defaultModel, ...models]),
    };
  }

  if (cliId === 'codex') {
    let defaultModel: string | undefined;
    try {
      const text = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const match = /^\s*model\s*=\s*"([^"]+)"/.exec(line);
        if (match?.[1]) {
          defaultModel = sanitizeModelArg(match[1]);
          break;
        }
      }
    } catch {
      // Ignore missing codex config.toml
    }
    return {
      defaultModel,
      models: dedupe([defaultModel]),
    };
  }

  if (cliId === 'agy') {
    const configured = (env.QBOTDRAW_AGY_MODELS ?? '')
      .split(',')
      .map((s) => sanitizeModelArg(s))
      .filter((s): s is string => Boolean(s));
    return {
      defaultModel: configured[0],
      models: dedupe(configured),
    };
  }

  if (cliId === 'bailian') {
    const configured = (env.QBOTDRAW_BAILIAN_MODELS ?? '')
      .split(',')
      .map((s) => sanitizeModelArg(s))
      .filter((s): s is string => Boolean(s));
    if (configured.length > 0) {
      return {
        defaultModel: configured[0],
        models: dedupe(configured),
      };
    }
    return {
      defaultModel: BAILIAN_DEFAULT_MODELS[0],
      models: dedupe([...BAILIAN_DEFAULT_MODELS]),
    };
  }

  if (cliId === 'pi') {
    // Explicit allowlist only: Pi's own inventory also lists every provider it finds a
    // login for on this machine, which is not what the user chose for the canvas.
    const configured = (env.QBOTDRAW_PI_MODELS ?? '')
      .split(',')
      .map((s) => sanitizeModelArg(s))
      .filter((s): s is string => Boolean(s) && parsePiModelSelector(s) !== undefined);
    const models = dedupe(configured);
    return {
      defaultModel: models[0],
      models,
    };
  }

  return { defaultModel: undefined, models: [] };
}

/**
 * Parses `agy models` stdout (stripping ANSI codes and carriage-return spinner
 * prefixes before the first model) into sanitized, deduplicated model IDs.
 */
export function parseAgyModelsOutput(stdout: string): string[] {
  const clean = stripAnsiSequences(stdout);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of clean.split('\n')) {
    const afterCr = raw.includes('\r') ? raw.slice(raw.lastIndexOf('\r') + 1) : raw;
    const line = afterCr.trim();
    if (!line || /fetching available models/i.test(line)) continue;
    const token = line.split(/\s+/)[0];
    const model = sanitizeModelArg(token);
    if (!model || !/[-./]/.test(model) || seen.has(model)) continue;
    seen.add(model);
    out.push(model);
  }
  return out;
}

/**
 * Parses `bl model list --output json` stdout into sanitized, deduplicated model IDs.
 */
export function parseBailianModelListJson(stdout: string): string[] {
  const clean = stripAnsiSequences(stdout);
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(clean.slice(start, end + 1)) as { items?: unknown };
    if (!Array.isArray(parsed.items)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed.items) {
      const rawModel =
        item && typeof item === 'object' ? (item as { model?: unknown }).model : undefined;
      if (typeof rawModel !== 'string') continue;
      const model = sanitizeModelArg(rawModel);
      if (model && !seen.has(model)) {
        seen.add(model);
        out.push(model);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface ClaudeStreamParseResult {
  text: string;
  model?: string;
  errorText?: string;
}

/**
 * Parses NDJSON output from `claude -p --output-format stream-json --verbose`,
 * extracting the real active model ID and assistant text blocks while staying
 * compatible with plain-text fallback output in tests.
 */
export function parseClaudeStreamJsonOutput(stdout: string): ClaudeStreamParseResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let model: string | undefined;
  let fallbackResultText: string | undefined;
  let errorText: string | undefined;
  const textParts: string[] = [];
  let sawJsonEvent = false;

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    sawJsonEvent = true;

    if (ev.type === 'system' && ev.subtype === 'init') {
      if (typeof ev.model === 'string' && ev.model.trim()) {
        model = ev.model.trim().slice(0, 200);
      }
    } else if (ev.type === 'assistant') {
      const msg = ev.message as { content?: unknown } | undefined;
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          if (
            block &&
            typeof block === 'object' &&
            (block as { type?: unknown }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string'
          ) {
            const chunk = (block as { text: string }).text;
            if (chunk) textParts.push(chunk);
          }
        }
      }
    } else if (ev.type === 'result') {
      if (typeof ev.result === 'string' && ev.result.trim()) {
        fallbackResultText = ev.result;
      }
      if (ev.is_error === true) {
        if (typeof ev.result === 'string' && ev.result.trim()) {
          errorText = ev.result.trim();
        } else if (Array.isArray(ev.errors)) {
          errorText = ev.errors
            .filter((e): e is string => typeof e === 'string' && !e.startsWith('[ede_diagnostic]'))
            .join('\n');
        }
      }
      if (!model && ev.modelUsage && typeof ev.modelUsage === 'object') {
        const keys = Object.keys(ev.modelUsage as Record<string, unknown>);
        if (keys[0]) model = keys[0];
      }
    }
  }

  if (!sawJsonEvent) {
    return { text: stdout.trim() };
  }

  const combinedText = textParts.join('\n\n').trim() || fallbackResultText?.trim() || '';
  return { text: combinedText, model, errorText };
}

/**
 * Finds the Claude Code binary bundled by macOS Claude Desktop under
 * `~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude`.
 */
export function findClaudeDesktopBinary(homeDir: string): string | undefined {
  const baseDir = path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude-code');
  if (!fs.existsSync(baseDir)) return undefined;

  let versions: string[];
  try {
    versions = fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort(compareSemverDescending);
  } catch {
    return undefined;
  }

  for (const ver of versions) {
    const verDir = path.join(baseDir, ver);
    const direct = path.join(verDir, 'claude');
    if (isExecutableFile(direct)) return direct;

    let subDirs: string[];
    try {
      subDirs = fs
        .readdirSync(verDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      continue;
    }

    for (const sub of subDirs) {
      const subDir = path.join(verDir, sub);
      const nestedMac = path.join(subDir, 'claude.app', 'Contents', 'MacOS', 'claude');
      if (isExecutableFile(nestedMac)) return nestedMac;
      const flat = path.join(subDir, 'claude');
      if (isExecutableFile(flat)) return flat;
    }
  }
  return undefined;
}

export function buildCleanCliSubprocessEnv(
  baseEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const cleanEnv: Record<string, string | undefined> = { ...baseEnv };
  for (const key of STRIPPED_SUBPROCESS_SECRET_ENVS) {
    delete cleanEnv[key];
  }
  return cleanEnv;
}

function defaultSpawnRunner(options: {
  cliId: LocalCliId;
  binaryPath: string;
  args: string[];
  stdin?: string;
  env: Record<string, string | undefined>;
  cwd: string;
  timeoutMs: number;
  onDelta?: (delta: string) => void;
}): Promise<LocalCliExecutionResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.binaryPath, options.args, {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 2000).unref();
    }, options.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const clean = stripAnsiSequences(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      if (!clean) return;
      stdout += clean;
      options.onDelta?.(clean);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length < 8192) {
        stderr += text.slice(0, 8192 - stderr.length);
      }
    });

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once('close', (exitCode) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(
          new Error(
            `本机 CLI (${options.cliId}) 执行超时（>${Math.round(options.timeoutMs / 1000)}s）`,
          ),
        );
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode });
    });

    if (options.stdin !== undefined) {
      child.stdin?.write(options.stdin, 'utf8');
    }
    child.stdin?.end();
  });
}

/**
 * Discovers and executes locally installed & signed-in coding CLIs
 * (zero API keys needed in qbotdraw — mirrors qbot / qbotteam local provider model).
 */
export class LocalCliAdapter {
  private readonly env: Record<string, string | undefined>;
  private readonly homeDir: string;
  private readonly cwd: string;
  private readonly timeoutMs: number;
  private readonly disableLoginShellProbe: boolean;
  private readonly disableDynamicModelProbe: boolean;
  private readonly runner: LocalCliRunner;
  private readonly modelProbeRunner: LocalCliRunner;
  private readonly customDetectFn?: (spec: LocalCliSpec) => string | undefined;
  private cachedLoginShellDirs?: string[];
  private detected = new Map<LocalCliId, DetectedLocalCli>();
  private probedModels = new Map<LocalCliId, string[]>();
  private probeInFlight?: Promise<boolean>;
  private agyMutex: Promise<void> = Promise.resolve();

  constructor(options: LocalCliAdapterOptions = {}) {
    this.env = { ...(options.env ?? process.env) };
    this.homeDir = options.homeDir ?? this.env.HOME ?? os.homedir();
    this.cwd = options.cwd ?? process.cwd();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.disableLoginShellProbe = options.disableLoginShellProbe ?? false;
    this.disableDynamicModelProbe =
      options.disableDynamicModelProbe ??
      (options.modelProbeRunner
        ? false
        : (options.disableLoginShellProbe ?? Boolean(options.detectFn)));
    this.runner = options.runner ?? defaultSpawnRunner;
    this.modelProbeRunner = options.modelProbeRunner ?? defaultSpawnRunner;
    this.customDetectFn = options.detectFn;
    this.refresh();
  }

  isDynamicModelProbeDisabled(): boolean {
    return this.disableDynamicModelProbe;
  }

  private getLoginShellSearchDirs(): string[] {
    if (this.cachedLoginShellDirs) return this.cachedLoginShellDirs;
    if (this.disableLoginShellProbe || process.platform === 'win32') {
      this.cachedLoginShellDirs = [];
      return [];
    }
    const shell = this.env.SHELL || '/bin/zsh';
    try {
      const out = execFileSync(shell, ['-l', '-c', 'printf "%s" "$PATH"'], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      this.cachedLoginShellDirs = out.split(path.delimiter).filter(Boolean);
    } catch {
      this.cachedLoginShellDirs = [];
    }
    return this.cachedLoginShellDirs;
  }

  private detectBinary(spec: LocalCliSpec): string | undefined {
    if (this.customDetectFn) {
      return this.customDetectFn(spec);
    }

    const override = this.env[spec.envOverride]?.trim();
    if (override && isExecutableFile(override)) {
      return override;
    }

    const pathDirs = (this.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    const homeCandidateDirs = spec.candidateDirs.map((rel) => path.join(this.homeDir, rel));
    const systemDirs =
      process.platform === 'darwin'
        ? ['/opt/homebrew/bin', '/usr/local/bin']
        : ['/usr/local/bin', '/usr/bin'];

    const searchDirs = Array.from(
      new Set([
        ...pathDirs,
        ...homeCandidateDirs,
        ...systemDirs,
        ...this.getLoginShellSearchDirs(),
      ]),
    );

    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const dir of searchDirs) {
      for (const binName of spec.binaryNames) {
        for (const ext of exts) {
          const candidate = path.join(dir, `${binName}${ext}`);
          if (isExecutableFile(candidate)) {
            return candidate;
          }
        }
      }
    }

    if (spec.id === 'claude' && process.platform === 'darwin') {
      return findClaudeDesktopBinary(this.homeDir);
    }
    if (spec.id === 'codex' && process.platform === 'darwin') {
      const appBin = '/Applications/Codex.app/Contents/Resources/codex';
      if (isExecutableFile(appBin)) return appBin;
    }

    return undefined;
  }

  refresh(): DetectedLocalCli[] {
    const next = new Map<LocalCliId, DetectedLocalCli>();
    for (const spec of LOCAL_CLI_SPECS) {
      const binaryPath = this.detectBinary(spec);
      const modelInfo = discoverLocalCliModels(spec.id, this.homeDir, this.env);
      const skipProbed =
        (spec.id === 'agy' && Boolean(this.env.QBOTDRAW_AGY_MODELS?.trim())) ||
        (spec.id === 'bailian' && Boolean(this.env.QBOTDRAW_BAILIAN_MODELS?.trim()));
      const probed = skipProbed ? [] : (this.probedModels.get(spec.id) ?? []);
      const models: string[] = [];
      const seen = new Set<string>();
      for (const raw of [...modelInfo.models, ...probed]) {
        const m = sanitizeModelArg(raw);
        if (m && !seen.has(m)) {
          seen.add(m);
          models.push(m);
        }
      }
      const needsConfiguredModel = spec.id === 'pi' && models.length === 0;
      next.set(spec.id, {
        id: spec.id,
        displayName: spec.displayName,
        binaryPath,
        available: Boolean(binaryPath) && !needsConfiguredModel,
        defaultModel: modelInfo.defaultModel,
        models,
        reason: !binaryPath
          ? `本机未检测到 ${spec.binaryNames[0]} 命令`
          : needsConfiguredModel
            ? `已检测到 pi (${binaryPath})，但未配置模型：请设置 QBOTDRAW_PI_MODELS=provider/model,…`
            : `复用本机已登录 CLI (${binaryPath})`,
      });
    }
    this.detected = next;
    return Array.from(next.values());
  }

  async probeAvailableModels(options?: { timeoutMs?: number }): Promise<boolean> {
    if (this.disableDynamicModelProbe) return false;
    if (this.probeInFlight) return this.probeInFlight;

    const timeoutMs = options?.timeoutMs ?? 12_000;
    const runProbe = async (): Promise<boolean> => {
      const before = JSON.stringify(
        LOCAL_CLI_SPECS.map((s) => [s.id, this.detected.get(s.id)?.models ?? []]),
      );
      const cleanEnv = buildCleanCliSubprocessEnv(this.env);
      const tasks: Array<Promise<void>> = [];

      const agyEntry = this.detected.get('agy');
      if (agyEntry?.available && agyEntry.binaryPath && !this.env.QBOTDRAW_AGY_MODELS?.trim()) {
        const agyBin = agyEntry.binaryPath;
        tasks.push(
          this.modelProbeRunner({
            cliId: 'agy',
            binaryPath: agyBin,
            args: ['models'],
            env: cleanEnv,
            cwd: this.cwd,
            timeoutMs,
          }).then((res) => {
            if (res.exitCode !== 0) return;
            const models = parseAgyModelsOutput(res.stdout);
            if (models.length > 0) {
              this.probedModels.set('agy', models);
            }
          }),
        );
      }

      const bailianEntry = this.detected.get('bailian');
      if (
        bailianEntry?.available &&
        bailianEntry.binaryPath &&
        !this.env.QBOTDRAW_BAILIAN_MODELS?.trim()
      ) {
        const bailianBin = bailianEntry.binaryPath;
        tasks.push(
          this.modelProbeRunner({
            cliId: 'bailian',
            binaryPath: bailianBin,
            args: ['model', 'list', '--capability', 'TG', '--page-size', '25', '--output', 'json'],
            env: {
              ...cleanEnv,
              BAILIAN_CALLER_TYPE: 'script',
              BAILIAN_CALLER_NAME: 'qbotdraw',
              NO_COLOR: '1',
            },
            cwd: this.cwd,
            timeoutMs,
          }).then((res) => {
            if (res.exitCode !== 0) return;
            const models = parseBailianModelListJson(res.stdout);
            if (models.length > 0) {
              this.probedModels.set('bailian', models);
            }
          }),
        );
      }

      if (tasks.length === 0) return false;
      await Promise.allSettled(tasks);
      this.refresh();
      const after = JSON.stringify(
        LOCAL_CLI_SPECS.map((s) => [s.id, this.detected.get(s.id)?.models ?? []]),
      );
      return before !== after;
    };

    this.probeInFlight = runProbe().finally(() => {
      this.probeInFlight = undefined;
    });
    return this.probeInFlight;
  }

  getDetected(cliId: string): DetectedLocalCli | undefined {
    return this.detected.get(cliId as LocalCliId);
  }

  listProviders(): ProviderInfo[] {
    return LOCAL_CLI_SPECS.map((spec) => {
      const info = this.detected.get(spec.id);
      const available = Boolean(info?.available);
      return {
        id: `cli:${spec.id}`,
        provider: 'cli',
        vendor: spec.id,
        label: `${spec.displayName} (本机)`,
        defaultModel: info?.defaultModel,
        models: info?.models ?? [],
        available,
        binaryPath: info?.binaryPath,
        source: 'local-cli',
        reason: info?.reason,
      };
    });
  }

  private async withSingleFlightAgy<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.agyMutex;
    this.agyMutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async runPrompt(options: {
    cliId: string;
    prompt: string;
    model?: string;
    onDelta?: (delta: string) => void;
  }): Promise<{ text: string; agent: string; binaryPath: string; model?: string }> {
    const spec = LOCAL_CLI_SPECS.find((s) => s.id === options.cliId);
    if (!spec) {
      throw new Error(`未知的本机 CLI 代理 "${options.cliId}"`);
    }

    let entry = this.detected.get(spec.id);
    if (!entry?.available) {
      this.refresh();
      entry = this.detected.get(spec.id);
    }
    if (!entry?.binaryPath) {
      throw new Error(
        `本机未找到 ${spec.displayName} (${spec.binaryNames[0]}) CLI，请先安装并完成本机登录，或切换其他代理。`,
      );
    }

    const binaryPath = entry.binaryPath;
    // Pi never runs on an implicit model: a turn without one uses the first configured entry.
    const sanitizedModel =
      spec.id === 'pi'
        ? (sanitizeModelArg(options.model) ?? entry.defaultModel)
        : sanitizeModelArg(options.model);
    const piSelector = spec.id === 'pi' ? parsePiModelSelector(sanitizedModel) : undefined;
    if (spec.id === 'pi') {
      if (!piSelector || !sanitizedModel) {
        throw new Error(PI_MODEL_REQUIRED_MESSAGE);
      }
      if (!entry.models.includes(sanitizedModel)) {
        throw new Error(`Pi 模型 "${sanitizedModel}" 不在 QBOTDRAW_PI_MODELS 配置的列表中。`);
      }
    }
    const invocation = spec.buildInvocation(options.prompt, sanitizedModel);
    const cleanEnv = buildCleanCliSubprocessEnv(this.env);
    const subprocessEnv = piSelector
      ? buildPiSubprocessEnv(this.env, piSelector.provider)
      : spec.id === 'bailian'
        ? {
            ...cleanEnv,
            BAILIAN_CALLER_TYPE: 'script',
            BAILIAN_CALLER_NAME: 'qbotdraw',
            NO_COLOR: '1',
          }
        : cleanEnv;

    // Filter Claude stream-json NDJSON chunks so only human prose streams to chat UI.
    let streamLineBuf = '';
    let streamedAssistantChunk = false;
    const emitClaudeLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      if (!trimmed.startsWith('{')) {
        options.onDelta?.(rawLine);
        return;
      }
      try {
        const ev = JSON.parse(trimmed) as { type?: unknown; result?: unknown };
        if (ev.type === 'result' && streamedAssistantChunk) {
          return;
        }
      } catch {
        return;
      }
      const parsedLine = parseClaudeStreamJsonOutput(trimmed);
      if (parsedLine.text) {
        streamedAssistantChunk = true;
        options.onDelta?.(parsedLine.text);
      }
    };
    const streamOnDelta =
      spec.id === 'claude' && options.onDelta
        ? (chunk: string) => {
            streamLineBuf += chunk;
            const lines = streamLineBuf.split(/\r?\n/);
            streamLineBuf = lines.pop() ?? '';
            for (const rawLine of lines) {
              emitClaudeLine(rawLine);
            }
          }
        : options.onDelta;

    const execOnce = async () => {
      let res = await this.runner({
        cliId: spec.id,
        binaryPath,
        args: invocation.args,
        stdin: invocation.stdin,
        env: subprocessEnv,
        cwd: this.cwd,
        timeoutMs: this.timeoutMs,
        onDelta: streamOnDelta,
      });

      if (
        res.exitCode !== 0 &&
        invocation.retryArgsOnUnsupportedFlag &&
        res.stderr.includes(invocation.retryArgsOnUnsupportedFlag.flag)
      ) {
        streamLineBuf = '';
        streamedAssistantChunk = false;
        res = await this.runner({
          cliId: spec.id,
          binaryPath,
          args: invocation.retryArgsOnUnsupportedFlag.args,
          stdin: invocation.stdin,
          env: subprocessEnv,
          cwd: this.cwd,
          timeoutMs: this.timeoutMs,
          onDelta: streamOnDelta,
        });
      }

      if (spec.id === 'claude' && streamLineBuf.trim() && options.onDelta) {
        emitClaudeLine(streamLineBuf);
        streamLineBuf = '';
      }

      if (spec.id === 'claude') {
        const parsed = parseClaudeStreamJsonOutput(res.stdout);
        if (parsed.errorText) {
          throw new Error(`${spec.displayName} 执行失败：${sanitizeErrorMessage(parsed.errorText)}`);
        }
        if (res.exitCode !== 0) {
          const detail = sanitizeErrorMessage(
            res.stderr || parsed.text || `exit code ${res.exitCode}`,
          );
          throw new Error(`${spec.displayName} 执行失败：${detail}`);
        }
        return {
          text: parsed.text,
          agent: `${spec.displayName} (本机)`,
          binaryPath,
          model: parsed.model ?? sanitizedModel ?? entry.defaultModel,
        };
      }

      if (res.exitCode !== 0) {
        const detail = sanitizeErrorMessage(res.stderr || res.stdout || `exit code ${res.exitCode}`);
        throw new Error(`${spec.displayName} 执行失败：${detail}`);
      }

      return {
        text: res.stdout,
        agent: `${spec.displayName} (本机)`,
        binaryPath,
        model: sanitizedModel ?? entry.defaultModel,
      };
    };

    if (spec.id === 'agy') {
      return this.withSingleFlightAgy(execOnce);
    }
    return execOnce();
  }
}
