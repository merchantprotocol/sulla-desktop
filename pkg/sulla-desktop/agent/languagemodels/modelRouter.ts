// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ModelCompatibilityService, ProviderClientStatus } from './ModelCompatibilityService';
import { getCliStatus } from '../tools/models/shared';
import { PROVIDER_FACTORIES } from './index';
import { candidateKey, cleanAgentModelTiers, tierEntries, type AgentModelTiers } from './agentModelTiers';
import { applyRules, compareCatalogs, effectiveEffort, isPairBlocked } from './modelCatalogRules';
import { LiveProviderSnapshot, type LiveProviderMap } from './LiveProviderSnapshot';
import { LegacyRoutingMigrator } from './LegacyRoutingMigrator';
import { MODEL_CLASSES, type AgentModelChoice, type ClassModel, type EditableRoutingState, type ModelCatalogReport, type ModelClass, type RoutingModelInfo, type RoutingProviderInfo, type RoutingRow } from './modelRoutingTypes';
import { classifyLLMFailure, redactLLMFailureMessage } from './providerRecovery';
import { copyWorkerBindings } from './workerModelBindings';
import type { WorkerInheritanceChoices, WorkerModelBinding } from './workerModelBindings';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { postgresClient } from '../database/PostgresClient';
import { isSubscriptionAccess, type ProviderAccessMethod } from '@pkg/shared/providerAccess';
import { ModelCliQuotaGateService } from './quota/ModelCliQuotaGateService';
import type { QuotaGateDecision } from './quota/QuotaGateTypes';

import type { PoolClient } from 'pg';
import { ProviderResolutionFailureClassifier } from '../services/ProviderResolutionFailureClassifier';
import type { ProviderResolutionTimingContext } from '../services/ProviderResolutionStepTimer';

export interface ModelCandidate { provider: string; model: string; effort?: string }
export type EditableState = EditableRoutingState;
export type ModelRouteTarget = 'agents' | 'subconscious' | 'desktop';

export class InheritedModelUnavailableError extends Error {
  constructor(readonly candidate: ModelCandidate, readonly reason: 'disconnected' | 'blocked' | 'model-unavailable' | 'effort-unavailable') {
    super(`The parked worker’s inherited model is ${ reason }: ${ candidate.provider }/${ candidate.model }.`);
    this.name = 'InheritedModelUnavailableError';
  }
}

/**
 * Soft provider health. A provider is never removed from routing: failures only push it towards the back of
 * the line for a while. `failures` counts consecutive failed turns and resets on the first success.
 */
type Health = { status: 'cooling'|'error'; failures: number; until: number; lastError: string };

/** Consecutive failed turns a provider gets before it is backed off at all. */
export const BACKOFF_FREE_FAILURES = 2;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60_000;
/** Verified quota exhaustion cools down immediately instead of spending free-failure probes. */
const QUOTA_DEFAULT_COOLDOWN_MS = 5 * 60_000;
/** A provider-stated reset (quota / rate limit) is honoured, but we still re-probe at least this often. */
const PROVIDER_RESET_MAX_MS = 60 * 60_000;

/** How long a provider sits at the back of the line after `failures` consecutive failed turns. */
export function backoffMs(failures: number): number {
  if (failures <= BACKOFF_FREE_FAILURES) return 0;
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - BACKOFF_FREE_FAILURES - 1));
}

const SETTING = 'modelRouting';
const HEALTH_SETTING = 'modelRoutingProviderHealth';
const CATALOG_SETTING = 'modelCatalogCheck';
const fallback: Partial<Record<ModelClass, ModelClass>> = { frontier: 'standard', coding: 'standard', fast: 'standard', subconscious: 'fast', standard: 'frontier' };
const localProviders = new Set(['ollama']);
const subscriptionProviders = new Set(['claude-code', 'codex', 'antigravity']);
const providerOrder = Object.keys(PROVIDER_FACTORIES);

/** True for a provider id in the AI Infrastructure catalog (connected or not). */
export function isKnownProvider(id: string): boolean { return providerOrder.includes(id) }

// No client-maintained model defaults. Saved class assignments remain explicit;
// a first-start installation must choose from validated Cloud metadata.
export const DEFAULT_MODELS: Partial<Record<string, Partial<Record<ModelClass, string[]>>>> = {};

function strongest(provider: string): ModelClass {
  const table = DEFAULT_MODELS[provider] || {};
  return (['frontier', 'standard', 'fast', 'coding', 'local'] as ModelClass[]).find(c => table[c]?.length) || (localProviders.has(provider) ? 'local' : 'standard');
}

/** subconscious → fast → standard → frontier; fast/coding/frontier → standard; standard → frontier; local → none; stops before repeating a class. */
export function classFallbackChain(cls: ModelClass): ModelClass[] {
  const chain: ModelClass[] = [cls];
  for (let next = fallback[cls]; next && !chain.includes(next); next = fallback[next]) chain.push(next);
  return chain;
}

/** The model list an agent asking for `cls` walks: the first non-empty class along its fallback chain. */
export function classWithFallback(classes: Record<ModelClass, ClassModel[]>, cls: ModelClass): ClassModel[] {
  for (const c of classFallbackChain(cls)) if (classes[c]?.length) return classes[c];
  return [];
}

function emptyClasses(): Record<ModelClass, ClassModel[]> {
  return { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] };
}

export function recommendedState(connected = providerOrder): EditableState {
  const classes = emptyClasses();
  for (const provider of providerOrder) for (const cls of MODEL_CLASSES) {
    for (const model of DEFAULT_MODELS[provider]?.[cls] || []) classes[cls].push({ provider, model });
  }
  const onlineAlternative = connected.some(p => !subscriptionProviders.has(p));
  return {
    agentsList: connected.map(provider => ({ provider, class: strongest(provider), enabled: true })),
    subconsciousList: [...connected].sort((a, b) => Number(!localProviders.has(a)) - Number(!localProviders.has(b)) || Number(subscriptionProviders.has(a)) - Number(subscriptionProviders.has(b)) || providerOrder.indexOf(a) - providerOrder.indexOf(b)).map(provider => ({ provider, class: DEFAULT_MODELS[provider]?.fast?.length ? 'fast' : strongest(provider), enabled: !(onlineAlternative && subscriptionProviders.has(provider)) })),
    classes,
    followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, subconscious: false, local: true },
    neverUse: [],
  };
}

