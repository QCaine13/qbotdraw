import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyMxFileXml } from '@qbotdraw/protocol';
import {
  EmbedBridgeController,
  PostMessageTarget,
  WindowMessageBus,
} from '../src/workbench/embed-bridge.js';

function createMockBus(): WindowMessageBus & {
  emit: (data: unknown, origin?: string) => void;
} {
  const listeners = new Set<(ev: { data: unknown; origin?: string; source?: unknown }) => void>();
  return {
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
    emit(data: unknown, origin = 'https://embed.diagrams.net') {
      for (const fn of listeners) {
        fn({ data, origin });
      }
    },
  };
}

describe('EmbedBridgeController', () => {
  it('completes configure -> init -> load -> autosave -> remote patch reload -> export -> exit lifecycle', async () => {
    const bus = createMockBus();
    const sentMessages: unknown[] = [];
    const iframeWin: PostMessageTarget = {
      postMessage(message) {
        sentMessages.push(message);
      },
    };

    const initialXml = createEmptyMxFileXml('Arch V1', 'page-1');
    const onReady = vi.fn();
    const onXmlChanged = vi.fn();
    const onExit = vi.fn();

    const bridge = new EmbedBridgeController({
      initialXml,
      loadTimeoutMs: 0,
      windowBus: bus,
      getIframeWindow: () => iframeWin,
      callbacks: { onReady, onXmlChanged, onExit },
    });

    bridge.attach();
    expect(bridge.getPhase()).toBe('booting');

    // 1. Draw.io requests configure
    bus.emit(JSON.stringify({ event: 'configure' }));
    expect(bridge.getPhase()).toBe('configured');
    expect(JSON.parse(sentMessages[0] as string)).toEqual({
      action: 'configure',
      config: {
        compressXml: false,
        defaultEdgeLength: 60,
      },
    });

    // 2. Draw.io sends init -> controller immediately pushes load with initialXml
    bus.emit(JSON.stringify({ event: 'init' }));
    expect(bridge.getPhase()).toBe('ready');
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sentMessages[1] as string)).toEqual({
      action: 'load',
      xml: initialXml,
      autosave: 1,
    });

    // 3. Redundant autosave echoing the exact XML we just loaded is ignored
    bus.emit(JSON.stringify({ event: 'autosave', xml: initialXml }));
    expect(onXmlChanged).not.toHaveBeenCalled();

    // 4. Real user edit triggers autosave -> fires onXmlChanged
    const userEditedXml = initialXml.replace('Arch V1', 'Arch V1 Edited');
    bus.emit(JSON.stringify({ event: 'autosave', xml: userEditedXml }));
    expect(onXmlChanged).toHaveBeenCalledWith(userEditedXml, 'autosave');
    expect(bridge.getCurrentXml()).toBe(userEditedXml);

    // 5. Remote patch arrives from Bridge -> loadXml pushes updated XML into Draw.io
    const patchedXml = userEditedXml.replace('Arch V1 Edited', 'Arch V1 Patched');
    expect(bridge.loadXml(patchedXml)).toBe(true);
    expect(JSON.parse(sentMessages[2] as string)).toMatchObject({
      action: 'load',
      xml: patchedXml,
      autosave: 1,
    });

    // 6. On-demand PNG export resolves when Draw.io replies with export event
    const exportPromise = bridge.requestExport('png', 2000);
    const exportReq = JSON.parse(sentMessages[3] as string);
    expect(exportReq).toMatchObject({ action: 'export', format: 'png' });

    bus.emit(
      JSON.stringify({
        event: 'export',
        format: 'png',
        data: 'data:image/png;base64,iVBORw0KGgo=',
      }),
    );
    await expect(exportPromise).resolves.toBe('data:image/png;base64,iVBORw0KGgo=');

    // 7. Exit event
    bus.emit(JSON.stringify({ event: 'exit', modified: false }));
    expect(bridge.getPhase()).toBe('exited');
    expect(onExit).toHaveBeenCalledWith(false);

    bridge.detach();
  });

  it('exchanges non-string JS object messages with self-hosted Draw.loadPlugin without colliding with proto=json', () => {
    const bus = createMockBus();
    const sentMessages: unknown[] = [];
    const iframeWin: PostMessageTarget = {
      postMessage(message) {
        sentMessages.push(message);
      },
    };

    const onPluginMessage = vi.fn();
    const bridge = new EmbedBridgeController({
      loadTimeoutMs: 0,
      windowBus: bus,
      getIframeWindow: () => iframeWin,
      callbacks: { onPluginMessage },
    });

    bridge.attach();

    // Inbound non-string object from plugin
    bus.emit({ type: 'qbotdraw:plugin_ready', pageId: 'page-1' });
    expect(bridge.hasNativePlugin()).toBe(true);
    expect(onPluginMessage).toHaveBeenCalledWith({
      type: 'qbotdraw:plugin_ready',
      pageId: 'page-1',
    });

    bus.emit({
      type: 'qbotdraw:selection_changed',
      pageId: 'page-1',
      selectedIds: ['n-gw', 'n-auth'],
    });
    expect(onPluginMessage).toHaveBeenCalledWith({
      type: 'qbotdraw:selection_changed',
      pageId: 'page-1',
      selectedIds: ['n-gw', 'n-auth'],
    });

    // Outbound non-string object from host to plugin
    bridge.sendPluginMessage({
      type: 'qbotdraw:highlight',
      nodeIds: ['n-gw'],
      edgeIds: ['e-1'],
      color: '#f59e0b',
    });
    expect(typeof sentMessages[0]).toBe('object');
    expect(sentMessages[0]).toEqual({
      type: 'qbotdraw:highlight',
      nodeIds: ['n-gw'],
      edgeIds: ['e-1'],
      color: '#f59e0b',
    });

    bridge.detach();
  });

  it('switches into offline/demo fallback mode if Draw.io iframe does not emit init before timeout', () => {
    vi.useFakeTimers();
    try {
      const bus = createMockBus();
      const phases: string[] = [];
      const bridge = new EmbedBridgeController({
        loadTimeoutMs: 1500,
        windowBus: bus,
        getIframeWindow: () => null,
        callbacks: {
          onPhaseChange(phase) {
            phases.push(phase);
          },
        },
      });

      bridge.attach();
      expect(bridge.isOfflineFallback()).toBe(false);

      vi.advanceTimersByTime(1600);
      expect(bridge.isOfflineFallback()).toBe(true);
      expect(phases).toContain('offline_fallback');

      // In offline mode, loadXml still succeeds locally
      const xml = createEmptyMxFileXml('Offline', 'page-off');
      expect(bridge.loadXml(xml)).toBe(true);
      expect(bridge.getCurrentXml()).toBe(xml);

      bridge.retryLiveEmbed();
      expect(bridge.getPhase()).toBe('booting');
      bridge.detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes live XML via requestCurrentXml() without stale xml payload, supporting raw and base64 XML export replies', async () => {
    const bus = createMockBus();
    const sentMessages: unknown[] = [];
    const iframeWin: PostMessageTarget = {
      postMessage(message) {
        sentMessages.push(message);
      },
    };

    const initialXml = createEmptyMxFileXml('Live Flush', 'page-1');
    const bridge = new EmbedBridgeController({
      initialXml,
      loadTimeoutMs: 0,
      windowBus: bus,
      getIframeWindow: () => iframeWin,
    });

    bridge.attach();
    bus.emit(JSON.stringify({ event: 'configure' }));
    bus.emit(JSON.stringify({ event: 'init' }));

    // 1. Raw XML string returned via payload.xml (sentMessages[2] is the export request)
    const p1 = bridge.requestCurrentXml(2000);
    const req1 = JSON.parse(sentMessages[2] as string) as Record<string, unknown>;
    expect(req1).toEqual({ action: 'export', format: 'xml' });
    expect(req1.xml).toBeUndefined();

    const editedXml = initialXml.replace('Live Flush', 'Live Edited Inline');
    bus.emit(JSON.stringify({ event: 'export', format: 'xml', xml: editedXml }));
    await expect(p1).resolves.toBe(editedXml);
    expect(bridge.getCurrentXml()).toBe(editedXml);

    // 2. Base64 data URI returned via payload.data
    const p2 = bridge.requestCurrentXml(2000);
    const edited2 = initialXml.replace('Live Flush', '把这个放大一些');
    const b64 = Buffer.from(edited2, 'utf8').toString('base64');
    bus.emit(
      JSON.stringify({
        event: 'export',
        format: 'xml',
        data: `data:application/xml;base64,${b64}`,
      }),
    );
    await expect(p2).resolves.toBe(edited2);
    expect(bridge.getCurrentXml()).toBe(edited2);

    bridge.detach();
  });
});


