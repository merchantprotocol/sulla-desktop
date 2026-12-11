// SPDX-License-Identifier: GPL-2.0-or-later
import { supportsWorkerSubscription } from '@pkg/shared/providerAccess';

import type { ModelCandidate } from '@pkg/agent/languagemodels/modelRouter';
import type { AgentModelChoice, ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import type { WorkerInheritanceChoice, WorkerModelBinding } from '@pkg/agent/languagemodels/workerModelBindings';

/** One editor for the existing definition and its installation-owned execution selection. */
export class AgentModelConfiguration {
  private opened?: WorkerModelBinding;
  private inherited?: WorkerInheritanceChoice;
  /**
   * disabledDefinition: this exact saved, non-archived definition is disabled, so it is absent from the
   * runnable workers list but its owner may still configure its mapping. It does not make it runnable.
   */
  constructor(readonly id: string, readonly slug: string, state: ModelRoutingState | null, private readonly originalChoice?: AgentModelChoice, private readonly disabledDefinition = false) { this.adopt(state) }
  adopt(state: ModelRoutingState | null): void {
    const binding = state?.workerBindings?.[this.slug];
    this.opened = binding?.agentId === this.id ? JSON.parse(JSON.stringify(binding)) : undefined;
    const inherited = state?.workerInheritance?.[this.slug];
    this.inherited = !this.opened && inherited?.agentId === this.id ? JSON.parse(JSON.stringify(inherited)) : undefined;
  }

  choice(fallback: AgentModelChoice): AgentModelChoice {
    const row = this.opened?.candidates[0];
    return row ? { mode: 'pin', provider: row.provider, model: row.model, ...(row.effort ? { effort: row.effort } : {}) } : fallback;
  }

  fallbacks(): ModelCandidate[] { return JSON.parse(JSON.stringify(this.opened?.candidates.slice(1) ?? [])) }
  usesBinding(choice: AgentModelChoice, state: ModelRoutingState | null): boolean {
    const binding = state?.workerBindings?.[this.slug];
    const sameDefinitionBinding = binding?.agentId === this.id;
    const unboundWorkerDefinition = !binding && (this.disabledDefinition || state?.workers?.some(worker => worker.id === this.id && worker.slug === this.slug));
    const accessMethod = choice.mode === 'pin' ? state?.providers?.find(provider => provider.id === choice.provider)?.accessMethod : undefined;
    return !!(sameDefinitionBinding || unboundWorkerDefinition) && choice.mode === 'pin' && supportsWorkerSubscription(choice.provider, accessMethod);
  }

  private validateCandidates(choice: AgentModelChoice, fallbacks: readonly ModelCandidate[]): void {
    const candidates = choice.mode === 'pin'
      ? [{ provider: choice.provider, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) }, ...fallbacks]
      : fallbacks;
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate.provider?.trim() || !candidate.model?.trim()) throw new Error('Every model route needs a provider and model.');
      if (candidate.effort !== undefined && !/^[a-z][a-z0-9_-]{1,31}$/.test(candidate.effort)) throw new Error('A model route has an invalid effort value.');
      const key = `${ candidate.provider }\u0000${ candidate.model }\u0000${ candidate.effort ?? '' }`;
      if (seen.has(key)) throw new Error('Model routes must be unique and keep their saved order.');
      seen.add(key);
    }
  }

  change(choice: AgentModelChoice, fallbacks: ModelCandidate[], state: ModelRoutingState | null) {
    this.validateCandidates(choice, fallbacks);
    const savedChoice = this.opened?.candidates[0]
      ? { mode: 'pin' as const, provider: this.opened.candidates[0].provider, model: this.opened.candidates[0].model, ...(this.opened.candidates[0].effort ? { effort: this.opened.candidates[0].effort } : {}) }
      : this.originalChoice;
    if (JSON.stringify(choice) === JSON.stringify(savedChoice) && JSON.stringify(fallbacks) === JSON.stringify(this.opened?.candidates.slice(1) ?? [])) return undefined;
    if (!this.opened && !fallbacks.length && this.originalChoice && JSON.stringify(choice) === JSON.stringify(this.originalChoice)) return undefined;
    const closed = this.usesBinding(choice, state);
    const accessMethod = state?.providers?.find(provider => provider.id === (choice.mode === 'pin' ? choice.provider : ''))?.accessMethod;
    const subscriptionPin = choice.mode === 'pin' && supportsWorkerSubscription(choice.provider, accessMethod);
    if (choice.mode === 'pin' && subscriptionPin && !closed && JSON.stringify(choice) !== JSON.stringify(this.originalChoice)) throw new Error('This exact subscription model cannot be represented by an owner worker mapping for this agent.');
    if (fallbacks.length && (!closed || !subscriptionPin)) throw new Error('Fallback models require a saved agent using a supported subscription provider. Remove the fallbacks or choose one of those providers.');
    const candidates = closed && choice.mode === 'pin' ? [{ provider: choice.provider, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) }, ...fallbacks.map(row => ({ ...row }))] : null;
    const clearInheritance = candidates === null && choice.mode === 'pin' && !!this.inherited;
    if ((!candidates && !this.opened && !clearInheritance) || JSON.stringify(candidates) === JSON.stringify(this.opened?.candidates)) return undefined;
    const authority = this.opened ?? this.inherited;
    return { slug: this.slug, agentId: this.id, expectedRevision: authority?.revision ?? 0, expectedToken: authority?.editToken ?? '', candidates, ...(clearInheritance ? { clearInheritance: true } : {}) };
  }
}
