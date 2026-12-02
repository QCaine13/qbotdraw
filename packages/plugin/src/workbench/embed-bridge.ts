import {
  createEmptyMxFileXml,
  EmbedPluginMessage,
  EmbedPluginMessageSchema,
} from '@qbotdraw/protocol';
import {
  DEFAULT_EXPORT_BACKGROUND,
  PageExportObservation,
} from '../shared/export-helpers.js';

export const DEFAULT_DRAWIO_EMBED_URL =
  'https://embed.diagrams.net/?embed=1&proto=json&spin=1&ui=min&libraries=1&configure=1&lang=zh';

export type EmbedHostPhase = 'booting' | 'configured' | 'ready' | 'offline_fallback' | 'exited';

export interface PostMessageTarget {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface WindowMessageBus {
  addEventListener(type: 'message', listener: (ev: { data: unknown; origin?: string; source?: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (ev: { data: unknown; origin?: string; source?: unknown }) => void): void;
}

export interface DrawioEmbedEvent {
  event: string;
  xml?: string;
  data?: string;
  format?: string;
  modified?: boolean;
  exit?: boolean;
  message?: unknown;
  [key: string]: unknown;
}

export interface EmbedBridgeCallbacks {
  onReady?: () => void;
  onXmlChanged?: (xml: string, source: 'autosave' | 'save') => void;
  onExport?: (dataUrl: string, format: string) => void;
  onExit?: (modified: boolean) => void;
  onPluginMessage?: (message: EmbedPluginMessage) => void;
  onPhaseChange?: (phase: EmbedHostPhase, reason?: string) => void;
}

export interface EmbedBridgeOptions {
  /** Initial XML loaded into Draw.io once `init` arrives. */
  initialXml?: string;
  /** Target origin for iframe postMessage (defaults to '*' for embed.diagrams.net compatibility). */
  targetOrigin?: string;
  /** Allowed origins for inbound events. Omitted uses safe browser/Draw.io defaults; explicit [] accepts any origin. */
  allowedOrigins?: string[];
  /** Draw.io custom XML libraries loaded by the configure action. */
  customLibraryUrls?: string[];
  /** Timeout (ms) waiting for Draw.io `init` before falling back to offline/demo canvas. 0 disables timeout. */
  loadTimeoutMs?: number;
  /** Optional Draw.io `configure` payload merged with defaults. */
  configurePayload?: Record<string, unknown>;
  /** Message bus abstraction (defaults to global `window`). */
  windowBus?: WindowMessageBus;
  /** Function returning the iframe's contentWindow. */
  getIframeWindow: () => PostMessageTarget | null | undefined;
  callbacks?: EmbedBridgeCallbacks;
}

interface PendingExport {
  resolve: (dataUrl: string, payload: DrawioEmbedEvent) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  format: string;
  /** Correlation token echoed back by Draw.io in `payload.message` (page exports only). */
  exportId?: string;
}

export interface PageExportOptions {
  /** Background used when the page declares none (default white). */
  background?: string;
  timeoutMs?: number;
}

/** Key Draw.io echoes back inside `message`, used to pair an export reply with its request. */
const EXPORT_ID_KEY = 'qbotdrawExportId';

function getDefaultAllowedOrigins(targetOrigin: string): string[] {
  const origins = [
    ...(typeof window !== 'undefined' && window.location?.origin
      ? [window.location.origin]
      : []),
    'https://embed.diagrams.net',
    'https://app.diagrams.net',
  ];
  if (targetOrigin && targetOrigin !== '*') origins.push(targetOrigin);
  return Array.from(new Set(origins));
}

export function extractXmlFromExportPayload(payload: DrawioEmbedEvent): string | null {
  const tryDecode = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('<')) return trimmed;
    const b64Match = /^data:[^;]*;base64,(.+)$/i.exec(trimmed);
    const b64 = b64Match?.[1];
    if (!b64) return null;
    try {
      let decoded = '';
      if (typeof atob === 'function') {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) {
          bytes[i] = bin.charCodeAt(i);
        }
        decoded =
          typeof TextDecoder !== 'undefined'
            ? new TextDecoder('utf-8').decode(bytes)
            : bin;
      } else {
        const nodeBuffer = (
          globalThis as { Buffer?: { from(input: string, enc: string): { toString(enc: string): string } } }
        ).Buffer;
        if (nodeBuffer) {
          decoded = nodeBuffer.from(b64, 'base64').toString('utf8');
        }
      }
      const cleaned = decoded.trim();
      return cleaned.startsWith('<') ? cleaned : null;
    } catch {
      return null;
    }
  };

