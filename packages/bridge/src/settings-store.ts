/**
 * User-customization settings store for the qbotdraw Bridge.
 *
 * Holds the `QbotdrawSettings` document (diagram theme, custom node/edge
 * presets, prompt presets, review rubrics, custom Draw.io shape libraries, ...)
 * and builds the read-only HITL shape library XML that `embed.diagrams.net`
 * fetches from the Bridge.
 *
 * Security notes:
 * - The settings document never contains API keys or bridge tokens, so it is
 *   safe to expose to authenticated frontends. The HITL library XML built from
 *   it contains only generic shape definitions (no canvas data, no secrets).
 * - Local custom library reads are restricted to `.xml` files inside the
 *   workspace or `~/.qbotdraw` and are never exposed verbatim to clients.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDrawioMxLibraryXml,
  DEFAULT_QBOTDRAW_SETTINGS,
  parseXml,
  QbotdrawSettingsSchema,
  serializeStyle,
} from '@qbotdraw/protocol';
import type {
  CustomNodePreset,
  DrawioCustomLibraryPreset,
  QbotdrawSettings,
} from '@qbotdraw/protocol';

export interface SettingsStoreOptions {
  /** Explicit path to the settings JSON file (highest priority). */
  filePath?: string;
  /** Path of the active Draw.io canvas file; settings live next to it as `.qbotdraw.json`. */
  configFilePath?: string;
  /** Bridge config shape (`{ filePath }`) — alternative to `configFilePath`. */
  config?: { filePath?: string };
  /** Persist to disk (default `true`). `false` keeps everything in memory. */
  persist?: boolean;
  cwd?: string;
  homeDir?: string;
  /** Root that local custom `.xml` libraries must live inside (defaults to `cwd`). */
  workspaceRoot?: string;
  /** Seed settings without touching disk (useful for tests). */
  initialSettings?: QbotdrawSettings;
}

/** Events: `updated` — the settings document changed (in-memory and on disk). */
export interface SettingsStoreEvents {
  updated: (settings: QbotdrawSettings) => void;
}

const MAX_LOCAL_LIBRARY_BYTES = 2 * 1024 * 1024;
const SETTINGS_FILE_NAME = '.qbotdraw.json';

