// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { usesContainerVaultAuthority } from '../../vault-broker';
import { getIntegrationService } from '../services/IntegrationService';
import { clearBrokeredModelListCache, listProviderModelsBrokered } from '../services/brokeredModelList';
import { GROK_SUBSCRIPTION_BASE_URL, GrokClientVersionRejectedError, grokCliHeaders } from './GrokService';
import { SingleFlightTtlCache } from './SingleFlightTtlCache';

export interface GrokCatalogModel {
  id: string;
  name: string;
  description?: string;
  contextWindow?: number;
  efforts?: { id: string; description?: string }[];
  defaultEffort?: string;
}

export interface GrokModelCatalogTransport {
  getModels(url: string, accountId?: string): Promise<unknown>;
}

const CATALOG_TTL_MS = 5 * 60_000;
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const defaultTransport: GrokModelCatalogTransport = {
  async getModels(url, accountId) {
    if (usesContainerVaultAuthority()) {
      try {
        return (await listProviderModelsBrokered<unknown>('grok', accountId ?? 'oauth', () => grokCliHeaders(), () => url)).body;
      } catch (error) {
        if (error instanceof Error && /^HTTP 426:/i.test(error.message)) {
          throw new GrokClientVersionRejectedError(error.message);
        }
        throw error;
      }
    }

    let token: string | undefined;
    try {
      // Lazy: pendingCredentials loads Electron at module load, so a static import breaks non-main processes.
      const { getPendingCredential } = await import('@pkg/main/firstRun/pendingCredentials');
      token = getPendingCredential('grok')?.values.access_token;
    } catch { /* Pending credentials are available only in the main process. */ }
    if (!token) {
      try {
        token = await getIntegrationService().getOAuthAccessToken('grok', accountId ?? 'oauth');
      } catch { return null }
    }
    if (!token) return null;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${ token }`, ...grokCliHeaders() },
      signal:  AbortSignal.timeout(10_000),
    });
    if (response.status === 426) {
      throw new GrokClientVersionRejectedError('HTTP 426 from the subscription model-list endpoint.');
    }
    return response.ok ? await response.json() : null;
  },
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function trimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function effortToken(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z]{2,10}$/.test(value.toLowerCase()) ? value.toLowerCase() : undefined;
}

export class GrokModelCatalog {
  private cache = new SingleFlightTtlCache<GrokCatalogModel[]>(CATALOG_TTL_MS);
  // Keep the last successful same-account catalog across forced refreshes so
  // a version rejection can be reported without blanking the model picker.
  private lastGoodModels: { accountId: string; models: GrokCatalogModel[] } | null = null;

  constructor(private readonly transport: GrokModelCatalogTransport = defaultTransport) {}

  static parseModelsResponse(body: unknown): GrokCatalogModel[] {
    const wrapped = record(body);
    const rows: unknown[] = Array.isArray(body)
      ? body
      : Array.isArray(wrapped?.data) ? wrapped.data
        : Array.isArray(wrapped?.models) ? wrapped.models : [];
    const seen = new Set<string>();
    const models: GrokCatalogModel[] = [];

    for (const raw of rows) {
      const item = record(raw);
      const id = trimmed(item?.id);
      if (!item || !id || seen.has(id)) continue;
      seen.add(id);

      const model: GrokCatalogModel = {
        id,
        name: trimmed(item.name) ?? id.replace(/-/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase()),
      };
      const description = trimmed(item.description);
      if (description) model.description = description;

      const contextWindow = item.context_window ?? item.contextWindow ?? item.max_context_window;
      if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) model.contextWindow = contextWindow;

      if (item.supports_reasoning_effort !== false) {
        const capabilities = record(item.capabilities);
        const declared = Array.isArray(item.reasoning_efforts) ? item.reasoning_efforts : [];
        const sources = declared.length > 0 ? declared : Array.isArray(capabilities?.reasoning_effort) ? capabilities.reasoning_effort : [];
        const parsed = new Map<string, { id: string; description?: string; isDefault: boolean }>();
        for (const rawEffort of sources) {
          const entry = record(rawEffort);
          const token = effortToken(typeof rawEffort === 'string' ? rawEffort : entry?.value ?? entry?.id ?? entry?.label);
          if (!token) continue;
          const effortDescription = trimmed(entry?.description);
          const previous = parsed.get(token);
          if (!previous) parsed.set(token, { id: token, ...(effortDescription ? { description: effortDescription } : {}), isDefault: entry?.default === true });
          else if (entry?.default === true) previous.isDefault = true;
        }
        const efforts = [...parsed.values()].sort((a, b) => {
          const ai = EFFORT_ORDER.indexOf(a.id);
          const bi = EFFORT_ORDER.indexOf(b.id);
          return (ai < 0 ? EFFORT_ORDER.length : ai) - (bi < 0 ? EFFORT_ORDER.length : bi) || a.id.localeCompare(b.id);
        });
        if (efforts.length) {
          model.efforts = efforts.map(({ id: effortId, description: effortDescription }) => ({ id: effortId, ...(effortDescription ? { description: effortDescription } : {}) }));
          const capabilities = record(item.capabilities);
          const defaultEffort = efforts.find(effort => parsed.get(effort.id)?.isDefault)?.id
            ?? effortToken(item.default_reasoning_effort)
            ?? effortToken(capabilities?.default_reasoning_effort)
            ?? effortToken(item.reasoning_effort);
          if (defaultEffort && parsed.has(defaultEffort)) model.defaultEffort = defaultEffort;
        }
      }

      models.push(model);
    }
    return models;
  }

  clear(): void {
    this.cache = new SingleFlightTtlCache<GrokCatalogModel[]>(CATALOG_TTL_MS);
    try { clearBrokeredModelListCache(); } catch { /* Best-effort cache reset. */ }
  }

  async list(options: { forceRefresh?: boolean; accountId?: string } = {}): Promise<GrokCatalogModel[]> {
    if (options.forceRefresh) this.clear();
    const cache = this.cache;
    const fresh = cache.fresh();
    if (fresh) return fresh;
    const accountId = options.accountId ?? 'oauth';
    const fallback = this.lastGoodModels?.accountId === accountId ? this.lastGoodModels.models : undefined;
    return cache.join(async() => {
      const urls = [`${ GROK_SUBSCRIPTION_BASE_URL }/models-v2`, `${ GROK_SUBSCRIPTION_BASE_URL }/models`];
      for (const url of urls) {
        let models: GrokCatalogModel[] = [];
        try {
          models = GrokModelCatalog.parseModelsResponse(await this.transport.getModels(url, options.accountId));
        } catch (error) {
          if (error instanceof GrokClientVersionRejectedError) {
            if (fallback?.length) {
              console.warn(`[GrokModelCatalog] ${ error.message } Using the last successful model list.`);
              return fallback;
            }
            throw error;
          }
          console.warn('[GrokModelCatalog] Live Grok subscription model discovery unavailable');
        }
        if (models.length) {
          cache.store(models);
          this.lastGoodModels = { accountId, models };
          return models;
        }
      }
      return [];
    });
  }
}

export const grokModelCatalog = new GrokModelCatalog();