  return tryDecode(payload.xml) ?? tryDecode(payload.data);
}

/**
 * Draw.io Embed `postMessage` state machine (`proto=json` string frames) +
 * non-string JS object channel (`qbotdraw:*` per Draw.io `#5837`) for
 * self-hosted `Draw.loadPlugin` iframes.
 */
export class EmbedBridgeController {
  private readonly targetOrigin: string;
  private readonly allowedOrigins: Set<string>;
  private readonly loadTimeoutMs: number;
  private readonly configurePayload: Record<string, unknown>;
  private customLibraryUrls: string[];
  private readonly windowBus: WindowMessageBus | null;
  private readonly getIframeWindow: () => PostMessageTarget | null | undefined;
  private readonly callbacks: EmbedBridgeCallbacks;

  private phase: EmbedHostPhase = 'booting';
  private currentXml: string;
  private pendingXmlToLoad: string | null = null;
  private lastLoadedXml: string | null = null;
  private nativePluginDetected = false;
  private loadTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingExports: PendingExport[] = [];
  private nextExportId = 1;
  private attached = false;

  private readonly boundOnMessage: (ev: { data: unknown; origin?: string; source?: unknown }) => void;

  constructor(options: EmbedBridgeOptions) {
    this.currentXml = options.initialXml ?? createEmptyMxFileXml();
    this.targetOrigin = options.targetOrigin ?? '*';
    this.allowedOrigins = new Set(
      options.allowedOrigins ?? getDefaultAllowedOrigins(this.targetOrigin),
    );
    this.loadTimeoutMs = options.loadTimeoutMs ?? 12000;
    this.customLibraryUrls = [...(options.customLibraryUrls ?? [])];
    this.configurePayload = {
      compressXml: false,
      defaultEdgeLength: 60,
      ...(options.configurePayload ?? {}),
    };
    if (this.customLibraryUrls.length > 0) this.syncCustomLibraryConfiguration();
    this.windowBus =
      options.windowBus ??
      (typeof window !== 'undefined' ? (window as unknown as WindowMessageBus) : null);
    this.getIframeWindow = options.getIframeWindow;
    this.callbacks = options.callbacks ?? {};
    this.boundOnMessage = (ev) => this.handleMessageEvent(ev);
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.windowBus?.addEventListener('message', this.boundOnMessage);
    this.startLoadTimeout();
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.windowBus?.removeEventListener('message', this.boundOnMessage);
    this.clearLoadTimeout();
    for (const pending of this.pendingExports) {
      clearTimeout(pending.timer);
      pending.reject(new Error('EmbedBridge detached before export completed'));
    }
    this.pendingExports = [];
  }

  getPhase(): EmbedHostPhase {
    return this.phase;
  }

  isReady(): boolean {
    return this.phase === 'ready';
  }

  isOfflineFallback(): boolean {
    return this.phase === 'offline_fallback';
  }

  hasNativePlugin(): boolean {
    return this.nativePluginDetected;
  }

  getCurrentXml(): string {
    return this.currentXml;
  }

  setCustomLibraryUrls(urls: string[]): void {
    this.customLibraryUrls = [...urls];
    this.syncCustomLibraryConfiguration();
  }

  /**
   * Switches into offline/demo fallback mode manually or when iframe fails to load.
   */
  enterOfflineFallback(reason = 'Draw.io 嵌入画布不可用'): void {
    this.clearLoadTimeout();
    this.setPhase('offline_fallback', reason);
  }