/**
 * Whether an existing same-agent mapping may be reused for a requested registration. An unmarked
 * (owner-saved or settled) mapping is authoritative; a marked one belongs to exactly one pending
 * publication and is never adopted for another, so a stale package pin cannot become owner settings.
 */
export function reusableForPublication(existing: WorkerModelBinding, requested?: { fileId: string; versionId: string }): boolean {
  const marker = existing.pendingPublication;
  return !marker || (!!requested && marker.fileId === requested.fileId && marker.versionId === requested.versionId);
}
export const STALE_PUBLICATION_MAPPING = 'An unsettled package model mapping from another publication exists; it was preserved for the owner to resolve in AI Models.';
export const STALE_FILE_PUBLICATION = 'This agent\'s model mapping changed while its file publication was applied; the newer mapping was preserved and the publication will be checked again.';

export function canonicalProviderId(provider: string): string {
  const normalized = String(provider || '').trim().toLowerCase();
  const aliases: Record<string, string> = { 'claude code': 'claude-code', 'open ai': 'openai', xai: 'grok', moonshot: 'kimi' };
  return aliases[normalized] || normalized.replace(/_/g, '-');
}

/** Settings saved before pairs: a blocked model meant "at any effort". Effort-only blocks have no model, so they are dropped. */
function legacyNeverUse(saved: any): EditableState['neverUse'] {
  return Array.isArray(saved?.blockedModels) ? saved.blockedModels.filter((b: any) => b?.provider && b?.model).map((b: any) => ({ provider: b.provider, model: b.model, effort: 'any' })) : [];
}

function normalize(saved: Partial<EditableState>, defaults: EditableState): EditableState {
  const classes = emptyClasses();
  for (const cls of MODEL_CLASSES) classes[cls] = Array.isArray(saved.classes?.[cls]) ? saved.classes![cls] : defaults.classes[cls];
  const normalized: EditableState = {
    agentsList: Array.isArray(saved.agentsList) ? saved.agentsList : defaults.agentsList,
    subconsciousList: Array.isArray(saved.subconsciousList) ? saved.subconsciousList : defaults.subconsciousList,
    classes,
    followProviderOrder: { ...defaults.followProviderOrder, ...(saved.followProviderOrder || {}) },
    workerBindings:      copyWorkerBindings(saved.workerBindings),
    ...(saved.workerInheritance && Object.keys(saved.workerInheritance).length ? { workerInheritance: structuredClone(saved.workerInheritance) } : {}),
    neverUse: Array.isArray(saved.neverUse) ? saved.neverUse : legacyNeverUse(saved),
  };
  return new LegacyRoutingMigrator().migrate(saved, normalized);
}

async function migrateLegacy(persist: boolean): Promise<EditableState> {
  const legacy = {
    primary: await SullaSettingsModel.get('primaryProvider', ''),
    primaryModel: await SullaSettingsModel.get('activeModelId', ''),
    secondary: await SullaSettingsModel.get('secondaryProvider', ''),
    secondaryModel: await SullaSettingsModel.get('secondaryModelId', ''),
    subconscious: await SullaSettingsModel.get('subconsciousProvider', ''),
    subconsciousModel: await SullaSettingsModel.get('subconsciousModelId', ''),
  };
  const state = new LegacyRoutingMigrator().migrateLegacySettings(legacy, recommendedState(), localProviders);
  if (persist) await SullaSettingsModel.set(SETTING, state, 'json');
  return state;
}

export class ModelRouter {
  /** Optional provider-service source; tests inject one because ESM jest has no `require`. */
  constructor(private readonly providerService?: () => any) {}
  private readonly quotaGate = new ModelCliQuotaGateService();
  private readonly resolutionFailures = new ProviderResolutionFailureClassifier();
  private health = new Map<string, Health>();
  private epochs = new Map<string, number>();
  private loadedHealth = false;
  private healthLoad: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly liveSnapshot = new LiveProviderSnapshot(() =>
    postgresClient.detached(() => postgresClient.withStatementTimeout(12_000, () => this.loadLiveProviders())));
  private providerListenerAttached = false;
  private readonly clientCompatibility = new ModelCompatibilityService(provider => new ProviderClientStatus(
    () => SullaSettingsModel.get('approvedProviderCliVersions', {}),
    async provider => (await import('@pkg/backend/providerCliUpdates')).getWorkerImageCliVersion(provider),
    getCliStatus,
  ).get(provider));

  invalidateLiveProviders(): void { this.liveSnapshot.invalidate(); }

  onStatusChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private emit(): void { for (const listener of this.listeners) listener() }
  async getEditableState(readOnly = false): Promise<EditableState> {
    // A missing key in the bootstrap file says nothing about the database.
    const canMigrate = !readOnly && SullaSettingsModel.ready;
    const saved = await SullaSettingsModel.get(SETTING, null);
    return saved && typeof saved === 'object' ? normalize(saved, recommendedState()) : migrateLegacy(canMigrate);
  }

