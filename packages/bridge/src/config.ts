import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRIDGE_VERSION = '0.1.0' as const;
export const DEFAULT_HOST = '127.0.0.1' as const;
export const DEFAULT_PORT = 17734 as const;
/** How long `export_canvas_image` waits for a Draw.io frontend before falling back. */
export const DEFAULT_EXPORT_TIMEOUT_MS = 5000 as const;

export interface BridgeConfig {
  host: string;
  port: number;
  bridgeToken?: string;
  mcpBearerToken?: string;
  filePath?: string;
  pluginDistDir: string;
  drawioWebDir?: string;
  drawioCli?: string;
  /** Total budget (ms) for a live `canvas.export` round-trip to a Draw.io frontend. */
  exportTimeoutMs: number;
}

export interface BridgeConfigOverrides {
  host?: string;
  port?: number;
  bridgeToken?: string;
  mcpBearerToken?: string;
  filePath?: string;
  pluginDistDir?: string;
  drawioWebDir?: string;
  drawioCli?: string;
  exportTimeoutMs?: number;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLUGIN_DIST_DIR = path.resolve(THIS_DIR, '../../plugin/dist');

function cleanEnvValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveDefaultDrawioWebDir(homeDir = os.homedir()): string | undefined {
  if (!homeDir) return undefined;
  const candidates = [
    path.join(homeDir, '.qbotdraw', 'drawio-webapp', 'src', 'main', 'webapp'),
    path.join(homeDir, '.qbotdraw', 'drawio-webapp'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return undefined;
}

export function loadBridgeConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: BridgeConfigOverrides = {},
): BridgeConfig {
  const host = overrides.host ?? cleanEnvValue(env.QBOTDRAW_HOST) ?? DEFAULT_HOST;

  let port: number = DEFAULT_PORT;
  if (overrides.port !== undefined) {
    port = overrides.port;
  } else {
    const rawPort = cleanEnvValue(env.QBOTDRAW_PORT);
    if (rawPort !== undefined) {
      const parsed = Number(rawPort);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        port = parsed;
      }
    }
  }

  let exportTimeoutMs: number = DEFAULT_EXPORT_TIMEOUT_MS;
  if (overrides.exportTimeoutMs !== undefined) {
    exportTimeoutMs = overrides.exportTimeoutMs;
  } else {
    const rawTimeout = cleanEnvValue(env.QBOTDRAW_EXPORT_TIMEOUT_MS);
    if (rawTimeout !== undefined) {
      const parsed = Number(rawTimeout);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 60000) {
        exportTimeoutMs = parsed;
      }
    }
  }

  return {
    host,
    port,
    exportTimeoutMs,
    bridgeToken: overrides.bridgeToken ?? cleanEnvValue(env.QBOTDRAW_BRIDGE_TOKEN),
    mcpBearerToken:
      overrides.mcpBearerToken ??
      cleanEnvValue(env.QBOTDRAW_MCP_BEARER_TOKEN) ??
      cleanEnvValue(env.QBOTDRAW_MCP_TOKEN),
    filePath: overrides.filePath ?? cleanEnvValue(env.QBOTDRAW_FILE),
    pluginDistDir:
      overrides.pluginDistDir ??
      cleanEnvValue(env.QBOTDRAW_PLUGIN_DIST_DIR) ??
      DEFAULT_PLUGIN_DIST_DIR,
    drawioWebDir:
      overrides.drawioWebDir ??
      cleanEnvValue(env.QBOTDRAW_DRAWIO_WEB_DIR) ??
      resolveDefaultDrawioWebDir(env.HOME ?? os.homedir()),
    drawioCli: overrides.drawioCli ?? cleanEnvValue(env.QBOTDRAW_DRAWIO_CLI),
  };
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function redactSecrets(input: string, secrets: Iterable<string> = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  // Redact Bearer tokens and common API key patterns defensively
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]');
  out = out.replace(/(x-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]');
  out = out.replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  return out;
}

export function sanitizeErrorMessage(err: unknown, secrets: Iterable<string> = []): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw, secrets);
}