  /**
   * Exits offline fallback mode and restarts boot timer for live iframe.
   */
  retryLiveEmbed(): void {
    this.setPhase('booting');
    this.startLoadTimeout();
  }

  /**
   * Loads XML into the Draw.io iframe (or queues it until `init` arrives).
   * In offline fallback mode, updates internal XML immediately.
   */
  loadXml(xml: string, options: { autosave?: boolean; readOnly?: boolean } = {}): boolean {
    this.currentXml = xml;
    if (this.phase === 'offline_fallback') {
      return true;
    }
    if (this.phase !== 'ready' && this.phase !== 'configured') {
      this.pendingXmlToLoad = xml;
      return false;
    }

    this.lastLoadedXml = xml;
    return this.postDrawioAction({
      action: 'load',
      xml,
      autosave: options.autosave === false ? 0 : 1,
      ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    });
  }

  /**
   * Merges XML into the live Draw.io iframe (`action: 'merge'`).
   */
  mergeXml(xml: string): boolean {
    this.currentXml = xml;
    if (this.phase === 'offline_fallback') {
      return true;
    }
    if (this.phase !== 'ready') {
      this.pendingXmlToLoad = xml;
      return false;
    }
    return this.postDrawioAction({
      action: 'merge',
      xml,
    });
  }

