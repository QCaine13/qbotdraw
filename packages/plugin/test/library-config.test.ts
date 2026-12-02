import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HITL_LIBRARY_PATH,
  enabledLibraryPaths,
  parseWorkbenchBridgeConfig,
  resolveDrawioLibraryUrls,
  resolveLibraryUrl,
} from '../src/workbench/library-config.js';

const BRIDGE = 'http://127.0.0.1:17734';

describe('workbench /api/config → Draw.io library wiring', () => {
  it('validates the Bridge config, dropping malformed custom library entries', () => {
    const cfg = parseWorkbenchBridgeConfig({
      nativeDrawioAvailable: true,
      drawioEmbedUrl: '/drawio/index.html?embed=1',
      activeTheme: 'blueprint',
      hitlLibraryUrl: '/api/libraries/hitl.xml',
      customLibraries: [
        { id: 'team', name: 'Team', urlOrPath: '/libraries/team.xml', enabled: true },
        { id: 'off', name: 'Off', urlOrPath: '/libraries/off.xml', enabled: false },
        { id: 'bad', name: 'Bad', urlOrPath: '/x.xml', enabled: 'yes' },
        'not-an-object',
      ],
    });
    expect(cfg).toEqual({
      nativeDrawioAvailable: true,
      drawioEmbedUrl: '/drawio/index.html?embed=1',
      activeTheme: 'blueprint',
      hitlLibraryUrl: '/api/libraries/hitl.xml',
      customLibraries: [
        { id: 'team', name: 'Team', urlOrPath: '/libraries/team.xml', enabled: true },
        { id: 'off', name: 'Off', urlOrPath: '/libraries/off.xml', enabled: false },
      ],
    });
    expect(enabledLibraryPaths(cfg.customLibraries)).toEqual(['/libraries/team.xml']);
  });

  it('falls back to safe defaults for an empty or hostile config body', () => {
    for (const raw of [null, undefined, 'x', [], { hitlLibraryUrl: '', customLibraries: 'nope' }]) {
      expect(parseWorkbenchBridgeConfig(raw)).toEqual({
        nativeDrawioAvailable: false,
        hitlLibraryUrl: DEFAULT_HITL_LIBRARY_PATH,
        customLibraries: [],
      });
    }
  });

  it('resolves Bridge-relative library paths to absolute http(s) URLs only', () => {
    expect(resolveLibraryUrl('/api/libraries/hitl.xml', BRIDGE)).toBe(`${BRIDGE}/api/libraries/hitl.xml`);
    expect(resolveLibraryUrl('/api/libraries/hitl.xml', `${BRIDGE}/`)).toBe(`${BRIDGE}/api/libraries/hitl.xml`);
    expect(resolveLibraryUrl('https://cdn.example.com/a.xml', BRIDGE)).toBe('https://cdn.example.com/a.xml');
    expect(resolveLibraryUrl('javascript:alert(1)', BRIDGE)).toBeNull();
    expect(resolveLibraryUrl('file:///etc/passwd', BRIDGE)).toBeNull();
    expect(resolveLibraryUrl('   ', BRIDGE)).toBeNull();
    // Local filesystem entries are never forwarded to the Draw.io iframe.
    for (const local of ['~/libs/team.xml', '/Users/me/libs/team.xml', './team.xml', 'C:\\libs\\team.xml', '//evil.example/x.xml']) {
      expect(resolveLibraryUrl(local, BRIDGE)).toBeNull();
    }
  });

  it('puts the HITL library first, then enabled custom libraries, de-duplicated', () => {
    expect(
      resolveDrawioLibraryUrls({
        bridgeHttpUrl: BRIDGE,
        hitlLibraryUrl: '/api/libraries/hitl.xml',
        customLibraryPaths: [
          'https://cdn.example.com/team.xml',
          `${BRIDGE}/api/libraries/hitl.xml`,
          '~/private/lib.xml',
          'javascript:void 0',
        ],
      }),
    ).toEqual([`${BRIDGE}/api/libraries/hitl.xml`, 'https://cdn.example.com/team.xml']);
    expect(resolveDrawioLibraryUrls({ bridgeHttpUrl: BRIDGE })).toEqual([`${BRIDGE}${DEFAULT_HITL_LIBRARY_PATH}`]);
    expect(resolveDrawioLibraryUrls({ bridgeHttpUrl: BRIDGE, hitlLibraryUrl: null })).toEqual([]);
  });
});