function expandHome(input: string, homeDir = os.homedir()): string {
  if (input === '~') return homeDir;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

function cloneSettings(settings: QbotdrawSettings): QbotdrawSettings {
  return structuredClone(settings);
}

/**
 * Resolves where the settings document lives:
 * 1. explicit `filePath`,
 * 2. `<dirname(config.filePath)>/.qbotdraw.json` when a canvas file is configured,
 * 3. `<cwd>/.qbotdraw.json` when it already exists,
 * 4. otherwise `~/.qbotdraw/settings.json`.
 */
export function resolveSettingsFilePath(options: SettingsStoreOptions = {}): string {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  if (options.filePath) {
    return path.resolve(cwd, expandHome(options.filePath, homeDir));
  }
  const canvasFile = options.configFilePath ?? options.config?.filePath;
  if (canvasFile) {
    return path.join(path.dirname(path.resolve(cwd, expandHome(canvasFile, homeDir))), SETTINGS_FILE_NAME);
  }
  const cwdSettings = path.join(cwd, SETTINGS_FILE_NAME);
  if (fs.existsSync(cwdSettings)) {
    return cwdSettings;
  }
  return path.join(homeDir, '.qbotdraw', 'settings.json');
}

/** Converts a custom node preset into a Draw.io custom-library entry. */
export function customNodePresetToDrawioPreset(preset: CustomNodePreset): DrawioCustomLibraryPreset {
  const styleProps: Record<string, string> = {
    rounded: '1',
    whiteSpace: 'wrap',
    html: '0',
    align: 'left',
    verticalAlign: 'middle',
    spacingLeft: '10',
    spacingRight: '10',
    fillColor: preset.fillColor,
    strokeColor: preset.strokeColor,
    fontColor: preset.fontColor,
    strokeWidth: '1.5',
    qbotdrawKind: preset.kind,
  };
  if (preset.shape) {
    styleProps.shape = preset.shape;
  }
  return {
    kind: preset.kind,
    label: preset.label,
    style: serializeStyle(Object.fromEntries(
      Object.entries(styleProps).filter(([, value]) => value && !value.includes(';')),
    )),
    width: preset.width,
    height: preset.height,
  };
}

export interface ReadLocalLibraryOptions {
  workspaceRoot?: string;
  homeDir?: string;
  cwd?: string;
}

/**
 * Safely reads a local custom Draw.io library (`.xml`) for server-side use.
 *
 * Returns the file contents only when ALL of these hold:
 * - the value is a local path (`/path/lib.xml`, `~/.../lib.xml`, or `file://...`),
 * - it ends with `.xml` (query string / fragment stripped first),
 * - the resolved real path stays inside the workspace root, the cwd, or `~/.qbotdraw`
 *   (so `..` traversal cannot escape),
 * - it is an existing regular file within the size limit,
 * - the contents contain a `<mxlibrary` element.
 *
 * Everything else (remote URLs, missing files, wrong extension, traversal) returns `null`.
 */
export function readLocalLibraryXml(
  urlOrPath: string,
  options: ReadLocalLibraryOptions = {},
): string | null {
  try {
    const raw = (urlOrPath ?? '').trim();
    if (!raw) return null;

    // Remote libraries are fetched by Draw.io itself; the Bridge never proxies them.
    const fileUrl = /^file:\/\//i.test(raw);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !fileUrl) {
      return null;
    }
    const candidate = fileUrl ? fileURLToPath(raw) : raw.split(/[?#]/, 1)[0]!;
    if (!candidate.toLowerCase().endsWith('.xml')) return null;

    const cwd = path.resolve(options.cwd ?? process.cwd());
    const homeDir = path.resolve(options.homeDir ?? os.homedir());
    const resolved = path.resolve(cwd, expandHome(candidate, homeDir));
    const workspaceRoot = path.resolve(options.workspaceRoot ?? cwd);
    const qbotdrawHome = path.join(homeDir, '.qbotdraw');
    const allowedRoots = [workspaceRoot, cwd, qbotdrawHome];

    const isInside = (target: string, root: string): boolean => {
      const relative = path.relative(root, target);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    const matchingRoots = allowedRoots.filter((root) => isInside(resolved, root));
    if (matchingRoots.length === 0) return null;

    const realPath = fs.realpathSync(resolved);
    if (!realPath.toLowerCase().endsWith('.xml') ||
      !matchingRoots.some((root) => isInside(realPath, fs.realpathSync(root)))) return null;

    const stat = fs.statSync(realPath);
    if (!stat.isFile() || stat.size > MAX_LOCAL_LIBRARY_BYTES) return null;

    const content = fs.readFileSync(realPath, 'utf8');
    return parseXml(content).root.name === 'mxlibrary' ? content : null;
  } catch {
    return null;
  }
}

export class SettingsStore extends EventEmitter {
  readonly filePath: string;
  readonly persist: boolean;
  private readonly cwd: string;
  private readonly homeDir: string;
  private readonly workspaceRoot: string;
  private settings: QbotdrawSettings;
  private lastPersistError?: string;

  constructor(options: SettingsStoreOptions = {}) {
    super();
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.homeDir = path.resolve(options.homeDir ?? os.homedir());
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? this.cwd);
    this.persist = options.persist !== false;
    this.filePath = resolveSettingsFilePath({
      ...options,
      cwd: this.cwd,
      homeDir: this.homeDir,
    });
    this.settings = options.initialSettings
      ? cloneSettings(QbotdrawSettingsSchema.parse(options.initialSettings))
      : this.loadFromDisk();
  }

  private loadFromDisk(): QbotdrawSettings {
    try {
      if (!fs.existsSync(this.filePath)) {
        return cloneSettings(DEFAULT_QBOTDRAW_SETTINGS);
      }
      const raw = fs.readFileSync(this.filePath, 'utf8').trim();
      if (!raw) return cloneSettings(DEFAULT_QBOTDRAW_SETTINGS);
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = QbotdrawSettingsSchema.safeParse(parsedJson);
      return parsed.success ? cloneSettings(parsed.data) : cloneSettings(DEFAULT_QBOTDRAW_SETTINGS);
    } catch {
      return cloneSettings(DEFAULT_QBOTDRAW_SETTINGS);
    }
  }

  /** Current settings (a defensive copy; mutating it never affects the store). */
  getSettings(): QbotdrawSettings {
    return cloneSettings(this.settings);
  }

  /** Last disk write failure, if any (in-memory settings are still applied). */
  getLastPersistError(): string | undefined {
    return this.lastPersistError;
  }

  /**
   * Merges a partial (or full) settings object onto the current settings,
   * validates the result with `QbotdrawSettingsSchema`, persists it when
   * `persist !== false`, and emits `updated`.
   *
   * Throws when the merged document is invalid so callers can answer `400`.
   */
  updateSettings(partialOrFull: unknown): QbotdrawSettings {
    if (!partialOrFull || typeof partialOrFull !== 'object' || Array.isArray(partialOrFull)) {
      throw new Error('Settings must be a JSON object');
    }
    const merged = QbotdrawSettingsSchema.parse({
      ...this.settings,
      ...(partialOrFull as Record<string, unknown>),
    });
    this.settings = cloneSettings(merged);
    if (this.persist) {
      this.persistToDisk();
    }
    this.emit('updated', this.getSettings());
    return this.getSettings();
  }

  private persistToDisk(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(this.settings, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
      this.lastPersistError = undefined;
    } catch (err) {
      this.lastPersistError = err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * Read-only HITL shape library for the Draw.io sidebar. Contains generic HITL
   * node icons plus the user's custom node presets — never canvas data or secrets.
   */
  buildHitlLibraryXml(): string {
    const settings = this.settings;
    return buildDrawioMxLibraryXml({
      themeId: settings.diagramTheme,
      customPresets: settings.customNodePresets.map(customNodePresetToDrawioPreset),
    });
  }

  /** Safe local `.xml` library reader scoped to this store's workspace/home dirs. */
  readLocalLibraryXml(urlOrPath: string): string | null {
    return readLocalLibraryXml(urlOrPath, {
      workspaceRoot: this.workspaceRoot,
      homeDir: this.homeDir,
      cwd: this.cwd,
    });
  }
}
