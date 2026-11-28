import crypto from 'node:crypto';
import {
  ProviderInfo,
  QbotApprovalRequestEvent,
} from '@qbotdraw/protocol';
import { isLoopbackHost, sanitizeErrorMessage } from '../config.js';

export interface QbotAdapterConfig {
  baseUrl?: string;
  token?: string;
  deviceId?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  agentBots?: boolean;
  liveWaitSecs?: number;
  liveTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface QbotSystemInfo {
  version?: string;
  features?: string[];
  nodes?: Array<{ id: string; online?: boolean }>;
  [key: string]: unknown;
}

export interface QbotBotInfo {
  id: string;
  name: string;
  role?: string;
  model?: string;
  tools?: unknown;
}

export interface QbotConversation {
  id: string;
  bot_id?: string;
  title?: string;
}

export interface QbotAttachmentInput {
  name: string;
  media_type: string;
  text?: string;
  data?: string;
}

export interface QbotMessageInput {
  request_id?: string;
  content: string;
  attachments?: QbotAttachmentInput[];
  agent?: Record<string, unknown>;
}

export interface QbotGenerationRecord {
  id: string;
  status?: string;
}

export interface QbotLiveChunk {
  version?: number;
  step?: number;
  status?: string;
  finished?: boolean;
  content?: string;
  content_delta?: string;
  reasoning?: string;
  reasoning_delta?: string;
  error?: string;
}

export interface QbotApprovalRecord {
  tool_call_id?: string;
  id?: string;
  conversation_id?: string;
  bot_id?: string;
  tool_name?: string;
  tool?: string;
  summary?: string;
  arguments?: unknown;
}

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ATTACHMENTS = 8;
const MAX_TEXT_SCALARS = 200_000;
const MAX_IMAGE_BASE64_BYTES = 240_000;

export function unicodeScalarLength(input: string): number {
  return Array.from(input).length;
}

/**
 * Validates `qbotd` base URL per `docs/research-drawio-ai.md`:
 * - `https://` for remote cores
 * - `http://` ONLY for loopback (`127.0.0.1`, `localhost`, `[::1]`)
 * - Rejects embedded credentials, query strings, and fragments.
 */
export function validateQbotBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid QBOT_URL: must be a valid URL');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Invalid QBOT_URL: embedded credentials are not allowed');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Invalid QBOT_URL: query strings and fragments are not allowed');
  }
  if (parsed.protocol === 'http:') {
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error('Invalid QBOT_URL: plain http:// is only allowed for loopback hosts');
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error('Invalid QBOT_URL: protocol must be https:// (or http:// on loopback)');
  }

  return parsed.toString().replace(/\/+$/, '');
}