  /**
   * Requests a PNG or SVG export from Draw.io for multimodal AI context.
   */
  requestExport(format: 'png' | 'svg' = 'png', timeoutMs = 10000): Promise<string> {
    if (this.phase === 'offline_fallback') {
      return Promise.reject(new Error('Export unavailable in offline fallback mode'));
    }
    if (this.phase !== 'ready') {
      return Promise.reject(new Error('Draw.io editor is not ready yet'));
    }

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExports = this.pendingExports.filter((p) => p.timer !== timer);
        reject(new Error(`Draw.io export (${format}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingExports.push({ resolve, reject, timer, format });

      const sent = this.postDrawioAction({
        action: 'export',
        format,
        xml: this.currentXml,
        spinKey: 'exporting',
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingExports = this.pendingExports.filter((p) => p.timer !== timer);
        reject(new Error('Draw.io iframe contentWindow is unavailable'));
      }
    });
  }

  /**
   * Renders ONE page with the real Draw.io engine for the Bridge (`canvas.export`).
   *
   * Unlike `requestExport`, this sends no `xml` (which would make Draw.io reload the
   * file) and no spinner, names the page via `pageId`, and resolves with Draw.io's own
   * file XML and selected page index so the caller can confirm which page was rendered:
   * PNG honours `pageId` (falling back to the active page when the id is unknown),
   * while SVG is always rendered from the active page.
   */
  requestPageExport(
    format: 'png' | 'svg',
    pageId: string,
    options: PageExportOptions = {},
  ): Promise<PageExportObservation> {
    if (this.phase === 'offline_fallback') {
      return Promise.reject(new Error('Export unavailable in offline fallback mode'));
    }
    if (this.phase !== 'ready') {
      return Promise.reject(new Error('Draw.io editor is not ready yet'));
    }
    const timeoutMs = options.timeoutMs ?? 10000;
    const background = options.background ?? DEFAULT_EXPORT_BACKGROUND;
    const exportId = `page-export-${this.nextExportId++}`;

    return new Promise<PageExportObservation>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExports = this.pendingExports.filter((p) => p.timer !== timer);
        reject(new Error(`Draw.io export (${format}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingExports.push({
        resolve: (data, payload) =>
          resolve({
            data,
            format: typeof payload.format === 'string' ? payload.format : format,
            ...(typeof payload.xml === 'string' ? { xml: payload.xml } : {}),
            ...(typeof payload.currentPage === 'number'
              ? { currentPageIndex: payload.currentPage }
              : {}),
            ...(typeof payload.scale === 'number' ? { viewScale: payload.scale } : {}),
          }),
        reject,
        timer,
        format,
        exportId,
      });

      const sent = this.postDrawioAction({
        action: 'export',
        format,
        pageId,
        background,
        scale: 1,
        border: 8,
        ...(format === 'png' ? { transparent: false } : { theme: 'light', embedImages: true }),
        [EXPORT_ID_KEY]: exportId,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingExports = this.pendingExports.filter((p) => p.timer !== timer);
        reject(new Error('Draw.io iframe contentWindow is unavailable'));
      }
    });
  }

  /**
   * Silently requests the live in-memory XML from the Draw.io iframe (capturing
   * any pending inline text edits before Draw.io's autosave timer fires).
   */
  requestCurrentXml(timeoutMs = 1500): Promise<string | null> {
    if (this.phase !== 'ready') {
      return Promise.resolve(null);
    }

    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingExports = this.pendingExports.filter((p) => p.timer !== timer);
        resolve(null);
      }, timeoutMs);

      this.pendingExports.push({
        resolve: (xml) => resolve(xml || null),
        reject: () => resolve(null),
        timer,
        format: 'xml',
      });

      const sent = this.postDrawioAction({
        action: 'export',
        format: 'xml',
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingExports = this.pendingExports.filter((p) => p.timer !== timer);
        resolve(null);
      }
    });
  }

  /**
   * Sends a non-string JS object message (`qbotdraw:*`) to a self-hosted Draw.io
   * iframe running `Draw.loadPlugin` (Draw.io `#5837` pattern — never collides
   * with `proto=json` string frames).
   */
  sendPluginMessage(message: EmbedPluginMessage): boolean {
    const validated = EmbedPluginMessageSchema.parse(message);
    const target = this.getIframeWindow();
    if (!target) return false;
    target.postMessage(validated, this.targetOrigin);
    return true;
  }

  /**
   * Sends a status toast inside Draw.io embed UI.
   */
  showEditorStatus(message: string, modified = false): boolean {
    if (this.phase !== 'ready') return false;
    return this.postDrawioAction({
      action: 'status',
      message,
      modified,
    });
  }

  /**
   * Processes an incoming `window` `message` event (both Draw.io JSON strings
   * and self-hosted `Draw.loadPlugin` plain JS objects).
   */
  handleMessageEvent(ev: { data: unknown; origin?: string; source?: unknown }): void {
    if (
      this.allowedOrigins.size > 0 &&
      (!ev.origin || !this.allowedOrigins.has(ev.origin))
    ) {
      return;
    }

    // 1. Non-string JS object messages from self-hosted Draw.loadPlugin (`#5837`)
    if (typeof ev.data === 'object' && ev.data !== null) {
      const parsedPlugin = EmbedPluginMessageSchema.safeParse(ev.data);
      if (parsedPlugin.success) {
        if (parsedPlugin.data.type === 'qbotdraw:plugin_ready') {
          this.nativePluginDetected = true;
        }
        this.callbacks.onPluginMessage?.(parsedPlugin.data);
      }
      return;
    }

    // 2. Standard Draw.io Embed `proto=json` string messages
    if (typeof ev.data !== 'string' || ev.data.length === 0) return;

    let payload: DrawioEmbedEvent;
    try {
      const decoded = JSON.parse(ev.data);
      if (typeof decoded !== 'object' || decoded === null || typeof decoded.event !== 'string') {
        return;
      }
      payload = decoded as DrawioEmbedEvent;
    } catch {
      return;
    }

    switch (payload.event) {
      case 'configure': {
        this.clearLoadTimeout();
        this.setPhase('configured');
        this.postDrawioAction({
          action: 'configure',
          config: this.configurePayload,
        });
        break;
      }

      case 'init': {
        this.clearLoadTimeout();
        this.setPhase('ready');
        const xmlToLoad = this.pendingXmlToLoad ?? this.currentXml;
        this.pendingXmlToLoad = null;
        this.lastLoadedXml = xmlToLoad;
        this.postDrawioAction({
          action: 'load',
          xml: xmlToLoad,
          autosave: 1,
        });
        this.callbacks.onReady?.();
        break;
      }

      case 'autosave': {
        if (typeof payload.xml === 'string' && payload.xml.length > 0) {
          // Ignore redundant echo immediately matching the XML we just pushed
          if (payload.xml === this.lastLoadedXml) {
            this.lastLoadedXml = null;
            return;
          }
          this.lastLoadedXml = null;
          this.currentXml = payload.xml;
          this.callbacks.onXmlChanged?.(payload.xml, 'autosave');
        }
        break;
      }

      case 'save': {
        if (typeof payload.xml === 'string' && payload.xml.length > 0) {
          this.lastLoadedXml = null;
          this.currentXml = payload.xml;
          this.callbacks.onXmlChanged?.(payload.xml, 'save');
          this.showEditorStatus('已同步到 qbotdraw Bridge', false);
        }
        break;
      }

      case 'export': {
        const format = typeof payload.format === 'string' ? payload.format : 'png';
        let data = typeof payload.data === 'string' ? payload.data : '';
        if (format === 'xml') {
          const extracted = extractXmlFromExportPayload(payload);
          if (extracted) {
            data = extracted;
            this.currentXml = extracted;
          }
        }
        if (data) {
          this.callbacks.onExport?.(data, format);
        }
        // Page exports are paired by the token Draw.io echoes back; a reply whose
        // request already timed out is dropped instead of settling someone else's.
        const echoed =
          payload.message && typeof payload.message === 'object'
            ? (payload.message as Record<string, unknown>)[EXPORT_ID_KEY]
            : undefined;
        let idx: number;
        if (typeof echoed === 'string') {
          idx = this.pendingExports.findIndex((p) => p.exportId === echoed);
        } else {
          idx = this.pendingExports.findIndex((p) => !p.exportId && p.format === format);
          if (idx === -1) idx = this.pendingExports.findIndex((p) => !p.exportId);
        }
        const match = idx !== -1 ? this.pendingExports.splice(idx, 1)[0] : undefined;
        if (match) {
          clearTimeout(match.timer);
          if (data) {
            match.resolve(data, payload);
          } else {
            match.reject(new Error('Draw.io returned empty export payload'));
          }
        }
        break;
      }

      case 'exit': {
        this.setPhase('exited');
        this.callbacks.onExit?.(Boolean(payload.modified));
        break;
      }

      default:
        break;
    }
  }

  private syncCustomLibraryConfiguration(): void {
    if (this.customLibraryUrls.length === 0) {
      delete this.configurePayload.defaultCustomLibraries;
      delete this.configurePayload.customLibraries;
      return;
    }
    this.configurePayload.defaultCustomLibraries = [...this.customLibraryUrls];
    this.configurePayload.customLibraries = [...this.customLibraryUrls];
  }

  private postDrawioAction(actionObj: Record<string, unknown>): boolean {
    const target = this.getIframeWindow();
    if (!target) return false;
    target.postMessage(JSON.stringify(actionObj), this.targetOrigin);
    return true;
  }

  private setPhase(next: EmbedHostPhase, reason?: string): void {
    if (this.phase === next && reason === undefined) return;
    this.phase = next;
    this.callbacks.onPhaseChange?.(next, reason);
  }

  private startLoadTimeout(): void {
    this.clearLoadTimeout();
    if (this.loadTimeoutMs <= 0) return;
    this.loadTimer = setTimeout(() => {
      this.loadTimer = null;
      if (this.phase === 'booting') {
        this.enterOfflineFallback(
          `等待 Draw.io 画布超时（${this.loadTimeoutMs}ms），已切换到离线演示画布。`,
        );
      }
    }, this.loadTimeoutMs);
  }

  private clearLoadTimeout(): void {
    if (this.loadTimer !== null) {
      clearTimeout(this.loadTimer);
      this.loadTimer = null;
    }
  }
}
