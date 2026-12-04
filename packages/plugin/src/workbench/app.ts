import { createEmptyMxFileXml } from '@qbotdraw/protocol';
import { BridgeWsClient } from '../shared/ws-client.js';
import { stripTransientSpotlightFromXml } from '../shared/xml-helpers.js';
import { DEFAULT_DRAWIO_EMBED_URL, EmbedBridgeController } from './embed-bridge.js';
import {
  DEFAULT_HITL_LIBRARY_PATH,
  enabledLibraryPaths,
  parseWorkbenchBridgeConfig,
  resolveDrawioLibraryUrls,
} from './library-config.js';
import { mountWorkbenchSidebar } from './sidebar.js';
import { WorkbenchStateController } from './state.js';

function resolveBridgeUrls(): { httpUrl: string; wsUrl: string; drawioUrl: string; token?: string } {
  const params = new URLSearchParams(window.location.search);
  const customBridge = params.get('bridge');
  const drawioUrl = params.get('drawio') || DEFAULT_DRAWIO_EMBED_URL;
  const token = params.get('token') || undefined;

  if (customBridge) {
    const httpUrl = customBridge.replace(/\/+$/, '');
    const wsUrl = `${httpUrl.replace(/^http/, 'ws')}/ws`;
    return { httpUrl, wsUrl, drawioUrl, token };
  }

  if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
    const httpUrl = window.location.origin;
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${window.location.host}/ws`;
    return { httpUrl, wsUrl, drawioUrl, token };
  }

  return {
    httpUrl: 'http://127.0.0.1:17734',
    wsUrl: 'ws://127.0.0.1:17734/ws',
    drawioUrl,
    token,
  };
}

interface ResolvedWorkbenchConfig {
  drawioIframeUrl: string;
  hitlLibraryUrl: string;
  customLibraryPaths: string[];
}

/**
 * Loads Bridge `/api/config` (Bearer auth; the token never goes in the URL) and
 * resolves the Draw.io iframe URL plus the library list. An explicit `?drawio=`
 * overrides only the iframe URL — libraries are still wired from the config.
 */
async function resolveWorkbenchConfig(httpUrl: string, token?: string): Promise<ResolvedWorkbenchConfig> {
  const explicitDrawio = new URLSearchParams(window.location.search).get('drawio');
  let config = parseWorkbenchBridgeConfig({});
  try {
    const res = await fetch(`${httpUrl}/api/config`, {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (res.ok) config = parseWorkbenchBridgeConfig(await res.json());
  } catch {
    // Bridge unreachable: fall back to the stock embed URL + default HITL library.
  }
  let drawioIframeUrl = explicitDrawio || DEFAULT_DRAWIO_EMBED_URL;
  if (!explicitDrawio && config.drawioEmbedUrl) {
    // `/drawio/...` is Bridge-relative; resolve it against the Bridge, not the page.
    try {
      drawioIframeUrl = new URL(config.drawioEmbedUrl, `${httpUrl}/`).toString();
    } catch {
      // Keep the default embed URL.
    }
  }
  return {
    drawioIframeUrl,
    hitlLibraryUrl: config.hitlLibraryUrl,
    customLibraryPaths: enabledLibraryPaths(config.customLibraries),
  };
}

async function bootstrapWorkbench(): Promise<void> {
  const { httpUrl, wsUrl, drawioUrl, token } = resolveBridgeUrls();
  const iframe = document.getElementById('drawio-frame') as HTMLIFrameElement | null;
  let activeDrawioUrl = drawioUrl;
  let hitlLibraryUrl = DEFAULT_HITL_LIBRARY_PATH;
  let onDragHoverUpdate: ((targetId: string | null, targetLabel?: string) => void) | null = null;

  const wsClient = new BridgeWsClient({
    url: wsUrl,
    clientId: `workbench-${Math.random().toString(36).slice(2, 8)}`,
    frontendMode: 'embed-workbench',
    token,
    autoReconnect: true,
  });

  let controller!: WorkbenchStateController;

  // Accept messages from this page, the stock Draw.io origins, and the Bridge
  // origin (which serves self-hosted `/drawio/` when `?bridge=` points elsewhere).
  let bridgeOrigin: string | null = null;
  try {
    bridgeOrigin = new URL(httpUrl).origin;
  } catch {
    bridgeOrigin = null;
  }
  const allowedOrigins = Array.from(
    new Set(
      [
        window.location.origin,
        'https://embed.diagrams.net',
        'https://app.diagrams.net',
        bridgeOrigin,
      ].filter((origin): origin is string => Boolean(origin) && origin !== 'null'),
    ),
  );

  const embedBridge = new EmbedBridgeController({
    initialXml: createEmptyMxFileXml('Page-1', 'page-1'),
    loadTimeoutMs: 12000,
    allowedOrigins,
    getIframeWindow: () => iframe?.contentWindow ?? null,
    callbacks: {
      onReady() {
        controller.setOfflineFallback(false);
        controller.setBannerNotice(null);
      },
      onXmlChanged(xml) {
        controller.updateCanvasXml(stripTransientSpotlightFromXml(xml), {
          pushUndo: false,
          syncToBridge: true,
          pushToCanvas: false,
        });
      },
      onPluginMessage(msg) {
        if (msg.type === 'qbotdraw:plugin_ready') {
          controller.setNativePluginActive(true);
          if (msg.pageId) {
            controller.setActivePage(msg.pageId);
          }
        } else if (msg.type === 'qbotdraw:selection_changed') {
          controller.setSelectionFromCanvas(msg.selectedIds, msg.pageId);
        } else if (msg.type === 'qbotdraw:annotate_drag_hover') {
          onDragHoverUpdate?.(msg.targetId, msg.targetLabel);
        } else if (msg.type === 'qbotdraw:send_annotation_to_agent') {
          void controller.sendHumanAnnotationToAgent({
            noteId: msg.noteId,
            targetId: msg.targetId,
            text: msg.text,
            xml: msg.xml,
          });
        }
      },
      onPhaseChange(phase, reason) {
        if (phase === 'offline_fallback') {
          controller.setOfflineFallback(true, reason);
        }
      },
    },
  });

  controller = new WorkbenchStateController({
    bridgeHttpUrl: httpUrl,
    bridgeToken: token,
    wsClient,
    canvasBridge: {
      loadXml: (xml) => {
        embedBridge.loadXml(xml);
      },
      showTemporaryXml: (xml) => {
        embedBridge.loadXml(xml);
      },
      highlightCells: (params) => {
        if (embedBridge.hasNativePlugin()) {
          embedBridge.sendPluginMessage({
            type: 'qbotdraw:highlight',
            nodeIds: params.nodeIds,
            edgeIds: params.edgeIds,
            color: params.color,
            title: params.title,
            explanation: params.explanation,
            clearPrevious: params.clearPrevious,
          });
        }
      },
      selectCells: (ids, center) => {
        if (embedBridge.hasNativePlugin()) {
          embedBridge.sendPluginMessage({
            type: 'qbotdraw:select',
            ids,
            center,
          });
        }
      },
      setLayerVisibility: (layerId, visible) => {
        if (embedBridge.hasNativePlugin()) {
          embedBridge.sendPluginMessage({
            type: 'qbotdraw:set_layer_visibility',
            layerId,
            visible,
          });
        }
      },
      requestExport: (format) => embedBridge.requestExport(format),
      requestPageExport: (format, pageId, options) =>
        embedBridge.requestPageExport(format, pageId, options),
      requestXml: () => embedBridge.requestCurrentXml(),
      insertHitlNode: (kind, label, nearNodeId) => {
        if (embedBridge.hasNativePlugin()) {
          embedBridge.sendPluginMessage({
            type: 'qbotdraw:insert_hitl_node',
            kind,
            ...(label ? { label } : {}),
            ...(nearNodeId ? { nearNodeId } : {}),
          });
        }
      },
      refreshLibraries: (customLibraryPaths) => {
        // Rebuild the full list (HITL + enabled custom) so the next Draw.io
        // `configure` (embed or self-hosted reload) picks up the new settings.
        const libraryUrls = resolveDrawioLibraryUrls({
          bridgeHttpUrl: httpUrl,
          hitlLibraryUrl,
          customLibraryPaths: customLibraryPaths ?? [],
        });
        embedBridge.setCustomLibraryUrls(libraryUrls);
        if (embedBridge.hasNativePlugin()) {
          embedBridge.sendPluginMessage({ type: 'qbotdraw:refresh_libraries', libraryUrls });
        }
      },
      updateAnnotationState: ({ noteId, state, agentReply, agentName }) => {
        if (embedBridge.hasNativePlugin()) {
          embedBridge.sendPluginMessage({
            type: 'qbotdraw:update_annotation_state',
            noteId,
            state,
            ...(agentReply !== undefined ? { agentReply } : {}),
            ...(agentName ? { agentName } : {}),
          });
        }
      },
    },
  });

  const loadIframe = () => {
    if (iframe) {
      iframe.src = activeDrawioUrl;
    }
  };

  mountWorkbenchSidebar(document, controller, embedBridge, loadIframe, {
    registerHoverListener: (cb) => {
      onDragHoverUpdate = cb;
    },
  });
  embedBridge.attach();
  wsClient.connect();
  void controller.refreshAgents();
  void Promise.allSettled([controller.fetchSettings(), controller.fetchTemplates()]);
  const resolved = await resolveWorkbenchConfig(httpUrl, token);
  activeDrawioUrl = resolved.drawioIframeUrl;
  hitlLibraryUrl = resolved.hitlLibraryUrl;
  // Libraries must be set BEFORE the iframe loads so Draw.io's `configure`
  // handshake already carries the HITL + enabled custom libraries.
  embedBridge.setCustomLibraryUrls(
    resolveDrawioLibraryUrls({
      bridgeHttpUrl: httpUrl,
      hitlLibraryUrl,
      customLibraryPaths: resolved.customLibraryPaths,
    }),
  );
  loadIframe();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      void bootstrapWorkbench();
    });
  } else {
    void bootstrapWorkbench();
  }
}
