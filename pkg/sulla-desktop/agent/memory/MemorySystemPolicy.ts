// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { resolveBundledModelDir } from '../utils/sullaPaths';

import { POTION_MODEL_NAME } from './potionEmbedder';

import { resolveSullaFilesUserRoot } from '@pkg/utils/sullaFilesPaths';

export type MemorySystemMode = 'files-only' | 'compact-file' | 'v7-subject-memory';

export const MEMORY_SYSTEM_MODES: readonly MemorySystemMode[] = [
  'files-only',
  'compact-file',
  'v7-subject-memory',
];

export const MEMORY_SYSTEM_MODE_SETTING = 'memorySystemMode';
export const MEMORY_SYSTEM_SKIP_WORKERS_SETTING = 'memorySystemSkipWorkers';
export const MEMORY_SYSTEM_COMPACT_PATH_SETTING = 'memorySystemCompactPath';

export const DEFAULT_MEMORY_SYSTEM_MODE: MemorySystemMode = 'v7-subject-memory';
export const DEFAULT_COMPACT_MEMORY_PATH = 'Memory/MEMORY.md';
export const COMPACT_MEMORY_MAX_LINES = 200;
export const COMPACT_MEMORY_MAX_CHARS = 4_000;

export const MEMORY_SYSTEM_IPC = {
  status:            'memory-system:status',
  ensureCompactFile: 'memory-system:ensure-compact-file',
} as const;

export const STARTER_COMPACT_MEMORY_CONTENT = `# Sulla Memory Index

Keep this file concise (capped at ${ COMPACT_MEMORY_MAX_LINES } lines / ${ COMPACT_MEMORY_MAX_CHARS } characters).
Loaded into top-level chats only when Memory System is set to Compact Markdown Index — never injected into delegated coding workers.

## Standing Preferences
-

## Active Project Pointers
- See Sulla Files \`Projects/<project>/RUN-SHEET.md\`, \`TASKS.md\`, and \`PROGRESS.md\` for live sprint state.

## Durable Lessons
-
`;

export interface MemorySystemConfig {
  mode:        MemorySystemMode;
  skipWorkers: boolean;
  compactPath: string;
}

export interface MemoryRecallDecision {
  kind:       'none' | 'compact-file' | 'v7-subject-memory';
  reason?:    string;
  text?:      string;
  truncated?: boolean;
}

export interface MemorySystemStatus {
  mode:                    MemorySystemMode;
  skipWorkers:             boolean;
  compactPath:             string;
  compactFileResolvedPath: string;
  compactFileExists:       boolean;
  compactFileChars:        number;
  compactFileLines:        number;
  compactFileTruncated:    boolean;
  v7EmbedderAvailable:     boolean;
  v7EmbedderModel:         string;
}

export interface MemorySettingsReader {
  get(key: string, defaultValue?: unknown): Promise<unknown>;
}

export interface MemorySystemPolicyDeps {
  settings?:      MemorySettingsReader;
  resolveRoot?:   () => string;
  readFile?:      (filePath: string) => string | null;
  writeFile?:     (filePath: string, content: string) => void;
  fileExists?:    (filePath: string) => boolean;
  checkEmbedder?: () => boolean;
}

/**
 * Single authority for which memory system runs at each Sulla choke point:
 *   - Pre-turn recall (SubconsciousMiddleware)
 *   - Post-turn v7 writer (SubconsciousMiddleware -> V7MemoryScheduler)
 *   - Hourly consolidation (V7DreamerRuntime)
 *
 * Switching modes takes effect on the next turn and never deletes stored data.
 */
export class MemorySystemPolicy {
  private readonly settings: MemorySettingsReader;
  private readonly resolveRoot: () => string;
  private readonly readFile: (filePath: string) => string | null;
  private readonly writeFile: (filePath: string, content: string) => void;
  private readonly fileExists: (filePath: string) => boolean;
  private readonly checkEmbedder: () => boolean;

