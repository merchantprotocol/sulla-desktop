// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SingleFlightTtlCache } from './SingleFlightTtlCache';
import { ANTIGRAVITY_MODEL, antigravityGuestCommand } from './antigravityCliConfig';
import { runCommand } from '../tools/util/CommandRunner';

export interface AntigravityCatalogModel {
  id:             string;
  name:           string;
  description?:   string;
  efforts?:       { id: string; description?: string }[];
  defaultEffort?: string;
}

export interface AntigravityModelCommandRunner {
  run(command: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const EFFORT_ORDER = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const);
const EFFORT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  none:   'No extended thinking',
  low:    'Low reasoning effort',
  medium: 'Medium reasoning effort',
  high:   'High reasoning effort',
  xhigh:  'Extra high reasoning effort',
  max:    'Maximum reasoning effort',
});
const EFFORT_SUFFIX_RE = /^(.*)-(none|low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_SUFFIX_RE = /\s*\((?:None|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const CATALOG_TTL_MS = 5 * 60_000;

/**
 * Resolves a Sulla `(model, effort)` pair into the ACP `model` and
 * `thought_level` configOption values understood by `agy acp`.
 * Accepts both base IDs (`gemini-4-neon` + `xhigh`) and legacy suffixed IDs
 * (`gemini-4-neon-xhigh`).
 */
export function resolveAntigravityModelAndEffort(
  model?: string,
  effort?: string,
): { modelId?: string; thoughtLevel?: string } {
  const trimmedModel = typeof model === 'string' ? model.trim() : '';
  const trimmedEffort = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  if (!trimmedModel || trimmedModel === ANTIGRAVITY_MODEL.id) {
    return trimmedEffort ? { thoughtLevel: trimmedEffort } : {};
  }
  const match = EFFORT_SUFFIX_RE.exec(trimmedModel);
  if (match) {
    return {
      modelId:      match[1],
      thoughtLevel: trimmedEffort || match[2].toLowerCase(),
    };
  }
  return {
    modelId: trimmedModel,
    ...(trimmedEffort ? { thoughtLevel: trimmedEffort } : {}),
  };
}

/**
 * Discovers live Google Antigravity models and supported thinking/effort levels
 * from `agy models` in the managed guest VM, grouping effort-suffixed entries
 * into exact models with `efforts` metadata matching Claude Code and Codex.
 */
export class AntigravityModelCatalog {
  private cache = new SingleFlightTtlCache<AntigravityCatalogModel[]>(CATALOG_TTL_MS);

  constructor(
    private readonly runner: AntigravityModelCommandRunner = {
      run: command => runCommand(command, [], { runInGuest: true, target: 'vm', timeoutMs: 12_000, maxOutputChars: 32_000 }),
    },
  ) {}

  static parseModelsOutput(stdout: string): AntigravityCatalogModel[] {
    const order: string[] = [];
    const grouped = new Map<string, {
      id:             string;
      name:           string;
      efforts:        string[];
      firstEffort?:   string;
    }>();

    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.replace(ANSI_ESCAPE_RE, '').trim();
      if (!line) continue;
      let rawId: string;
      let display: string;
      if (line.includes('\t')) {
        const [first, ...rest] = line.split('\t');
        rawId = first;
        display = rest.join('\t');
      } else {
        const columns = line.split(/\s{2,}/);
        if (columns.length < 2) continue;
        rawId = columns[0];
        if (!/^[a-z0-9][a-z0-9._-]*-[a-z0-9._-]+$/i.test(rawId.trim())) continue;
        display = columns.slice(1).join(' ');
      }
      const id = rawId.trim();
      display = display.trim();
      if (!id || !display || /\s/.test(id)) continue;

      const suffix = EFFORT_SUFFIX_RE.exec(id);
      const hasEffortDisplay = DISPLAY_EFFORT_SUFFIX_RE.test(display);
      const baseId = suffix && hasEffortDisplay ? suffix[1] : id;
      const effortId = suffix && hasEffortDisplay ? suffix[2].toLowerCase() : undefined;
      const cleanName = effortId ? display.replace(DISPLAY_EFFORT_SUFFIX_RE, '').trim() : display;

      let entry = grouped.get(baseId);
      if (!entry) {
        entry = { id: baseId, name: cleanName || baseId, efforts: [] };
        grouped.set(baseId, entry);
        order.push(baseId);
      }
      if (effortId) {
        if (!entry.firstEffort) entry.firstEffort = effortId;
        if (!entry.efforts.includes(effortId)) entry.efforts.push(effortId);
      }
    }

    return order.map(id => {
      const entry = grouped.get(id)!;
      if (!entry.efforts.length) {
        return { id: entry.id, name: entry.name };
      }
      const sortedEfforts = [...entry.efforts].sort((a, b) => {
        const ai = EFFORT_ORDER.indexOf(a as typeof EFFORT_ORDER[number]);
        const bi = EFFORT_ORDER.indexOf(b as typeof EFFORT_ORDER[number]);
        return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
      });
      // `agy models` lists each model's default effort first for Gemini models
      // (e.g. high/medium); for Claude models where `low` appears first, prefer `medium`.
      const defaultEffort = entry.firstEffort === 'low' && sortedEfforts.includes('medium')
        ? 'medium'
        : entry.firstEffort ?? sortedEfforts[0];
      return {
        id:            entry.id,
        name:          entry.name,
        efforts:       sortedEfforts.map(level => ({ id: level, ...(EFFORT_LABELS[level] ? { description: EFFORT_LABELS[level] } : {}) })),
        defaultEffort,
      };
    });
  }

  clear(): void {
    this.cache = new SingleFlightTtlCache<AntigravityCatalogModel[]>(CATALOG_TTL_MS);
  }

  /** Seed cache from an already-fetched `agy models` stdout (e.g. status probe). */
  seedFromOutput(stdout: string): AntigravityCatalogModel[] {
    const models = AntigravityModelCatalog.parseModelsOutput(stdout);
    if (models.length) this.cache.store(models);
    return models;
  }

  async list(options: { forceRefresh?: boolean } = {}): Promise<AntigravityCatalogModel[]> {
    const cache = this.cache;
    if (!options.forceRefresh) {
      const fresh = cache.fresh();
      if (fresh) return fresh;
    }
    return cache.join(async() => {
      try {
        const result = await this.runner.run(antigravityGuestCommand('models'));
        if (result.exitCode !== 0 || !result.stdout.trim()) {
          console.warn(`[AntigravityModelCatalog] agy models returned exit=${ result.exitCode } (empty=${ !result.stdout.trim() })`);
          return [];
        }
        const models = AntigravityModelCatalog.parseModelsOutput(result.stdout);
        if (models.length) cache.store(models);
        else console.warn('[AntigravityModelCatalog] agy models produced no parseable model rows');
        return models;
      } catch {
        console.warn('[AntigravityModelCatalog] agy models discovery failed');
        return [];
      }
    });
  }
}

export const antigravityModelCatalog = new AntigravityModelCatalog();
