import {
  FrontendMode,
  HelloParamsSchema,
  makeRpcError,
  makeRpcNotification,
  makeRpcRequest,
  makeRpcResult,
  PROTOCOL_VERSION,
  RPC_METHODS,
  RpcId,
  WelcomeResult,
  WelcomeResultSchema,
  WsMessageSchema,
} from '@qbotdraw/protocol';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

/**
 * Minimal WebSocket interface compatible with browser WebSocket and test mocks.
 */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface BridgeWsClientOptions {
  url: string;
  clientId: string;
  frontendMode: FrontendMode;
  /** Optional bearer/session token sent only during `session.hello`; never logged. */
  token?: string;
  docId?: string;
  docTitle?: string;
  autoReconnect?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  requestTimeoutMs?: number;
  createWebSocket?: WebSocketFactory;
}

export type NotificationHandler = (method: string, params: unknown) => void;
export type InboundRequestHandler = (method: string, params: unknown) => Promise<unknown> | unknown;
export type StatusChangeHandler = (status: ConnectionStatus, detail?: string) => void;
export type WelcomeHandler = (welcome: WelcomeResult) => void;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

/**
 * Typed JSON-RPC 2.0 WebSocket client shared by both the Local Embed Workbench
 * and the Self-Hosted Draw.io `Draw.loadPlugin` bundle.
 */
export class BridgeWsClient {
  private readonly options: Required<
    Pick<
      BridgeWsClientOptions,
      'url' | 'clientId' | 'frontendMode' | 'autoReconnect' | 'reconnectBaseMs' | 'reconnectMaxMs' | 'requestTimeoutMs'
    >
  > &
    Pick<BridgeWsClientOptions, 'token' | 'docId' | 'docTitle' | 'createWebSocket'>;

  private ws: WebSocketLike | null = null;
  private status: ConnectionStatus = 'disconnected';
  private nextId = 1;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manualClose = false;
  private welcome: WelcomeResult | null = null;

  private readonly pending = new Map<RpcId, PendingRequest>();
  private readonly notificationHandlers = new Set<NotificationHandler>();
  private readonly statusHandlers = new Set<StatusChangeHandler>();
  private readonly welcomeHandlers = new Set<WelcomeHandler>();
  private inboundRequestHandler: InboundRequestHandler | null = null;

