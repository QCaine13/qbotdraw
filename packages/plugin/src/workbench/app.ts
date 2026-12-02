import { createEmptyMxFileXml } from '@qbotdraw/protocol';
import { BridgeWsClient } from '../shared/ws-client.js';
import { stripTransientSpotlightFromXml } from '../shared/xml-helpers.js';
import { DEFAULT_DRAWIO_EMBED_URL, EmbedBridgeController } from './embed-bridge.js';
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

async function resolveDrawioIframeUrl(httpUrl: string, token?: string): Promise<string> {
  const params = new URLSearchParams(window.location.search);
  const explicitDrawio = params.get('drawio');
  if (explicitDrawio) return explicitDrawio;

  try {
    const configUrl = `${httpUrl}/api/config${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    const res = await fetch(configUrl, {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (res.ok) {
      const cfg = (await res.json()) as { drawioEmbedUrl?: string };
      if (cfg.drawioEmbedUrl) return cfg.drawioEmbedUrl;
    }
  } catch {
    // Fall back to default URL
  }
  return DEFAULT_DRAWIO_EMBED_URL;
}

async function bootstrapWorkbench(): Promise<void> {
  const { httpUrl, wsUrl, drawioUrl, token } = resolveBridgeUrls();
  const iframe = document.getElementById('drawio-frame') as HTMLIFrameElement | null;
  let activeDrawioUrl = drawioUrl;
  let onDragHoverUpdate: ((targetId: string | null, targetLabel?: string) => void) | null = null;

  const wsClient = new BridgeWsClient({
    url: wsUrl,
    clientId: `workbench-${Math.random().toString(36).slice(2, 8)}`,
    frontendMode: 'embed-workbench',
    token,
    autoReconnect: true,
  });

  let controller!: WorkbenchStateController;

  const embedBridge = new EmbedBridgeController({
    initialXml: createEmptyMxFileXml('Page-1', 'page-1'),
    loadTimeoutMs: 12000,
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
        } else if (msg.type === 'qbotdraw:selection_changed') {
          controller.setSelectionFromCanvas(msg.selectedIds);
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
      refreshLibraries: (libraryUrls) => {
        if (embedBridge.hasNativePlugin()) {
          embedBridge.sendPluginMessage({
            type: 'qbotdraw:refresh_libraries',
            ...(libraryUrls ? { libraryUrls } : {}),
          });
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
  activeDrawioUrl = await resolveDrawioIframeUrl(httpUrl, token);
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
