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

function bootstrapWorkbench(): void {
  const { httpUrl, wsUrl, drawioUrl, token } = resolveBridgeUrls();
  const iframe = document.getElementById('drawio-frame') as HTMLIFrameElement | null;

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
        controller.setBannerNotice('Draw.io 画布已就绪');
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
          controller.setSelection(msg.selectedIds, { notifyBridge: true, pushToCanvas: false });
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
    },
  });

  const loadIframe = () => {
    if (iframe) {
      iframe.src = drawioUrl;
    }
  };

  mountWorkbenchSidebar(document, controller, embedBridge, loadIframe);
  embedBridge.attach();
  loadIframe();
  wsClient.connect();
  void controller.refreshAgents();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapWorkbench);
  } else {
    bootstrapWorkbench();
  }
}
