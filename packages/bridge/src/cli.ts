#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { BRIDGE_VERSION, DEFAULT_HOST, DEFAULT_PORT, sanitizeErrorMessage } from './config.js';
import { createBridgeServer } from './server.js';

export interface ParsedCliArgs {
  host?: string;
  port?: number;
  filePath?: string;
  help: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const result: ParsedCliArgs = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${argv[i]}`);
      }
      result.port = parsed;
    } else if (arg === '--host' && argv[i + 1]) {
      result.host = argv[++i];
    } else if ((arg === '--file' || arg === '-f') && argv[i + 1]) {
      result.filePath = argv[++i];
    }
  }
  return result;
}

function printHelp(): void {
  process.stdout.write(`qbotdraw-bridge v${BRIDGE_VERSION}

Usage:
  qbotdraw-bridge [options]

Options:
  --host <ip>        Bind address (default: ${DEFAULT_HOST}; never 0.0.0.0 unless explicit)
  --port, -p <port>  Port number (default: ${DEFAULT_PORT})
  --file, -f <path>  Optional .drawio file to load, watch, and persist patches to
  --help, -h         Show this help message

Environment:
  Local CLI overrides: QBOTDRAW_CLAUDE_BIN, QBOTDRAW_AGY_BIN, QBOTDRAW_BAILIAN_BIN, QBOTDRAW_CODEX_BIN,
                       QBOTDRAW_KIMI_BIN, QBOTDRAW_GEMINI_BIN, QBOTDRAW_OPENCODE_BIN, QBOTDRAW_GROK_BIN,
                       QBOTDRAW_PI_BIN
  Pi direct models:    QBOTDRAW_PI_MODELS=provider/model,... (e.g. deepseek/deepseek-chat,zhipuai/glm-4.6)
  Bridge & Server:     QBOTDRAW_HOST, QBOTDRAW_PORT, QBOTDRAW_BRIDGE_TOKEN, QBOTDRAW_MCP_BEARER_TOKEN
  Optional API keys:   OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, KIMI_API_KEY, GLM_API_KEY
  qbot & ACP:          QBOT_URL, QBOT_TOKEN, QBOT_DEVICE_ID, QBOTDRAW_ACP_CMD
`);
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const bridge = createBridgeServer({
    config: {
      host: args.host,
      port: args.port,
      filePath: args.filePath,
    },
  });

  const addr = await bridge.start();
  const providers = bridge.getProviders();
  const localClis = providers
    .filter((p) => p.provider === 'cli')
    .map((p) => `${p.vendor ?? p.id}=${p.available ? 'on' : 'off'}`)
    .join(', ');
  const otherProviders = providers
    .filter((p) => p.provider !== 'cli')
    .map((p) => `${p.vendor ?? p.id}=${p.available ? 'on' : 'off'}`)
    .join(', ');

  process.stdout.write(
    [
      `qbotdraw-bridge v${BRIDGE_VERSION} listening on ${addr.url}`,
      `  Workbench:  ${addr.url}/`,
      `  WebSocket:  ${addr.wsUrl}`,
      `  MCP HTTP:   ${addr.mcpUrl}`,
      `  Plugin JS:  ${addr.url}/plugin/qbotdraw-plugin.js`,
      ...(bridge.store.getFilePath() ? [`  File sync:  ${bridge.store.getFilePath()}`] : []),
      `  Local CLIs: ${localClis}`,
      `  Other:      ${otherProviders}`,
      '',
    ].join('\n'),
  );

  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    shutdown().catch(() => process.exit(1));
  });
  process.once('SIGTERM', () => {
    shutdown().catch(() => process.exit(1));
  });
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`qbotdraw-bridge failed: ${sanitizeErrorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
