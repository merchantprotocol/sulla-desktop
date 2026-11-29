// SPDX-License-Identifier: GPL-2.0-or-later
import { candidateKey, cleanAgentModelTiers, resolveTierEntries, tierEntries } from '../languagemodels/agentModelTiers';
import { modelRouter, type ModelCandidate } from '../languagemodels/modelRouter';
import { effectiveModelChoice, isAgentModelChoice } from '../languagemodels/threadModelChoice';
import { captureWorkerRoute, WorkerCatalogUnavailable, type WorkerModelBinding } from '../languagemodels/workerModelBindings';
import { agentDefinitionService } from './AgentDefinitionService';
import { isActiveAgent } from './AgentDirectoryService';
import { isWorkerAccountTemporarilyUnavailable, workerModelRouting } from './WorkerModelRouting';

import type { EditableRoutingState, RoutingProviderInfo } from '../languagemodels/modelRoutingTypes';
import type { AgentPreviewRequest, ModelLaunchPreview, ModelLaunchPreviewReason } from '../../shared/modelLaunchPreview';

interface PreviewContext {
  binding?: WorkerModelBinding;
  reason?: ModelLaunchPreviewReason;
  ignoreSaved?: boolean;
  slot?: 'agents' | 'subconscious';
}

/** One settings read and one account check per provider across every step of a plan. */
export class LaunchPreviewSession {
  private readonly accounts = new Map<string, Promise<Record<string, string>>>();
  constructor(private readonly providers: RoutingProviderInfo[], private readonly settings: EditableRoutingState) {}

  private account = (candidate: ModelCandidate) => {
    let read = this.accounts.get(candidate.provider);
    if (!read) {
      read = workerModelRouting.subscriptionConnections([candidate]);
      this.accounts.set(candidate.provider, read);
    }
    return read;
  };

