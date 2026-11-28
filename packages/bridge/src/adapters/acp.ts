import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { ProviderInfo } from '@qbotdraw/protocol';
import { sanitizeErrorMessage } from '../config.js';

export interface AcpAdapterConfig {
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  label?: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const SAFE_CHILD_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'USER', 'TMPDIR'] as const;

function buildMinimalChildEnv(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (env[key] !== undefined) {
      clean[key] = env[key];
    }
  }
  return clean;
}

function parseAcpCommand(
  env: Record<string, string | undefined>,
  config: AcpAdapterConfig,
): { command?: string; args: string[] } {
  if (config.command) {
    return { command: config.command, args: config.args ?? [] };
  }

  const rawCmd = env.QBOTDRAW_ACP_CMD?.trim();
  if (!rawCmd) return { command: undefined, args: [] };

  const rawArgs = env.QBOTDRAW_ACP_ARGS?.trim();
  if (rawArgs) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
        return { command: rawCmd, args: parsed };
      }
    } catch {
      return { command: rawCmd, args: rawArgs.split(/\s+/).filter(Boolean) };
    }
  }

  const parts = rawCmd.split(/\s+/).filter(Boolean);
  return {
    command: parts[0],
    args: parts.slice(1),
  };
}

export class AcpAdapter {
  private readonly command?: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private readonly timeoutMs: number;
  private readonly label: string;
  private readonly env: Record<string, string | undefined>;

  constructor(
    config: AcpAdapterConfig = {},
    env: Record<string, string | undefined> = process.env,
  ) {
    this.env = env;
    const parsed = parseAcpCommand(env, config);
    this.command = parsed.command;
    this.args = parsed.args;
    this.cwd = config.cwd;
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.label = config.label ?? 'ACP Agent';
  }

  isConfigured(): boolean {
    return Boolean(this.command);
  }

  getProviderInfo(): ProviderInfo {
    const available = this.isConfigured();
    return {
      id: 'acp:default',
      provider: 'acp',
      label: this.label,
      models: available ? [this.command!] : [],
      available,
      reason: available ? undefined : 'Set QBOTDRAW_ACP_CMD to enable local ACP agent',
    };
  }

  async runPrompt(options: {
    prompt: string;
    onDelta?: (delta: string) => void;
  }): Promise<{ text: string; sessionId?: string }> {
    if (!this.command) {
      throw new Error('ACP adapter is not configured (set QBOTDRAW_ACP_CMD)');
    }

    const child: ChildProcessWithoutNullStreams = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: buildMinimalChildEnv(this.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let nextId = 1;
    const pending = new Map<number, PendingRpc>();
    let accumulated = '';
    let stderrBuf = '';

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    const rl = readline.createInterface({ input: child.stdout });

    const failAll = (err: Error) => {
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pending.clear();
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!;
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as { message?: string };
          waiter.reject(new Error(errObj.message ?? 'ACP JSON-RPC error'));
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }

      if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
        const params = msg.params as {
          delta?: string;
          text?: string;
          update?: { content?: { text?: string }; text?: string };
        };
        const delta =
          params.delta ?? params.text ?? params.update?.content?.text ?? params.update?.text ?? '';
        if (delta) {
          accumulated += delta;
          options.onDelta?.(delta);
        }
      }
    });

    child.on('error', (err) => {
      failAll(new Error(sanitizeErrorMessage(err)));
    });
    child.on('exit', (code) => {
      if (pending.size > 0) {
        failAll(
          new Error(
            sanitizeErrorMessage(
              `ACP process exited prematurely (code=${code ?? 'null'}): ${stderrBuf.trim()}`,
            ),
          ),
        );
      }
    });

    const callRpc = (method: string, params?: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`ACP RPC "${method}" timed out after ${this.timeoutMs}ms`));
        }, this.timeoutMs);
        pending.set(id, { resolve, reject, timer });
        const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        child.stdin.write(frame);
      });

    try {
      await callRpc('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'qbotdraw-bridge', version: '0.1.0' },
      });

      const sessionRes = (await callRpc('session/new', {
        cwd: this.cwd ?? process.cwd(),
      })) as { sessionId?: string } | undefined;

      const sessionId = sessionRes?.sessionId ?? 'acp-session-1';
      const promptRes = (await callRpc('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: options.prompt }],
      })) as { text?: string; output?: string } | undefined;

      const finalText = accumulated || promptRes?.text || promptRes?.output || '';
      if (!accumulated && finalText) {
        options.onDelta?.(finalText);
      }
      return { text: finalText, sessionId };
    } finally {
      rl.close();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    }
  }
}