  constructor(deps: MemorySystemPolicyDeps = {}) {
    this.settings = deps.settings ?? SullaSettingsModel;
    this.resolveRoot = deps.resolveRoot ?? (() => resolveSullaFilesUserRoot().activePath);
    this.readFile = deps.readFile ?? ((filePath: string) => {
      try {
        return fs.readFileSync(filePath, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    });
    this.writeFile = deps.writeFile ?? ((filePath: string, content: string) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' });
    });
    this.fileExists = deps.fileExists ?? ((filePath: string) => fs.existsSync(filePath));
    this.checkEmbedder = deps.checkEmbedder ?? (() => Boolean(resolveBundledModelDir(POTION_MODEL_NAME)));
  }

  static normalizeMode(raw: unknown): MemorySystemMode {
    if (typeof raw === 'string') {
      const trimmed = raw.trim() as MemorySystemMode;
      if (MEMORY_SYSTEM_MODES.includes(trimmed)) return trimmed;
    }
    return DEFAULT_MEMORY_SYSTEM_MODE;
  }

  static normalizeCompactPath(raw: unknown): string {
    if (typeof raw !== 'string') return DEFAULT_COMPACT_MEMORY_PATH;
    const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.includes('\0') || path.isAbsolute(raw.trim())) {
      return DEFAULT_COMPACT_MEMORY_PATH;
    }
    const segments = normalized.split('/').filter(Boolean);
    if (!segments.length || segments.some(seg => seg === '..' || seg === '.')) {
      return DEFAULT_COMPACT_MEMORY_PATH;
    }
    return segments.join('/');
  }

  /** Delegated coding/research workers run in isolated briefs and should not receive personal memory dumps. */
  static isDelegatedWorker(metadata: Record<string, unknown> | undefined): boolean {
    if (!metadata) return false;
    if (metadata.isSubAgent === true || Boolean(metadata.parentJobId)) return true;
    const threadId = String(metadata.threadId || metadata.conversationId || '');
    return threadId.startsWith('spawn-agent-');
  }

  /** Caps a Markdown index at 200 lines and 4,000 chars so it never bloats context or breaks KV cache. */
  static formatCompactIndex(raw: string, relativePath: string): { text: string; lines: number; chars: number; truncated: boolean } {
    const trimmed = raw.trim();
    if (!trimmed) return { text: '', lines: 0, chars: 0, truncated: false };
    const allLines = trimmed.split(/\r?\n/);
    let truncated = false;
    let selected = allLines;
    if (selected.length > COMPACT_MEMORY_MAX_LINES) {
      selected = selected.slice(0, COMPACT_MEMORY_MAX_LINES);
      truncated = true;
    }
    let body = selected.join('\n');
    if (body.length > COMPACT_MEMORY_MAX_CHARS) {
      body = body.slice(0, COMPACT_MEMORY_MAX_CHARS).trimEnd();
      truncated = true;
    }
    const footer = truncated
      ? `\n\n[Truncated at ${ COMPACT_MEMORY_MAX_LINES } lines / ${ COMPACT_MEMORY_MAX_CHARS } chars — trim Sulla Files/${ relativePath } to keep it concise.]`
      : '';
    return {
      text:  `# Compact Memory (${ relativePath })\n\n${ body }${ footer }`,
      lines: allLines.length,
      chars: trimmed.length,
      truncated,
    };
  }

  async getConfig(): Promise<MemorySystemConfig> {
    try {
      const [rawMode, rawSkipWorkers, rawCompactPath] = await Promise.all([
        this.settings.get(MEMORY_SYSTEM_MODE_SETTING, DEFAULT_MEMORY_SYSTEM_MODE),
        this.settings.get(MEMORY_SYSTEM_SKIP_WORKERS_SETTING, false),
        this.settings.get(MEMORY_SYSTEM_COMPACT_PATH_SETTING, DEFAULT_COMPACT_MEMORY_PATH),
      ]);
      return {
        mode:        MemorySystemPolicy.normalizeMode(rawMode),
        skipWorkers: rawSkipWorkers === true || rawSkipWorkers === 'true',
        compactPath: MemorySystemPolicy.normalizeCompactPath(rawCompactPath),
      };
    } catch {
      return {
        mode:        DEFAULT_MEMORY_SYSTEM_MODE,
        skipWorkers: false,
        compactPath: DEFAULT_COMPACT_MEMORY_PATH,
      };
    }
  }