  async preview(input: AgentPreviewRequest, context: PreviewContext = {}): Promise<ModelLaunchPreview> {
    const agent = input.slug;
    try {
      const id = input.agentId || 'unsaved';
      const key = agent || 'unsaved';
      const stored = input.agentId && agent ? this.settings.workerBindings?.[agent] : undefined;
      let binding = context.binding ?? (!context.ignoreSaved && stored && stored.agentId === id ? stored : undefined);
      if (input.modelTiers === null) binding = undefined;
      if (input.modelTiers) {
        const modelTiers = cleanAgentModelTiers(input.modelTiers);
        const candidates = tierEntries(modelTiers).map(row => row.candidate);
        // An unsaved draft has no approved account yet. Read the same subscriptions a save would approve.
        const firstByProvider = new Map(candidates.map(row => [row.provider, row]));
        const accounts = await Promise.all([...firstByProvider.values()].map(this.account));
        binding = { agentId: id, revision: 1, modelTiers, candidates, connections: Object.assign({}, ...accounts) };
      }
      if (binding) {
        const sourceReason: ModelLaunchPreviewReason = context.reason ?? { code: input.modelTiers ? 'source-draft-model-tiers' : binding.modelTiers ? 'source-saved-model-tiers' : 'source-saved-model-order' };
        if (binding.pendingPublication) return { agent, status: 'waiting', reasons: [{ code: 'pending-publication' }], candidates: [] };
        const route = captureWorkerRoute(key, id, { [key]: binding });
        if (!route) throw new Error('The assigned agent has changed. Choose the agent again.');
        await workerModelRouting.orderNewRoute(route, undefined, this.providers);
        const candidates = await workerModelRouting.resolveRouteOnce(route, { settings: this.settings, providers: this.providers, account: this.account });
        const eligible = new Set(candidates.map(candidateKey));
        const reasons = route.modelTiers ? resolveTierEntries(route.modelTiers, route.candidates.map((candidate, index) =>
          ({ candidate, tier: route.candidateTiers![index] })), this.providers, this.settings.neverUse).skipped : [];
        const byKey = new Map(reasons.map(row => [candidateKey(row.candidate), row.code]));
        const skippedChoices = route.candidates.filter(row => !eligible.has(candidateKey(row))).map(candidate => ({
          candidate, reasonCode: byKey.get(candidateKey(candidate)) ?? 'route-filtered' as const,
        }));
        const skipped = skippedChoices.length;
        const reordered = route.candidates[0].provider !== binding.candidates[0].provider;
        const previewReasons: ModelLaunchPreviewReason[] = [sourceReason,
          ...(reordered ? [{ code: 'provider-backoff' as const }] : []),
          ...(skipped ? [{ code: 'choices-skipped' as const, args: { count: skipped } }] : [])];
        const requestedHead = route.candidates[route.selected];
        const launchRequestPolicy = context.binding ? (eligible.has(candidateKey(requestedHead))
          ? { code: 'exact-model-required' as const, candidate: requestedHead }
          : { code: 'first-choice-unavailable' as const, candidate: requestedHead }) :
          binding.modelTiers ? { code: 'override-policy' as const, policy: binding.modelTiers.allowLaunchOverride ?? 'any' } : undefined;
        return { agent, status: 'ready', reasons: previewReasons, candidates, launchRequestPolicy, ...(skipped ? { skipped: skippedChoices } : {}) };
      }
      if (input.choice && !isAgentModelChoice(input.choice)) throw new Error('Invalid agent model choice.');
      const choice = effectiveModelChoice({ agentChoice: input.choice });
      const slot = context.slot ?? 'agents';
      const candidates = await modelRouter.resolve(slot, choice, this.settings);
      const sourceReason: ModelLaunchPreviewReason = context.reason ?? (choice.mode === 'class' ? { code: 'source-model-class', args: { classId: choice.class, slot } } :
        choice.mode === 'pin' ? { code: 'source-model-pin', args: { providerId: choice.provider, modelId: choice.model } } : { code: 'source-shared-model-list', args: { slot } });
      const previewReasons: ModelLaunchPreviewReason[] = [sourceReason];
      if (!candidates.length) {
        // TurnProviderResolver consults the slot default if a class resolves empty. A container
        // must still initialize before the graph can use that service. Only its first model is retained.
        const [fallback] = choice.mode === 'class' ? await modelRouter.resolve(slot, { mode: 'list' }, this.settings) : [];
        if (fallback) return { agent, status: 'deferred', reasons: [...previewReasons, { code: 'fallback-to-shared-list', args: { slot } }], candidates: [fallback] };
        return { agent, status: 'blocked', reasons: [...previewReasons, { code: 'no-eligible-model', args: { choiceMode: choice.mode, slot } }], candidates: [] };
      }
      if (choice.mode === 'pin' && !this.providers.some(row => row.id === candidates[0].provider && row.connected)) {
        return { agent, status: 'waiting', reasons: [...previewReasons, { code: 'provider-connection-unavailable', args: { providerId: candidates[0].provider } }], candidates };
      }
      return { agent, status: 'ready', reasons: previewReasons, candidates };
    } catch (error) {
      return { agent, status: error instanceof WorkerCatalogUnavailable || isWorkerAccountTemporarilyUnavailable(error) ? 'waiting' : 'blocked',
        reasons: [...(context.reason ? [context.reason] : []), { code: 'route-unavailable' }], candidates: [] };
    }
  }
}

export async function previewAgentModel(input: AgentPreviewRequest): Promise<ModelLaunchPreview> {
  if (!input || typeof input !== 'object') throw new Error('MODEL_PREVIEW_INVALID_REQUEST');
  const [providers, settings, definition] = await Promise.all([
    modelRouter.providerInfo(true), modelRouter.getEditableState(true),
    input.agentId && input.slug ? agentDefinitionService.findBySlug(input.slug) : undefined,
  ]);
  if (input.agentId && (!definition || definition.id !== input.agentId || !isActiveAgent(definition))) {
    return { status: 'blocked', agent: input.slug, candidates: [], reasons: [{ code: 'agent-unavailable', ...(input.slug ? { args: { agentSlug: input.slug } } : {}) }] };
  }
  return new LaunchPreviewSession(providers, settings).preview({ ...input, choice: input.choice ?? definition?.model_choice ?? undefined });
}