  validatePatch(patch: Partial<EditableState>): void {
    const providers = new Set(providerOrder);
    const validateRows = (rows?: RoutingRow[]) => rows?.forEach(row => {
      if (!providers.has(row.provider)) throw new Error(`Unknown model provider: ${row.provider}`);
      if (!MODEL_CLASSES.includes(row.class)) throw new Error(`Unknown model class: ${row.class}`);
      if (row.class === 'local' && !localProviders.has(row.provider)) throw new Error(`Provider ${row.provider} cannot use the local class`);
    });
    validateRows(patch.agentsList); validateRows(patch.subconsciousList);
    if (patch.classes) for (const [cls, models] of Object.entries(patch.classes)) {
      if (!MODEL_CLASSES.includes(cls as ModelClass)) throw new Error(`Unknown model class: ${cls}`);
      for (const item of models || []) {
        if (!providers.has(item.provider)) throw new Error(`Unknown model provider: ${item.provider}`);
        if (cls === 'local' && !localProviders.has(item.provider)) throw new Error(`Provider ${item.provider} cannot use the local class`);
        if (item.rule && !(item.rule.kind === 'first' || (item.rule.kind === 'contains' && typeof item.rule.text === 'string' && item.rule.text.trim() && item.rule.text.length <= 60))) {
          throw new Error(`Invalid model rule for ${ item.provider }`);
        }
        if (item.effort !== undefined && !/^[a-z]{2,10}$/.test(item.effort)) throw new Error(`Invalid effort for ${ item.provider }`);
      }
    }
    if (patch.followProviderOrder) for (const [cls, value] of Object.entries(patch.followProviderOrder)) {
      if (!MODEL_CLASSES.includes(cls as ModelClass)) throw new Error(`Unknown model class: ${ cls }`);
      if (typeof value !== 'boolean') throw new Error(`Invalid followProviderOrder value for ${ cls }`);
    }
    for (const [slug, binding] of Object.entries(patch.workerBindings ?? {})) {
      if (!slug || !binding.agentId || !Number.isInteger(binding.revision) || binding.revision < 1 || !Array.isArray(binding.candidates) || !binding.candidates.length || binding.candidates.length > (binding.modelTiers ? 100 : 10)) throw new Error('Invalid worker model mapping');
      if (binding.modelTiers) {
        const rows = tierEntries(cleanAgentModelTiers(binding.modelTiers)).map(entry => entry.candidate);
        if (rows.length !== binding.candidates.length || rows.some((row, index) => candidateKey(row) !== candidateKey(binding.candidates[index]))) throw new Error('Worker tier order and fallback list disagree.');
      }
      for (const candidate of binding.candidates) {
        if (!providers.has(candidate.provider) || !candidate.model?.trim() || (candidate.effort !== undefined && !/^[a-z]{2,10}$/.test(candidate.effort))) throw new Error('Invalid worker model candidate');
      }
    }
    for (const item of patch.neverUse || []) {
      if (!providers.has(item.provider) || !item.model || !(item.effort === 'any' || /^[a-z]{2,10}$/.test(item.effort || ''))) {
        throw new Error(`Invalid never-use pair: ${ item.provider }/${ item.model } at ${ item.effort }`);
      }
    }
  }