function cleanEnv(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class QbotAdapter {
  private readonly baseUrl?: string;
  private readonly token?: string;
  private readonly deviceId?: string;
  private readonly cfAccessClientId?: string;
  private readonly cfAccessClientSecret?: string;
  private readonly agentBots: boolean;
  private readonly liveWaitSecs: number;
  private readonly liveTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private activeStreamPolls = 0;

  constructor(
    config: QbotAdapterConfig = {},
    env: Record<string, string | undefined> = process.env,
  ) {
    const rawUrl = config.baseUrl ?? cleanEnv(env.QBOT_URL) ?? cleanEnv(env.QBOT_BASE_URL);
    this.token = config.token ?? cleanEnv(env.QBOT_TOKEN) ?? cleanEnv(env.QBOT_API_TOKEN);
    const rawDeviceId = config.deviceId ?? cleanEnv(env.QBOT_DEVICE_ID);
    if (rawDeviceId) {
      if (!DEVICE_ID_RE.test(rawDeviceId)) {
        throw new Error('Invalid QBOT_DEVICE_ID: must match /^[A-Za-z0-9_-]{1,64}$/');
      }
      this.deviceId = rawDeviceId;
    }

    this.cfAccessClientId =
      config.cfAccessClientId ??
      cleanEnv(env.QBOT_CF_ACCESS_CLIENT_ID) ??
      cleanEnv(env.CF_ACCESS_CLIENT_ID);
    this.cfAccessClientSecret =
      config.cfAccessClientSecret ??
      cleanEnv(env.QBOT_CF_ACCESS_CLIENT_SECRET) ??
      cleanEnv(env.CF_ACCESS_CLIENT_SECRET);
    this.agentBots =
      config.agentBots ??
      (cleanEnv(env.QBOT_AGENT_BOTS) === '1' || cleanEnv(env.QBOT_AGENT_BOTS) === 'true');
    this.liveWaitSecs = config.liveWaitSecs ?? 25;
    this.liveTimeoutMs = config.liveTimeoutMs ?? 45_000;
    this.fetchImpl = config.fetchImpl ?? fetch;

    if (rawUrl) {
      this.baseUrl = validateQbotBaseUrl(rawUrl);
    }
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.token);
  }

  getSecrets(): string[] {
    const secrets: string[] = [];
    if (this.token) secrets.push(this.token);
    if (this.cfAccessClientSecret) secrets.push(this.cfAccessClientSecret);
    return secrets;
  }

  getProviderInfo(cachedBots?: QbotBotInfo[]): ProviderInfo {
    const available = this.isConfigured();
    return {
      id: 'qbot',
      provider: 'qbot',
      label: 'qbot',
      models: cachedBots ? cachedBots.map((b) => b.id) : [],
      available,
      reason: available ? undefined : 'Set QBOT_URL and QBOT_TOKEN to enable qbot integration',
    };
  }

  private assertConfigured(): { baseUrl: string; token: string } {
    if (!this.baseUrl || !this.token) {
      throw new Error('qbot adapter is not configured (missing QBOT_URL or QBOT_TOKEN)');
    }
    return { baseUrl: this.baseUrl, token: this.token };
  }

  private buildHeaders(opts: {
    includeDevice?: boolean;
    includeAgentBots?: boolean;
    jsonBody?: boolean;
  } = {}): Record<string, string> {
    const { token } = this.assertConfigured();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'accept-encoding': 'br, gzip',
    };
    if (opts.jsonBody) {
      headers['content-type'] = 'application/json';
    }
    if (this.cfAccessClientId && this.cfAccessClientSecret) {
      headers['CF-Access-Client-Id'] = this.cfAccessClientId;
      headers['CF-Access-Client-Secret'] = this.cfAccessClientSecret;
    }
    if (opts.includeDevice && this.deviceId) {
      headers['X-Qbot-Device'] = this.deviceId;
    }
    if (opts.includeAgentBots && this.agentBots) {
      headers['X-Qbot-Agent-Bots'] = '1';
    }
    return headers;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    route: string,
    options: {
      body?: unknown;
      includeDevice?: boolean;
      includeAgentBots?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const { baseUrl } = this.assertConfigured();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);

    try {
      const res = await this.fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: this.buildHeaders({
          includeDevice: options.includeDevice,
          includeAgentBots: options.includeAgentBots,
          jsonBody: options.body !== undefined,
        }),
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          sanitizeErrorMessage(
            `qbotd ${method} ${route} failed (${res.status}): ${text.slice(0, 300)}`,
            this.getSecrets(),
          ),
        );
      }

      if (res.status === 204) {
        return {} as T;
      }
      return (await res.json()) as T;
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, this.getSecrets()));
    } finally {
      clearTimeout(timeout);
    }
  }

  async getSystem(): Promise<QbotSystemInfo> {
    return this.requestJson<QbotSystemInfo>('GET', '/v1/system');
  }

  async listBots(): Promise<QbotBotInfo[]> {
    const data = await this.requestJson<QbotBotInfo[] | { bots?: QbotBotInfo[] }>(
      'GET',
      '/v1/bots',
      { includeAgentBots: true },
    );
    return Array.isArray(data) ? data : (data.bots ?? []);
  }

  async createConversation(input: {
    botId: string;
    title?: string;
    workdir?: { node_id: string; root: string; path: string };
  }): Promise<QbotConversation> {
    // Strict field allowlist to prevent qbotd 422 unknown field errors
    const payload: Record<string, unknown> = {
      bot_id: input.botId,
    };
    if (input.title !== undefined) payload.title = input.title;
    if (input.workdir !== undefined) payload.workdir = input.workdir;

    return this.requestJson<QbotConversation>('POST', '/v1/conversations', {
      body: payload,
      includeDevice: true,
    });
  }

  async sendMessage(
    conversationId: string,
    input: QbotMessageInput,
  ): Promise<QbotGenerationRecord> {
    const requestId = input.request_id ?? crypto.randomUUID();
    const payload: Record<string, unknown> = {
      request_id: requestId,
      content: input.content,
    };

    if (input.attachments && input.attachments.length > 0) {
      if (input.attachments.length > MAX_ATTACHMENTS) {
        throw new Error(`qbotd accepts at most ${MAX_ATTACHMENTS} attachments`);
      }
      payload.attachments = input.attachments.map((att) => {
        const clean: Record<string, string> = {
          name: att.name,
          media_type: att.media_type,
        };
        if (att.text !== undefined) {
          if (unicodeScalarLength(att.text) > MAX_TEXT_SCALARS) {
            throw new Error(`Attachment "${att.name}" exceeds ${MAX_TEXT_SCALARS} Unicode scalars`);
          }
          clean.text = att.text;
        }
        if (att.data !== undefined) {
          if (Buffer.byteLength(att.data, 'utf8') > MAX_IMAGE_BASE64_BYTES) {
            throw new Error(
              `Attachment "${att.name}" exceeds ${MAX_IMAGE_BASE64_BYTES} base64 bytes`,
            );
          }
          clean.data = att.data;
        }
        return clean;
      });
    }

    if (input.agent !== undefined) {
      payload.agent = input.agent;
    }

    return this.requestJson<QbotGenerationRecord>(
      'POST',
      `/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
      {
        body: payload,
        includeDevice: true,
      },
    );
  }

  async pollGenerationLive(
    generationId: string,
    options: {
      onDelta?: (delta: string) => void;
      onApproval?: (event: QbotApprovalRequestEvent) => void;
      conversationId?: string;
      botId?: string;
      maxPolls?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ text: string; status: string }> {
    if (this.activeStreamPolls >= 1) {
      throw new Error('qbotd concurrency guard: only 1 active /live poll allowed per Bridge');
    }

    this.activeStreamPolls += 1;
    let version = 0;
    let step = 0;
    let contentFrom = 0;
    let reasoningFrom = 0;
    let fullText = '';
    let status = 'running';
    const seenApprovals = new Set<string>();
    const maxPolls = options.maxPolls ?? 40;

    try {
      for (let i = 0; i < maxPolls; i++) {
        if (options.signal?.aborted) {
          status = 'cancelled';
          break;
        }

        const qs = new URLSearchParams({
          version: String(version),
          content_from: String(contentFrom),
          reasoning_from: String(reasoningFrom),
          step: String(step),
          wait_secs: String(this.liveWaitSecs),
        });

        const chunk = await this.requestJson<QbotLiveChunk>(
          'GET',
          `/v1/generations/${encodeURIComponent(generationId)}/live?${qs.toString()}`,
          { timeoutMs: this.liveTimeoutMs },
        );

        if (typeof chunk.version === 'number') version = chunk.version;
        if (typeof chunk.step === 'number') step = chunk.step;
        if (chunk.status) status = chunk.status;

        const delta = chunk.content_delta ?? chunk.content ?? '';
        if (delta.length > 0) {
          fullText += delta;
          contentFrom += unicodeScalarLength(delta);
          options.onDelta?.(delta);
        }

        const reasoningDelta = chunk.reasoning_delta ?? chunk.reasoning ?? '';
        if (reasoningDelta.length > 0) {
          reasoningFrom += unicodeScalarLength(reasoningDelta);
        }

        // Check for pending approvals while generation is waiting on tool call
        if (options.onApproval && (status === 'waiting_approval' || status === 'running')) {
          try {
            const approvals = await this.listApprovals();
            for (const app of approvals) {
              const toolCallId = app.tool_call_id ?? app.id;
              if (!toolCallId || seenApprovals.has(toolCallId)) continue;
              if (
                options.conversationId &&
                app.conversation_id &&
                app.conversation_id !== options.conversationId
              ) {
                continue;
              }
              seenApprovals.add(toolCallId);
              options.onApproval({
                toolCallId,
                conversationId: app.conversation_id ?? options.conversationId ?? '',
                botId: app.bot_id ?? options.botId ?? '',
                toolName: app.tool_name ?? app.tool ?? 'unknown',
                summary: app.summary,
                argumentsPreview: app.arguments,
              });
            }
          } catch {
            // Non-fatal while polling /live
          }
        }

        const terminal =
          chunk.finished === true ||
          status === 'completed' ||
          status === 'done' ||
          status === 'failed' ||
          status === 'cancelled' ||
          status === 'error';

        if (terminal) {
          if (status === 'failed' || status === 'error') {
            throw new Error(chunk.error ?? `qbot generation ${generationId} ${status}`);
          }
          break;
        }
      }

      return { text: fullText, status };
    } finally {
      this.activeStreamPolls = Math.max(0, this.activeStreamPolls - 1);
    }
  }

  async getConversationEvents(
    conversationId: string,
    afterSeq = 0,
    waitSecs = 0,
  ): Promise<unknown> {
    const qs = new URLSearchParams({
      after_seq: String(afterSeq),
      wait_secs: String(waitSecs),
    });
    return this.requestJson(
      'GET',
      `/v1/conversations/${encodeURIComponent(conversationId)}/events?${qs.toString()}`,
    );
  }

  async listApprovals(): Promise<QbotApprovalRecord[]> {
    const data = await this.requestJson<
      QbotApprovalRecord[] | { approvals?: QbotApprovalRecord[]; items?: QbotApprovalRecord[] }
    >('GET', '/v1/approvals');
    if (Array.isArray(data)) return data;
    return data.approvals ?? data.items ?? [];
  }

  async approveToolCall(toolCallId: string, remember?: boolean): Promise<unknown> {
    const body: Record<string, unknown> = {};
    if (remember !== undefined) body.remember = remember;
    return this.requestJson(
      'POST',
      `/v1/tool-calls/${encodeURIComponent(toolCallId)}/approve`,
      { body },
    );
  }

  async denyToolCall(toolCallId: string, reason?: string): Promise<unknown> {
    const body: Record<string, unknown> = {};
    if (reason !== undefined) body.reason = reason;
    return this.requestJson(
      'POST',
      `/v1/tool-calls/${encodeURIComponent(toolCallId)}/deny`,
      { body },
    );
  }

  async answerToolCall(
    toolCallId: string,
    body: {
      skipped?: boolean;
      answers?: Array<{ selected?: string[]; other?: string }>;
    },
  ): Promise<unknown> {
    return this.requestJson(
      'POST',
      `/v1/tool-calls/${encodeURIComponent(toolCallId)}/answer`,
      { body },
    );
  }

  async runTurn(options: {
    botId?: string;
    conversationId?: string;
    title?: string;
    content: string;
    attachments?: QbotAttachmentInput[];
    onDelta?: (delta: string) => void;
    onApproval?: (event: QbotApprovalRequestEvent) => void;
  }): Promise<{ text: string; conversationId: string; generationId: string; botId: string }> {
    let botId = options.botId;
    if (!botId) {
      const bots = await this.listBots();
      botId = bots[0]?.id;
      if (!botId) {
        throw new Error('No qbot bots available from /v1/bots');
      }
    }

    let conversationId = options.conversationId;
    if (!conversationId) {
      const conv = await this.createConversation({
        botId,
        title: options.title ?? 'qbotdraw Whiteboard',
      });
      conversationId = conv.id;
    }

    const gen = await this.sendMessage(conversationId, {
      request_id: crypto.randomUUID(),
      content: options.content,
      attachments: options.attachments,
    });

    const live = await this.pollGenerationLive(gen.id, {
      onDelta: options.onDelta,
      onApproval: options.onApproval,
      conversationId,
      botId,
    });

    return {
      text: live.text,
      conversationId,
      generationId: gen.id,
      botId,
    };
  }
}
