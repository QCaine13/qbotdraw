#!/usr/bin/env node
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { CanvasStore } from './canvas-store.js';
import { DEFAULT_HOST, DEFAULT_PORT, sanitizeErrorMessage } from './config.js';
import { McpServerHandler } from './mcp.js';

export interface McpStdioOptions {
  filePath?: string;
  bridgeUrl?: string;
  bearerToken?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

export function parseMcpStdioArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): { filePath?: string; bridgeUrl?: string; bearerToken?: string } {
  let filePath = env.QBOTDRAW_FILE?.trim() || undefined;
  let bridgeUrl = env.QBOTDRAW_BRIDGE_URL?.trim() || undefined;
  const bearerToken =
    env.QBOTDRAW_MCP_BEARER_TOKEN?.trim() || env.QBOTDRAW_MCP_TOKEN?.trim() || undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file' && argv[i + 1]) {
      filePath = argv[++i];
    } else if (arg === '--bridge-url' && argv[i + 1]) {
      bridgeUrl = argv[++i];
    }
  }

  return { filePath, bridgeUrl, bearerToken };
}

export async function runMcpStdio(options: McpStdioOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const fetchImpl = options.fetchImpl ?? fetch;
  const secrets = options.bearerToken ? [options.bearerToken] : [];

  const standaloneHandler = options.filePath
    ? new McpServerHandler({
        store: new CanvasStore({ filePath: options.filePath }),
      })
    : undefined;

  const targetBridgeUrl =
    options.bridgeUrl ?? `http://${DEFAULT_HOST}:${DEFAULT_PORT}/mcp`;
  let sessionId: string | undefined;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  const writeLine = (payload: unknown) => {
    output.write(`${JSON.stringify(payload)}\n`);
  };

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      writeLine({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      continue;
    }

    if (standaloneHandler) {
      const out = await standaloneHandler.handleJsonRpcMessage(msg);
      if (out.response) {
        writeLine(out.response);
      }
      continue;
    }

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
      };
      if (options.bearerToken) {
        headers.authorization = `Bearer ${options.bearerToken}`;
      }
      if (sessionId) {
        headers['mcp-session-id'] = sessionId;
      }

      const res = await fetchImpl(targetBridgeUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(msg),
      });

      const returnedSession = res.headers.get('mcp-session-id');
      if (returnedSession) sessionId = returnedSession;

      if (res.status === 202 || res.status === 204) {
        continue;
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const reqId =
          msg && typeof msg === 'object' && 'id' in msg
            ? (msg as { id?: string | number | null }).id ?? null
            : null;
        if (reqId !== null) {
          writeLine({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32000,
              message: sanitizeErrorMessage(
                `Bridge MCP HTTP ${res.status}: ${errBody.slice(0, 200)}`,
                secrets,
              ),
            },
          });
        }
        continue;
      }

      const bodyText = await res.text();
      if (bodyText.trim()) {
        output.write(`${bodyText.trim()}\n`);
      }
    } catch (err) {
      const reqId =
        msg && typeof msg === 'object' && 'id' in msg
          ? (msg as { id?: string | number | null }).id ?? null
          : null;
      if (reqId !== null) {
        writeLine({
          jsonrpc: '2.0',
          id: reqId,
          error: {
            code: -32000,
            message: sanitizeErrorMessage(err, secrets),
          },
        });
      }
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const parsed = parseMcpStdioArgs(process.argv.slice(2));
  runMcpStdio(parsed).catch((err) => {
    process.stderr.write(`qbotdraw-mcp fatal: ${sanitizeErrorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