  private writes: Promise<unknown> = Promise.resolve();
  private serializeWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation);
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }

  async set(patch: Partial<EditableState>): Promise<EditableState> {
    this.validatePatch(patch);
    return this.serializeWrite(async() => {
      const next = normalize({ ...(await this.getEditableState()), ...patch }, recommendedState());
      await SullaSettingsModel.set(SETTING, next, 'json');
      this.invalidateLiveProviders();
      return next;
    });
  }

  /** Atomically add an owner binding without replacing another mapping or a concurrent edit. */
  async addWorkerBindingIfAbsent(slug: string, binding: WorkerModelBinding): Promise<boolean> {
    this.validatePatch({ workerBindings: { [slug]: binding } });
    return this.serializeWrite(async() => {
      const current = await this.getEditableState();
      const existing = current.workerBindings?.[slug];
      if (existing) {
        if (existing.agentId !== binding.agentId) throw new Error('A different agent already owns this worker mapping; it was preserved.');
        // Enforced here too, inside the serialized write, for a marked mapping that raced the caller's pre-check.
        if (!reusableForPublication(existing, binding.pendingPublication)) throw new Error(STALE_PUBLICATION_MAPPING);
        return false;
      }
      const workerBindings = { ...(current.workerBindings ?? {}), [slug]: binding };
      const next = normalize({ ...current, workerBindings }, recommendedState());
      await SullaSettingsModel.set(SETTING, next, 'json');
      return true;
    });
  }

  /**
   * Owner edit of one worker mapping: compare-and-set against the opened token/revision inside the
   * write serializer, touching only this slug so concurrent registrations and rollbacks survive.
   */
  async replaceWorkerBinding(
    slug: string,
    agentId: string,
    /**
     * `entry` is the stored same-slug mapping (any agent) observed before the caller's async checks;
     * null when there was none. The write applies only if that exact entry is still stored.
     */
    expected: { token: string; revision: number; entry?: { agentId: string; editToken?: string; revision: number } | null },
    next: { editToken: string; connections: Record<string, string>; candidates: ModelCandidate[]; modelTiers?: AgentModelTiers } | null,
    removeEditToken?: string,
  ): Promise<EditableState> {
    if (next) this.validatePatch({ workerBindings: { [slug]: { agentId, revision: 1, candidates: next.candidates, modelTiers: next.modelTiers } } });
    return this.serializeWrite(async() => {
      const current = await this.getEditableState();
      const previous = current.workerBindings?.[slug];
      const own = previous?.agentId === agentId ? previous : undefined;
      const inherited = current.workerInheritance?.[slug];
      const identity = own ?? (inherited?.agentId === agentId ? inherited : undefined);
      const sameEntry = expected.entry === undefined || (expected.entry === null
        ? !previous
        : !!previous && previous.agentId === expected.entry.agentId && (previous.editToken ?? '') === (expected.entry.editToken ?? '') && previous.revision === expected.entry.revision);
      if (!sameEntry || (identity?.editToken ?? '') !== expected.token || (identity?.revision ?? 0) !== expected.revision) throw new Error('These model settings changed elsewhere. Reload the agent page before saving.');
      const workerBindings = { ...(current.workerBindings ?? {}) };
      const workerInheritance: WorkerInheritanceChoices = { ...(current.workerInheritance ?? {}) };
      // A carried file provenance keeps its old revision, so the edited mapping is no longer file-owned.
      if (next) workerBindings[slug] = { editToken: next.editToken, agentId, revision: (identity?.revision ?? 0) + 1, connections: { ...next.connections }, ...(next.modelTiers ? { modelTiers: structuredClone(next.modelTiers) } : {}), candidates: next.candidates.map(row => ({ ...row })), ...(own?.filePublication ? { filePublication: { ...own.filePublication } } : {}) };
      else delete workerBindings[slug];
      // An explicit return to shared routing is an owner decision a later file publication must not undo.
      // Removing a still-unsettled registration's mapping only resolves that stale registration.
      if (next) delete workerInheritance[slug];
      else if (own && !own.pendingPublication) workerInheritance[slug] = { agentId, revision: own.revision + 1, ...(removeEditToken ? { editToken: removeEditToken } : {}) };
      const state = normalize({ ...current, workerBindings, workerInheritance }, recommendedState());
      await SullaSettingsModel.set(SETTING, state, 'json');
      return state;
    });
  }

  /**
   * Remove only a binding still owned by the exact definition that created it. With `created`,
   * remove only that exact entry: a later owner edit (new token/revision) is preserved.
   */
  async removeWorkerBindingIfOwned(slug: string, agentId: string, created?: { editToken: string; revision: number }): Promise<boolean> {
    return this.serializeWrite(async() => {
      const current = await this.getEditableState();
      const existing = current.workerBindings?.[slug];
      if (existing?.agentId !== agentId) return false;
      if (created && ((existing.editToken ?? '') !== created.editToken || existing.revision !== created.revision)) return false;
      const workerBindings = { ...current.workerBindings };
      delete workerBindings[slug];
      const next = normalize({ ...current, workerBindings }, recommendedState());
      await SullaSettingsModel.set(SETTING, next, 'json');
      return true;
    });
  }

  /** Drop the pending-publication marker from the exact entry it was written with; anything else is left alone. */
  async clearPendingPublication(slug: string, agentId: string, created: { editToken: string; revision: number }): Promise<boolean> {
    return this.serializeWrite(async() => {
      const current = await this.getEditableState();
      const existing = current.workerBindings?.[slug];
      if (!existing?.pendingPublication || existing.agentId !== agentId || (existing.editToken ?? '') !== created.editToken || existing.revision !== created.revision) return false;
      const { pendingPublication: _settled, ...settled } = existing;
      const next = normalize({ ...current, workerBindings: { ...current.workerBindings, [slug]: settled } }, recommendedState());
      await SullaSettingsModel.set(SETTING, next, 'json');
      return true;
    });
  }

  /**
   * An approved publication or local import's mapping write, compare-and-set against the exact entry the caller
   * observed (null: none). The approved publication is the newest decision for this agent, so it replaces the
   * observed entry (or an earlier return to shared routing) whoever wrote it; `next` null removes the observed
   * entry. A change made after the caller's observation fails the compare-and-set and is kept. Returns the
   * written entry's identity.
   */
  async writeFilePublishedBinding(
    slug: string,
    agentId: string,
    expected: { editToken?: string; revision: number } | null,
    next: { editToken: string; connections: Record<string, string>; candidates: ModelCandidate[]; modelTiers?: AgentModelTiers; filePublication?: { fileId: string; versionId: string }; pendingPublication?: { fileId: string; versionId: string } } | null,
    options: { recheck?: () => Promise<void>; project?: (client: PoolClient) => Promise<void>; settlePending?: { editToken: string; revision: number; fileId: string; versionId: string } } = {},
  ): Promise<{ editToken: string; revision: number } | null> {
    const revisionAfter = (expected?.revision ?? 0) + 1;
    const binding: WorkerModelBinding | undefined = next ? {
      editToken: next.editToken, agentId, revision: revisionAfter, connections: { ...next.connections },
      ...(next.modelTiers ? { modelTiers: structuredClone(next.modelTiers) } : {}), candidates: next.candidates.map(row => ({ ...row })),
      ...(next.pendingPublication ? { pendingPublication: { ...next.pendingPublication } } : {}),
      ...(next.filePublication ? { filePublication: { ...next.filePublication, revision: revisionAfter } } : {}),
    } : undefined;
    if (binding) this.validatePatch({ workerBindings: { [slug]: binding } });
    const update = (current: EditableState) => {
      const existing = current.workerBindings?.[slug];
      const settlement = options.settlePending;
      const settlingPending = !!settlement && !next?.pendingPublication &&
        !!existing?.pendingPublication && existing.agentId === agentId &&
        existing.editToken === settlement.editToken && existing.revision === settlement.revision &&
        existing.pendingPublication?.fileId === settlement.fileId && existing.pendingPublication?.versionId === settlement.versionId &&
        existing.filePublication?.fileId === settlement.fileId && existing.filePublication?.versionId === settlement.versionId &&
        (!next || (next.filePublication?.fileId === settlement.fileId && next.filePublication?.versionId === settlement.versionId));
      const same = expected === null ? !existing : !!existing && existing.agentId === agentId && (existing.editToken ?? '') === (expected.editToken ?? '') && existing.revision === expected.revision;
      if (!same) throw new Error(existing?.agentId === agentId && !reusableForPublication(existing, next?.pendingPublication) ? STALE_PUBLICATION_MAPPING : STALE_FILE_PUBLICATION);
      if (existing && !reusableForPublication(existing, next?.pendingPublication) && !settlingPending) throw new Error(STALE_FILE_PUBLICATION);
      const workerBindings = { ...(current.workerBindings ?? {}) };
      const workerInheritance: WorkerInheritanceChoices = { ...(current.workerInheritance ?? {}) };
      if (binding) {
        workerBindings[slug] = binding;
        if (workerInheritance[slug]?.agentId === agentId) delete workerInheritance[slug];
      } else delete workerBindings[slug];
      return normalize({ ...current, workerBindings, workerInheritance }, recommendedState());
    };
    return this.serializeWrite(async() => {
      await options.recheck?.();
      const current = await this.getEditableState();
      if (options.project) {
        await SullaSettingsModel.projectModelRouting(async(client, saved) => {
          const state = update(normalize(saved, recommendedState()));
          await options.project!(client);
          return state;
        });
      } else {
        await SullaSettingsModel.set(SETTING, update(current), 'json');
      }
      return binding ? { editToken: binding.editToken!, revision: binding.revision } : null;
    });
  }

  async reset(target: { section: 'agents'|'subconscious'|'classes'; class?: ModelClass }): Promise<EditableState> {
    if (target.class !== undefined && !MODEL_CLASSES.includes(target.class)) throw new Error(`Unknown model class: ${ target.class }`);
    const current = await this.getEditableState(); const defaults = recommendedState();
    if (target.section === 'agents') current.agentsList = defaults.agentsList;
    else if (target.section === 'subconscious') current.subconsciousList = defaults.subconsciousList;
    // A class reset restores the recommended models in provider order (the UI says so), so it turns
    // "Follow provider order" back on too.
    else if (target.class) {
      current.classes[target.class] = defaults.classes[target.class];
      current.followProviderOrder[target.class] = defaults.followProviderOrder[target.class];
    } else {
      current.classes = defaults.classes;
      current.followProviderOrder = defaults.followProviderOrder;
    }
    return this.set(target.section === 'agents'
      ? { agentsList: current.agentsList }
      : target.section === 'subconscious'
        ? { subconsciousList: current.subconsciousList }
        : { classes: current.classes, followProviderOrder: current.followProviderOrder });
  }

  // Health is in memory only. It is a routing hint, never a stored verdict: a restart starts every provider
  // fresh. The old build persisted hard lockouts under HEALTH_SETTING; wipe them once so they cannot strand us.
  private async loadHealth(): Promise<void> {
    if (this.loadedHealth) return;
    if (this.healthLoad) return this.healthLoad;
    let load: Promise<void>;
    load = postgresClient.detached(() => postgresClient.withStatementTimeout(12_000, async() => {
      try {
        const saved = await SullaSettingsModel.get(HEALTH_SETTING, {});
        if (!saved || typeof saved !== 'object' || Object.keys(saved).length) await SullaSettingsModel.set(HEALTH_SETTING, {}, 'json');
        this.loadedHealth = true;
      } catch { /* best effort; a later route retries an aborted or unavailable first load */ }
    })).finally(() => { if (this.healthLoad === load) this.healthLoad = null });
    this.healthLoad = load;
    return load;
  }
  /** Is this provider currently backed off? Expired entries keep their failure count so the next failure backs off longer. */
  private backedOff(provider: string, now = Date.now()): boolean { const h = this.health.get(canonicalProviderId(provider)); return !!h && h.until > now }
  private expire(): void {
    const now = Date.now(); let next = Infinity;
    for (const h of this.health.values()) if (h.until > now) next = Math.min(next, h.until);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (Number.isFinite(next)) { this.expiryTimer = setTimeout(() => { this.expiryTimer = null; this.emit(); this.expire() }, Math.max(0, next - now)); this.expiryTimer.unref?.() }
  }
  /** Record one failed turn for a provider (after its own retries). Repeated failures back it off longer. */
  attemptToken(provider: string): number { return this.epochs.get(canonicalProviderId(provider)) || 0 }
  async markFailure(provider: string, error: unknown, headers?: Record<string, string>, attemptEpoch?: number): Promise<void> {
    await this.loadHealth(); provider = canonicalProviderId(provider); const failure = classifyLLMFailure(error); const text = redactLLMFailureMessage(error);
    // A model or turn incompatibility says nothing about the provider's health.
    if (failure.kind === 'interrupted' || failure.kind === 'infrastructure' || failure.kind === 'model_unavailable' || failure.kind === 'candidate_incompatible') return;
    if (attemptEpoch !== undefined && attemptEpoch !== (this.epochs.get(provider) || 0)) return;
    const usage = failure.kind === 'quota' || failure.kind === 'rate_limit';
    const failures = (this.health.get(provider)?.failures || 0) + 1;
    const now = Date.now();
    const baseDelay = failure.kind === 'quota'
      ? Math.max(QUOTA_DEFAULT_COOLDOWN_MS, backoffMs(failures + BACKOFF_FREE_FAILURES))
      : backoffMs(failures);
    let until = now + baseDelay;
    if (usage) {
      const errorHeaders = (error as any)?.headers || (error as any)?.response?.headers || {};
      const readHeader = (name: string) => headers?.[name] || errorHeaders?.[name] || errorHeaders?.get?.(name);
      const header = readHeader('retry-after') || readHeader('x-ratelimit-reset') || readHeader('ratelimit-reset');
      const messageTime = text.match(/(?:reset|retry(?: after)?)[^\d]*(\d{10,13})/i)?.[1];
      let reset = NaN;
      if (header) reset = /^\d+$/.test(header) ? (Number(header) > 1e9 ? Number(header) * (Number(header) < 1e12 ? 1000 : 1) : now + Number(header) * 1000) : Date.parse(header);
      else if (messageTime) reset = Number(messageTime) * (Number(messageTime) < 1e12 ? 1000 : 1);
      if (Number.isFinite(reset) && reset > now) until = Math.max(until, Math.min(reset, now + PROVIDER_RESET_MAX_MS));
    }
    this.health.set(provider, { status: usage ? 'cooling' : 'error', failures, until, lastError: text });
    this.expire(); this.emit();
  }
  /** A successful turn puts the provider straight back in its normal place. */
  async markSuccess(provider: string): Promise<void> {
    await this.loadHealth(); provider = canonicalProviderId(provider);
    this.epochs.set(provider, (this.epochs.get(provider) || 0) + 1);
    if (this.health.delete(provider)) { this.expire(); this.emit() }
  }
  async clear(provider: string): Promise<void> { await this.loadHealth(); provider = canonicalProviderId(provider); if (this.health.delete(provider)) { this.expire(); this.emit() } }
  /** Clear in-memory backoff hints when provider credentials or accounts change so a fresh account does not inherit old cooldowns. */
  private resetHealthOnProviderChange(): void {
    const hadHealth = this.health.size > 0;
    for (const provider of this.health.keys()) {
      this.epochs.set(provider, (this.epochs.get(provider) || 0) + 1);
    }
    this.health.clear();
    if (hadHealth) {
      this.expire();
      this.emit();
    }
  }
  /** True while the provider is backed off. Backed-off providers are still routed, just after the healthy ones. */
  async isUnavailable(provider: string): Promise<boolean> { await this.loadHealth(); return this.backedOff(provider) }

  private async liveProviders(propagateTransientErrors = false): Promise<LiveProviderMap> {
    try {
      return await this.liveSnapshot.get();
    } catch (error) {
      if (propagateTransientErrors && this.resolutionFailures.isTransient(error)) throw error;
      return this.emptyLiveProviderMap();
    }
  }

  private emptyLiveProviderMap(): LiveProviderMap {
    return new Map(providerOrder.map(id => [id, {
      connected: false,
      connectionUnknown: false,
      models: [],
      confirmedModelIds: new Set<string>(),
      discoveryReason: 'model discovery failed',
    }] as const));
  }

  private async loadLiveProviders(): Promise<LiveProviderMap> {
    const mps = (() => { try { return this.providerService ? this.providerService() : require('../services/ModelProviderService').getModelProviderService() } catch { return null } })();
    if (!this.providerListenerAttached && mps?.onChange) {
      this.providerListenerAttached = true;
      mps.onChange(() => {
        this.resetHealthOnProviderChange();
        this.invalidateLiveProviders();
      });
    }
    let available = new Map<string, { connected: boolean; connectionUnknown: boolean; accessMethod?: ProviderAccessMethod; accessLabel?: string }>();
    try {
      available = new Map((await mps?.getAvailableProviders?.() || []).map((provider: any) => [String(provider.id), {
        connected: provider.connected === true && provider.selectable !== false && provider.accessMethod !== 'unknown',
        // Only a real lookup fault is "unknown" (still tried with authenticated
        // execution). An unconfigured or disconnected selected account also
        // reports accessMethod 'unknown' but is known unrunnable.
        connectionUnknown: provider.connectionStatus === 'unknown',
        accessMethod: provider.accessMethod as ProviderAccessMethod | undefined,
        accessLabel: typeof provider.accessLabel === 'string' ? provider.accessLabel : undefined,
      }]))
    } catch (error) {
      if (this.resolutionFailures.isTransient(error)) throw error;
      /* fail closed for non-transient discovery errors */
    }
    const entries = await Promise.all(providerOrder.map(async id => {
      const connected = available.get(id)?.connected === true;
      const connectionUnknown = available.get(id)?.connectionUnknown === true;
      let models: RoutingModelInfo[] = [];
      const confirmedModelIds = new Set<string>();
      let discoveryReason: string | undefined;
      // An unknown connection status is a lookup fault, not a disconnect: still read the validated
      // catalog so the provider can enter authenticated execution (resolve() requires an advertised model).
      if ((connected || connectionUnknown) && mps?.getModelsForProvider) {
        try {
          const catalog = await mps.getModelsForProvider(id);
          for (const model of catalog) {
            if (!model.unverified && (model.catalog ? model.catalog.state === 'fresh' : model.source !== 'shared-model-catalog')) {
              confirmedModelIds.add(String(model.id));
            }
          }
          models = catalog.map((model: any) => ({
            id:    String(model.id),
            label: String(model.name || model.label || model.id),
            ...(Array.isArray(model.efforts) ? { efforts: model.efforts } : {}),
            ...(model.defaultEffort ? { defaultEffort: String(model.defaultEffort) } : {}),
            ...(model.upgrade ? { upgrade: String(model.upgrade) } : {}),
            ...(model.unverified ? { unverified: true } : {}),
            ...(model.minimumClientVersion ? { minimumClientVersion: model.minimumClientVersion } : {}),
            ...(model.capabilities ? { capabilities: model.capabilities } : {}),
            ...(model.selectionMode ? { selectionMode: model.selectionMode } : {}),
          }));
          if (!models.length) discoveryReason = 'No validated Cloud catalog models available (or private endpoint unavailable)';
        } catch (error) {
          discoveryReason = 'model discovery failed';
        }
      }
      return [id, { connected, connectionUnknown, accessMethod: available.get(id)?.accessMethod, accessLabel: available.get(id)?.accessLabel, models, confirmedModelIds, discoveryReason }] as const;
    }));
    return new Map(entries);
  }

  /** Reopen the inherited worker on its last selection using its original authentication path. */
  async checkInheritedResume(candidate: ModelCandidate, timing?: ProviderResolutionTimingContext): Promise<ModelCandidate> {
    const [settings, live] = await Promise.all([
      this.measure(timing, 'modelRouter.settings.read', () => this.getEditableState()),
      this.measure(timing, 'modelRouter.liveProviderCatalog.lookup', () => this.liveProviders(Boolean(timing))),
    ]);
    const provider = live.get(candidate.provider);
    if (!provider?.connected && !provider?.connectionUnknown) throw new InheritedModelUnavailableError(candidate, 'disconnected');
    if (isPairBlocked(settings.neverUse, candidate.provider, candidate.model, effectiveEffort(candidate, provider?.models ?? []))) throw new InheritedModelUnavailableError(candidate, 'blocked');
    // Empty and unverified lists are not evidence that an inherited selection was
    // removed: they can mean discovery is temporarily unavailable. Only a
    // connected provider with validated catalog entries can disprove the old route.
    const catalogConfirmed = provider?.connected === true && provider.confirmedModelIds.size > 0;
    if (catalogConfirmed) {
      const advertised = provider.models.find(model => model.id === candidate.model);
      if (!advertised) throw new InheritedModelUnavailableError(candidate, 'model-unavailable');
      if (provider.confirmedModelIds.has(advertised.id) && candidate.effort && advertised.efforts && !advertised.efforts.some(effort => effort.id === candidate.effort)) {
        throw new InheritedModelUnavailableError(candidate, 'effort-unavailable');
      }
    }
    return candidate;
  }


  /** Snapshot soft health once at launch; a resumed selection never jumps backwards. */
  async workerLaunchCandidates(candidates: ModelCandidate[], readOnly = false): Promise<ModelCandidate[]> {
    if (!readOnly) await this.loadHealth();
    return [...candidates.filter(row => !this.backedOff(row.provider)), ...candidates.filter(row => this.backedOff(row.provider))];
  }

  async resolve(
    target: ModelRouteTarget,
    choice: AgentModelChoice = { mode: 'list' },
    previewState?: EditableState,
    runtimeState?: unknown,
    timing?: ProviderResolutionTimingContext,
  ): Promise<ModelCandidate[]> {
    const state = previewState ?? await this.measure(timing, 'modelRouter.settings.read', () => this.getEditableState());
    const pinned = choice.mode === 'pin'
      ? { provider: canonicalProviderId(choice.provider), model: choice.model, ...(choice.effort !== undefined ? { effort: choice.effort } : {}) }
      : null;
    if (pinned) {
      const quota = await this.measure(timing, 'modelRouter.quotaGate.check', () => this.quotaGate.check(pinned.provider, runtimeState));
      if (quota.decision.blocked) {
        this.throwQuotaWait(quota.decision, runtimeState);
      }
    }
    const live = await this.measure(timing, 'modelRouter.liveProviderCatalog.lookup', () => this.liveProviders(Boolean(timing)));
    // A human's explicit selector choice is a hard route boundary. Recovery may retry this
    // exact route, but it must never substitute a configured alternate provider or model.
    if (pinned) {
      const provider = live.get(pinned.provider);
      if (!provider?.connected && !provider?.connectionUnknown) throw new Error(`Provider ${ pinned.provider } is not connected for the selected account`);
      const advertised = provider?.models.find(model => model.id === pinned.model);
      if (!advertised) throw new Error(`Model ${ pinned.provider }/${ pinned.model } is unavailable in the validated catalog; saved pin retained`);
      await this.measure(timing, 'modelRouter.clientCompatibility.assertClient', () => this.clientCompatibility.assertClient(pinned.provider, advertised));
      if (pinned.effort !== undefined) {
        const levels = live.get(pinned.provider)?.models.find(model => model.id === pinned.model)?.efforts;
        if (!levels?.some(level => level.id === pinned.effort)) {
          throw new Error(`Requested effort "${ pinned.effort }" is not advertised for ${ pinned.provider }/${ pinned.model }. Choose an advertised effort, or omit effort for the default.`);
        }
      }
      return [pinned];
    }
    // Rules pick from the live lists; never-use models are skipped everywhere except an explicit pin above.
    const liveModels = new Map([...live].map(([id, p]) => [id, p.models] as const));
    const classes = applyRules(state.classes, liveModels, state.neverUse).classes;
    const startClass: ModelClass = choice.mode === 'class'
      ? choice.class
      : target === 'subconscious' ? 'subconscious' : 'standard';
    if (!previewState) await this.measure(timing, 'modelRouter.providerHealth.load', () => this.loadHealth());
    return this.resolveClassChain(startClass, classes, state, live, !previewState, runtimeState, timing);
  }

  private async resolveClassChain(
    startClass: ModelClass,
    classes: Record<ModelClass, ClassModel[]>,
    state: EditableState,
    live: LiveProviderMap,
    allowHealthClear: boolean,
    runtimeState?: unknown,
    timing?: ProviderResolutionTimingContext,
  ): Promise<ModelCandidate[]> {
    const now = Date.now();
    const skipped: string[] = [];
    const quotaBlocked: Extract<QuotaGateDecision, { blocked: true }>[] = [];

    for (const cls of classFallbackChain(startClass)) {
      const source = classes[cls] ?? [];
      if (!source.length) continue;

      const { healthy, backedOff, skipped: classSkipped, blocked: classBlocked } = await this.filterClassCandidates(
        source,
        state.neverUse,
        live,
        now,
        runtimeState,
        timing,
      );
      if (healthy.length + backedOff.length > 0) {
        // If every connected candidate is backed off, health has stopped being useful. Reset it so the next
        // message starts from the configured top rather than preserving a de-facto lockout.
        if (allowHealthClear && !healthy.length && backedOff.length) {
          this.health.clear();
          this.expire();
          this.emit();
          return backedOff;
        }
        return [...healthy, ...backedOff];
      }
      skipped.push(...classSkipped);
      quotaBlocked.push(...classBlocked);
    }

    if (quotaBlocked.length) this.throwQuotaWait(quotaBlocked[0], runtimeState);
    // Nothing runnable is a failure that names its causes, not a silent fallback.
    if (skipped.length) throw new Error(`No configured model can run: ${ skipped.join('; ') }`);
    return [];
  }

  private async filterClassCandidates(
    source: ClassModel[],
    neverUse: EditableState['neverUse'],
    live: LiveProviderMap,
    now: number,
    runtimeState?: unknown,
    timing?: ProviderResolutionTimingContext,
  ): Promise<{
    healthy: ModelCandidate[];
    backedOff: ModelCandidate[];
    skipped: string[];
    blocked: Extract<QuotaGateDecision, { blocked: true }>[];
  }> {
    const quotaFiltered = await this.measure(timing, 'modelRouter.quotaGate.filterCandidates', () => this.quotaGate.filterCandidates(source, runtimeState));
    // Every connected provider stays in the result. Backed-off providers keep their relative order but move
    // behind the healthy ones, so they are still tried as a last resort instead of producing "no provider".
    const healthy: ModelCandidate[] = [];
    const backedOff: ModelCandidate[] = [];
    const skipped: string[] = [];
    for (const item of quotaFiltered.candidates) {
      const provider = live.get(item.provider);
      // Discovery is advisory; unknown status still enters authenticated execution.
      if (!provider?.connected && !provider?.connectionUnknown) continue;
      const advertised = provider?.models.find(model => model.id === item.model);
      if (!advertised) continue;
      // One provider's missing or outdated CLI must not sink the whole list: record why and try the next row.
      const incompatible = await this.measure(timing, 'modelRouter.clientCompatibility.assertClient', () => this.clientCompatibility.assertClient(item.provider, advertised))
        .then(() => undefined, (error: unknown) => {
          return redactLLMFailureMessage(error);
        });
      if (incompatible) {
        skipped.push(`${ item.provider }/${ item.model }: ${ incompatible }`);
        console.warn(`[ModelRouter] skipped ${ item.provider }/${ item.model }: ${ incompatible }`);
        continue;
      }
      // A never-use pair is skipped whole: that model is never run at that effort.
      if (isPairBlocked(neverUse, item.provider, item.model, effectiveEffort(item, provider?.models ?? []))) continue;
      const candidate: ModelCandidate = { provider: item.provider, model: item.model, ...(item.effort ? { effort: item.effort } : {}) };
      if ([...healthy, ...backedOff].some(x => x.provider === candidate.provider && x.model === candidate.model)) continue;
      (this.backedOff(candidate.provider, now) ? backedOff : healthy).push(candidate);
    }
    return { healthy, backedOff, skipped, blocked: quotaFiltered.blocked };
  }

  private throwQuotaWait(
    decision: Extract<QuotaGateDecision, { blocked: true }>,
    runtimeState?: unknown,
  ): never {
    const metadata = runtimeState && typeof runtimeState === 'object'
      ? (runtimeState as { metadata?: Record<string, unknown> }).metadata
      : undefined;
    const source = typeof metadata?.source === 'string' ? metadata.source
      : typeof metadata?.wakeSource === 'string' ? metadata.wakeSource
        : typeof metadata?.inputSource === 'string' ? metadata.inputSource : undefined;
    this.quotaGate.logRefusal(decision, source, line => console.warn(line));
    throw this.quotaGate.refusal(decision);
  }

  private measure<T>(timing: ProviderResolutionTimingContext | undefined, step: string, work: () => Promise<T>): Promise<T> {
    return timing ? timing.timer.measure(step, work, timing.signal, timing.depth ?? 1) : work();
  }

  /**
   * Refresh models: re-fetch every connected provider's list past its cache, re-resolve rules,
   * and record what changed since the previous check.
   */
  async refreshCatalog(): Promise<ModelCatalogReport> {
    const [{ refreshAntigravityStatus }, { grokModelCatalog }] = await Promise.all([
      import('../tools/models/shared'),
      import('./GrokModelCatalog'),
    ]);
    refreshAntigravityStatus();
    grokModelCatalog.clear();
    const { sharedModelCatalog } = await import('./sharedModelCatalog');
    await sharedModelCatalog.refreshNow();
    this.invalidateLiveProviders();
    const live = await this.liveProviders();
    const lists: Record<string, string[]> = {};
    const checks: NonNullable<ModelCatalogReport['checks']> = [];
    for (const [id, p] of live) {
      if (!p.connected) continue;
      const reported = p.models.filter(model => !model.unverified && !['claude-code', 'codex', 'cursor', 'opencode', 'antigravity', 'grok'].includes(model.id));
      // Codex and Antigravity Auto sentinels are valid selectable CLI routes; they are intentionally
      // excluded from concrete catalog diffs, but must not turn a successful refresh
      // into an unavailable-provider error. Auto-only after a failed live lookup is still a failure.
      const autoAvailable = (id === 'codex' || id === 'antigravity') && !p.discoveryReason && p.models.some(model => model.id === id);
      const reason = p.discoveryReason || (reported.length || autoAvailable ? undefined : 'provider returned no selectable models');
      checks.push({ provider: id, status: reported.length || autoAvailable ? 'refreshed' : 'unavailable', ...(reason ? { reason } : {}) });
      if (reported.length) lists[id] = p.models.map(m => m.id);
    }
    const saved = await SullaSettingsModel.get(CATALOG_SETTING, null) as { lists?: Record<string, string[]> } | null;
    const { added, removed } = compareCatalogs(saved?.lists || {}, lists);
    const state = await this.getEditableState();
    const { classes, moved } = applyRules(state.classes, new Map([...live].filter(([id]) => !!lists[id]).map(([id, p]) => [id, p.models] as const)), state.neverUse);
    if (moved.length) await this.set({ classes });
    const report: ModelCatalogReport = { checkedAt: new Date().toISOString(), added, removed, moved, checks };
    await SullaSettingsModel.set(CATALOG_SETTING, { lists: { ...(saved?.lists || {}), ...lists }, report }, 'json');
    return report;
  }

  async catalogReport(): Promise<ModelCatalogReport> {
    const saved = await SullaSettingsModel.get(CATALOG_SETTING, null) as { report?: ModelCatalogReport } | null;
    return saved?.report || { checkedAt: null, added: [], removed: [], moved: [] };
  }

  async providerInfo(readOnly = false): Promise<RoutingProviderInfo[]> {
    if (!readOnly) await this.loadHealth();
    const live = await this.liveProviders(); const now = Date.now();
    return providerOrder.map(id => {
      const h = this.backedOff(id, now) ? this.health.get(id) : undefined;
      const current = live.get(id);
      const connected = current?.connected === true;
      const accessMethod = current?.accessMethod;
      return {
        id,
        name: id,
        connected,
        ...(accessMethod ? { accessMethod } : {}),
        ...(current?.accessLabel ? { accessLabel: current.accessLabel } : {}),
        local: localProviders.has(id),
        subscription: accessMethod ? isSubscriptionAccess(accessMethod) : subscriptionProviders.has(id),
        status: current?.connectionUnknown ? 'error' : !connected ? 'disconnected' : h?.status || 'ready',
        coolingUntil: h?.status === 'cooling' ? new Date(h.until).toISOString() : null,
        lastError: current?.connectionUnknown ? 'Connection status is temporarily unavailable; authentication is checked when starting a model.' : h?.lastError || null,
        models: current?.models.length ? current.models : [],
      };
    });
  }
}

export const modelRouter = new ModelRouter();