  resolveCompactFilePath(compactPath: string): string {
    const root = path.resolve(this.resolveRoot());
    const safeRelative = MemorySystemPolicy.normalizeCompactPath(compactPath);
    const resolved = path.resolve(root, safeRelative);
    if (!resolved.startsWith(`${ root }${ path.sep }`) && resolved !== root) {
      return path.resolve(root, DEFAULT_COMPACT_MEMORY_PATH);
    }
    return resolved;
  }

  async decideRecall(metadata: Record<string, unknown> | undefined): Promise<MemoryRecallDecision> {
    const config = await this.getConfig();
    if (config.mode === 'files-only') {
      return { kind: 'none', reason: 'mode:files-only' };
    }
    if (config.mode === 'compact-file') {
      if (MemorySystemPolicy.isDelegatedWorker(metadata)) {
        return { kind: 'none', reason: 'worker-scoped' };
      }
      try {
        const filePath = this.resolveCompactFilePath(config.compactPath);
        const raw = this.readFile(filePath);
        if (!raw || !raw.trim()) return { kind: 'none', reason: 'compact-file-empty' };
        const formatted = MemorySystemPolicy.formatCompactIndex(raw, config.compactPath);
        return { kind: 'compact-file', text: formatted.text, truncated: formatted.truncated };
      } catch {
        return { kind: 'none', reason: 'compact-file-unreadable' };
      }
    }
    if (config.skipWorkers && MemorySystemPolicy.isDelegatedWorker(metadata)) {
      return { kind: 'none', reason: 'worker-skipped' };
    }
    return { kind: 'v7-subject-memory' };
  }

  async shouldRunV7Writer(metadata: Record<string, unknown> | undefined): Promise<boolean> {
    const config = await this.getConfig();
    if (config.mode !== 'v7-subject-memory') return false;
    if (config.skipWorkers && MemorySystemPolicy.isDelegatedWorker(metadata)) return false;
    return true;
  }

  async shouldRunV7Dreamer(): Promise<boolean> {
    const config = await this.getConfig();
    return config.mode === 'v7-subject-memory';
  }

  async ensureCompactFile(): Promise<{ created: boolean; resolvedPath: string }> {
    const config = await this.getConfig();
    const resolvedPath = this.resolveCompactFilePath(config.compactPath);
    if (this.fileExists(resolvedPath)) {
      return { created: false, resolvedPath };
    }
    try {
      this.writeFile(resolvedPath, STARTER_COMPACT_MEMORY_CONTENT);
      return { created: true, resolvedPath };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return { created: false, resolvedPath };
      }
      throw err;
    }
  }

  async getStatus(): Promise<MemorySystemStatus> {
    const config = await this.getConfig();
    const compactFileResolvedPath = this.resolveCompactFilePath(config.compactPath);
    let compactFileExists = false;
    let compactFileChars = 0;
    let compactFileLines = 0;
    let compactFileTruncated = false;
    try {
      const raw = this.readFile(compactFileResolvedPath);
      if (raw !== null) {
        compactFileExists = true;
        const formatted = MemorySystemPolicy.formatCompactIndex(raw, config.compactPath);
        compactFileChars = formatted.chars;
        compactFileLines = formatted.lines;
        compactFileTruncated = formatted.truncated;
      }
    } catch { /* report non-existent on unreadable file */ }
    let v7EmbedderAvailable = false;
    try {
      v7EmbedderAvailable = this.checkEmbedder();
    } catch {
      v7EmbedderAvailable = false;
    }
    return {
      mode: config.mode,
      skipWorkers: config.skipWorkers,
      compactPath: config.compactPath,
      compactFileResolvedPath,
      compactFileExists,
      compactFileChars,
      compactFileLines,
      compactFileTruncated,
      v7EmbedderAvailable,
      v7EmbedderModel: POTION_MODEL_NAME,
    };
  }
}

export const memorySystemPolicy = new MemorySystemPolicy();