  constructor(options: BridgeWsClientOptions) {
    this.options = {
      url: options.url,
      clientId: options.clientId,
      frontendMode: options.frontendMode,
      token: options.token,
      docId: options.docId,
      docTitle: options.docTitle,
      autoReconnect: options.autoReconnect ?? true,
      reconnectBaseMs: options.reconnectBaseMs ?? 1000,
      reconnectMaxMs: options.reconnectMaxMs ?? 15000,
      requestTimeoutMs: options.requestTimeoutMs ?? 30000,
      createWebSocket: options.createWebSocket,
    };
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  getWelcome(): WelcomeResult | null {
    return this.welcome;
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WS_READY_STATE.OPEN;
  }

  onStatusChange(handler: StatusChangeHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onWelcome(handler: WelcomeHandler): () => void {
    this.welcomeHandlers.add(handler);
    return () => this.welcomeHandlers.delete(handler);
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  setRequestHandler(handler: InboundRequestHandler | null): void {
    this.inboundRequestHandler = handler;
  }

  connect(): void {
    this.manualClose = false;
    this.clearReconnectTimer();

    if (this.ws && (this.ws.readyState === WS_READY_STATE.OPEN || this.ws.readyState === WS_READY_STATE.CONNECTING)) {
      return;
    }

    this.setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

    let socket: WebSocketLike;
    try {
      const factory =
        this.options.createWebSocket ??
        ((url: string) => {
          if (typeof WebSocket === 'undefined') {
            throw new Error('Global WebSocket is unavailable in this environment');
          }
          return new WebSocket(url) as unknown as WebSocketLike;
        });
      socket = factory(this.options.url);
    } catch (err) {
      this.setStatus('disconnected', err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      this.reconnectAttempts = 0;
      void this.performHandshake();
    };

    socket.onmessage = (event) => {
      void this.handleRawMessage(event.data);
    };

    socket.onerror = () => {
      // Browser WebSocket emits close right after error; avoid noisy logging.
    };

    socket.onclose = () => {
      const wasCurrent = this.ws === socket;
      if (wasCurrent) {
        this.ws = null;
      }
      this.rejectAllPending(new Error('WebSocket connection closed'));
      if (!this.manualClose) {
        this.setStatus(this.options.autoReconnect ? 'reconnecting' : 'disconnected');
        this.scheduleReconnect();
      } else {
        this.setStatus('disconnected');
      }
    };
  }

  disconnect(): void {
    this.manualClose = true;
    this.clearReconnectTimer();
    this.rejectAllPending(new Error('Client disconnected'));
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(1000, 'client_disconnect');
      } catch {
        // Ignore close errors
      }
    }
    this.setStatus('disconnected');
  }

  request<TResult = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = this.options.requestTimeoutMs,
  ): Promise<TResult> {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE.OPEN) {
      return Promise.reject(new Error(`Cannot call RPC "${method}": WebSocket is not open`));
    }

    const id = this.nextId++;
    const envelope = makeRpcRequest(id, method, params);

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      });

      try {
        this.ws!.send(JSON.stringify(envelope));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE.OPEN) {
      return false;
    }
    const envelope = makeRpcNotification(method, params);
    try {
      this.ws.send(JSON.stringify(envelope));
      return true;
    } catch {
      return false;
    }
  }

  private async performHandshake(): Promise<void> {
    const helloParams = HelloParamsSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      clientId: this.options.clientId,
      frontendMode: this.options.frontendMode,
      ...(this.options.token ? { token: this.options.token } : {}),
      ...(this.options.docId ? { docId: this.options.docId } : {}),
      ...(this.options.docTitle ? { docTitle: this.options.docTitle } : {}),
    });

    try {
      const rawWelcome = await this.request<unknown>(RPC_METHODS.HELLO, helloParams, 10000);
      const parsed = WelcomeResultSchema.safeParse(rawWelcome);
      if (parsed.success) {
        this.welcome = parsed.data;
        this.setStatus('connected');
        for (const handler of this.welcomeHandlers) {
          handler(parsed.data);
        }
      } else {
        // Still mark connected if server acknowledged hello with a compatible shape
        this.setStatus('connected');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If bridge doesn't require hello or failed, reflect error status cleanly
      this.setStatus('disconnected', msg);
      if (this.ws && this.ws.readyState === WS_READY_STATE.OPEN) {
        try {
          this.ws.close(4001, 'handshake_failed');
        } catch {
          // ignore
        }
      }
    }
  }

  private async handleRawMessage(raw: unknown): Promise<void> {
    if (typeof raw !== 'string') return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }

    const parsed = WsMessageSchema.safeParse(json);
    if (!parsed.success) return;

    const msg = parsed.data;

    // 1. Response to an outbound request
    if ('id' in msg && !('method' in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message) as Error & { code?: number; data?: unknown };
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Inbound request from Bridge -> Plugin (expects JSON-RPC response)
    if ('id' in msg && 'method' in msg) {
      if (!this.inboundRequestHandler) {
        this.sendRaw(makeRpcError(msg.id, -32601, `Method not handled: ${msg.method}`));
        return;
      }
      try {
        const result = await this.inboundRequestHandler(msg.method, msg.params);
        this.sendRaw(makeRpcResult(msg.id, result ?? { ok: true }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.sendRaw(makeRpcError(msg.id, -32000, message));
      }
      return;
    }

    // 3. Inbound notification from Bridge -> Plugin
    if ('method' in msg) {
      for (const handler of this.notificationHandlers) {
        handler(msg.method, msg.params);
      }
    }
  }

  private sendRaw(payload: unknown): void {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send failure during teardown
    }
  }

  private setStatus(next: ConnectionStatus, detail?: string): void {
    if (this.status === next && detail === undefined) return;
    this.status = next;
    for (const handler of this.statusHandlers) {
      handler(next, detail);
    }
  }

  private scheduleReconnect(): void {
    if (!this.options.autoReconnect || this.manualClose) return;
    this.clearReconnectTimer();
    const delay = Math.min(
      this.options.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempts, 5),
      this.options.reconnectMaxMs,
    );
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}
