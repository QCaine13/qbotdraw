import { CustomLibraryEntry, CustomLibraryEntrySchema } from '@qbotdraw/protocol';

/** Bridge route serving the themed HITL `<mxlibrary>` (public, read-only, CORS `*`). */
export const DEFAULT_HITL_LIBRARY_PATH = '/api/libraries/hitl.xml';

/** Validated subset of the Bridge `GET /api/config` response used by the workbench. */
export interface WorkbenchBridgeConfig {
  nativeDrawioAvailable: boolean;
  drawioEmbedUrl?: string;
  activeTheme?: string;
  hitlLibraryUrl: string;
  customLibraries: CustomLibraryEntry[];
}

/**
 * Validates an untrusted `/api/config` JSON body. Unknown fields are ignored and
 * malformed custom library entries are dropped (each one is checked with the
 * protocol `CustomLibraryEntrySchema`).
 */
export function parseWorkbenchBridgeConfig(raw: unknown): WorkbenchBridgeConfig {
  const body = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const nonEmpty = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
  const customLibraries = Array.isArray(body.customLibraries)
    ? body.customLibraries.flatMap((entry) => {
        const parsed = CustomLibraryEntrySchema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const drawioEmbedUrl = nonEmpty(body.drawioEmbedUrl);
  const activeTheme = nonEmpty(body.activeTheme);
  return {
    nativeDrawioAvailable: body.nativeDrawioAvailable === true,
    ...(drawioEmbedUrl ? { drawioEmbedUrl } : {}),
    ...(activeTheme ? { activeTheme } : {}),
    hitlLibraryUrl: nonEmpty(body.hitlLibraryUrl) ?? DEFAULT_HITL_LIBRARY_PATH,
    customLibraries,
  };
}

/** `urlOrPath` values of the enabled custom libraries, in settings order. */
export function enabledLibraryPaths(entries: readonly CustomLibraryEntry[]): string[] {
  return entries.filter((entry) => entry.enabled && entry.urlOrPath.trim()).map((entry) => entry.urlOrPath);
}

/** Bridge-relative path prefixes the Bridge actually serves (HTTP API + self-hosted Draw.io). */
const BRIDGE_SERVED_PREFIXES = ['/api/', '/drawio/'];

/**
 * Resolves a library URL or Bridge-relative path to an absolute http(s) URL.
 * Absolute URLs are required because the Draw.io iframe (e.g.
 * `embed.diagrams.net`) would otherwise resolve `/api/...` against its own origin.
 *
 * Only absolute http(s) URLs and Bridge-served paths (`/api/...`, `/drawio/...`)
 * are accepted. Local filesystem entries (`~/lib.xml`, `/Users/...`, `file:`)
 * return `null`: no Bridge route serves them, and forwarding them would leak
 * private paths into a possibly third-party Draw.io iframe.
 */
export function resolveLibraryUrl(urlOrPath: string, bridgeHttpUrl: string): string | null {
  const trimmed = urlOrPath.trim();
  if (!trimmed) return null;
  try {
    if (/^https?:\/\//i.test(trimmed)) return new URL(trimmed).toString();
    if (!BRIDGE_SERVED_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return null;
    const url = new URL(trimmed, `${bridgeHttpUrl.replace(/\/+$/, '')}/`);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Full ordered, de-duplicated list of Draw.io custom libraries to load: the
 * Bridge HITL library first, then every enabled custom library.
 */
export function resolveDrawioLibraryUrls(params: {
  bridgeHttpUrl: string;
  hitlLibraryUrl?: string | null;
  customLibraryPaths?: readonly string[];
}): string[] {
  const candidates = [
    params.hitlLibraryUrl === null ? undefined : (params.hitlLibraryUrl ?? DEFAULT_HITL_LIBRARY_PATH),
    ...(params.customLibraryPaths ?? []),
  ];
  const resolved: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const url = resolveLibraryUrl(candidate, params.bridgeHttpUrl);
    if (url && !resolved.includes(url)) resolved.push(url);
  }
  return resolved;
}
