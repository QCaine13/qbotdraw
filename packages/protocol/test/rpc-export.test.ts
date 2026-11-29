import { describe, expect, it } from 'vitest';
import {
  CANVAS_EXPORT_MIME_TYPES,
  CanvasExportParamsSchema,
  CanvasExportResultSchema,
  makeRpcRequest,
  QBOTDRAW_MCP_TOOLS,
  RPC_METHODS,
  WsMessageSchema,
} from '../src/index.js';

describe('canvas.export RPC contract', () => {
  it('is a Bridge -> frontend JSON-RPC request with validated params', () => {
    expect(RPC_METHODS.CANVAS_EXPORT).toBe('canvas.export');
    const envelope = makeRpcRequest('bridge-1', RPC_METHODS.CANVAS_EXPORT, { pageId: 'page-1' });
    expect(WsMessageSchema.safeParse(envelope).success).toBe(true);

    expect(CanvasExportParamsSchema.parse({ pageId: 'page-1' })).toEqual({ pageId: 'page-1', format: 'png' });
    expect(CanvasExportParamsSchema.parse({ pageId: 'p', format: 'svg' }).format).toBe('svg');
    expect(CanvasExportParamsSchema.safeParse({ format: 'png' }).success).toBe(false);
    expect(CanvasExportParamsSchema.safeParse({ pageId: '', format: 'png' }).success).toBe(false);
    expect(CanvasExportParamsSchema.safeParse({ pageId: 'p', format: 'pdf' }).success).toBe(false);
  });

  it('accepts only plain base64 results whose mime type matches the format', () => {
    const png = { pageId: 'page-1', format: 'png', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    expect(CanvasExportResultSchema.parse(png)).toEqual(png);
    expect(
      CanvasExportResultSchema.safeParse({
        pageId: 'page-1',
        format: 'svg',
        mimeType: CANVAS_EXPORT_MIME_TYPES.svg,
        data: 'PHN2Zy8+',
      }).success,
    ).toBe(true);

    const invalid = [
      { ...png, data: 'data:image/png;base64,iVBORw0KGgo=' },
      { ...png, data: '' },
      { ...png, data: '<svg/>' },
      { ...png, mimeType: 'image/svg+xml' },
      { ...png, mimeType: 'image/jpeg' },
      { ...png, pageId: '' },
      { format: 'png', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ];
    for (const candidate of invalid) {
      expect(CanvasExportResultSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it('describes both renderers in the export_canvas_image tool', () => {
    const tool = QBOTDRAW_MCP_TOOLS.find((t) => t.name === 'export_canvas_image');
    expect(tool?.description).toContain('renderer = drawio');
    expect(tool?.description).toContain('renderer = bridge-preview');
    expect(tool?.annotations.readOnlyHint).toBe(true);
  });
});