describe('EmbedBridgeController custom libraries and origin security', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('injects customLibraryUrls into configure and supports updating them', () => {
    const bus = createMockBus();
    const sentMessages: unknown[] = [];
    const bridge = new EmbedBridgeController({
      loadTimeoutMs: 0,
      windowBus: bus,
      customLibraryUrls: ['/api/libraries/hitl.xml'],
      getIframeWindow: () => ({
        postMessage(message) {
          sentMessages.push(message);
        },
      }),
    });
    bridge.attach();

    bus.emit(JSON.stringify({ event: 'configure' }));
    expect(JSON.parse(sentMessages[0] as string)).toEqual({
      action: 'configure',
      config: {
        compressXml: false,
        defaultEdgeLength: 60,
        defaultCustomLibraries: ['/api/libraries/hitl.xml'],
        customLibraries: ['/api/libraries/hitl.xml'],
      },
    });

    bridge.setCustomLibraryUrls(['/libraries/one.xml', '/libraries/two.xml']);
    bus.emit(JSON.stringify({ event: 'configure' }));
    expect(JSON.parse(sentMessages[1] as string)).toMatchObject({
      action: 'configure',
      config: {
        defaultCustomLibraries: ['/libraries/one.xml', '/libraries/two.xml'],
        customLibraries: ['/libraries/one.xml', '/libraries/two.xml'],
      },
    });

    bridge.setCustomLibraryUrls([]);
    bus.emit(JSON.stringify({ event: 'configure' }));
    const clearedConfig = JSON.parse(sentMessages[2] as string).config as Record<string, unknown>;
    expect(clearedConfig).not.toHaveProperty('defaultCustomLibraries');
    expect(clearedConfig).not.toHaveProperty('customLibraries');
    bridge.detach();
  });

  it('rejects untrusted and missing origins by default while accepting browser and Draw.io origins', () => {
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:5173' } });
    const bus = createMockBus();
    const sentMessages: unknown[] = [];
    const bridge = new EmbedBridgeController({
      loadTimeoutMs: 0,
      windowBus: bus,
      targetOrigin: 'http://127.0.0.1:17734',
      getIframeWindow: () => ({
        postMessage(message) {
          sentMessages.push(message);
        },
      }),
    });
    bridge.attach();

    bus.emit(JSON.stringify({ event: 'configure' }), 'https://evil.example');
    bus.emit(JSON.stringify({ event: 'configure' }), '');
    expect(sentMessages).toHaveLength(0);
    expect(bridge.getPhase()).toBe('booting');

    bus.emit(JSON.stringify({ event: 'configure' }), 'https://embed.diagrams.net');
    expect(sentMessages).toHaveLength(1);
    bus.emit(JSON.stringify({ event: 'configure' }), 'http://127.0.0.1:5173');
    expect(sentMessages).toHaveLength(2);
    bus.emit(JSON.stringify({ event: 'configure' }), 'http://127.0.0.1:17734');
    expect(sentMessages).toHaveLength(3);
    expect(bridge.getPhase()).toBe('configured');
    bridge.detach();
  });

  it('preserves the explicit empty-origin-list testing escape hatch', () => {
    const bus = createMockBus();
    const onPluginMessage = vi.fn();
    const bridge = new EmbedBridgeController({
      loadTimeoutMs: 0,
      windowBus: bus,
      allowedOrigins: [],
      getIframeWindow: () => null,
      callbacks: { onPluginMessage },
    });
    bridge.attach();
    bus.emit({ type: 'qbotdraw:plugin_ready', pageId: 'page-1' }, 'https://untrusted.example');
    expect(onPluginMessage).toHaveBeenCalledWith({ type: 'qbotdraw:plugin_ready', pageId: 'page-1' });
    bridge.detach();
  });
});
