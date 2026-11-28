// SPDX-License-Identifier: GPL-2.0-or-later
import type { ModelCandidate } from '../agent/languagemodels/modelRouter';
import type { RoutingProviderInfo } from '../agent/languagemodels/modelRoutingTypes';
import type { ModelLaunchPreviewReason, ModelLaunchPreviewSkippedReasonCode, ModelLaunchRequestPolicy } from '../shared/modelLaunchPreview';

export function previewEffort(candidate: ModelCandidate, providers?: RoutingProviderInfo[]): string {
  const model = providers?.find(row => row.id === candidate.provider)?.models.find(row => row.id === candidate.model);
  const label = (id: string) => id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1);
  if (candidate.effort) return label(candidate.effort);
  if (model?.defaultEffort) return 'Default (' + label(model.defaultEffort) + ')';
  if (candidate.provider === 'grok' && !model?.efforts?.length) return 'No effort setting';
  return 'Provider default';
}

export function previewReason({ code, args }: ModelLaunchPreviewReason): string {
  switch (code) {
  case 'pending-publication': return 'Waiting for the agent file to finish registering.';
  case 'source-draft-model-tiers': return 'Current draft ordering';
  case 'source-saved-model-tiers': return 'Saved model tiers';
  case 'source-saved-model-order': return 'Saved model order';
  case 'source-workflow-model-order': return 'Saved workflow model order';
  case 'source-chat-picker': return 'Current chat model picker';
  case 'source-chat-model-choice': return 'Saved chat model choice';
  case 'source-model-class': return 'Model class defaults';
  case 'source-model-pin': return 'Pinned model';
  case 'source-shared-model-list': return 'Shared model list';
  case 'provider-backoff': return 'Waiting for the provider to recover.';
  case 'choices-skipped': return `${ args?.count ?? 0 } choices skipped.`;
  case 'fallback-to-shared-list': return 'The agent can use the first available model from the shared list.';
  case 'no-eligible-model': return 'No available model in this route.';
  case 'provider-connection-unavailable': return 'Waiting for the pinned provider connection.';
  case 'route-unavailable': return 'Model preview is temporarily unavailable.';
  case 'agent-unavailable': return 'The selected agent is unavailable or has been replaced.';
  case 'invalid-chat-model-choice': return 'The selected chat model is unavailable.';
  case 'chat-picker-selected-model': return `The chat picker selects ${ args?.modelId ?? 'a model' } for the next message.`;
  case 'chat-picker-routed-agent': return `The chat picker routes the next message to ${ args?.agentSlug ?? 'the selected agent' }.`;
  case 'agent-undetermined-at-handoff': return 'The build lead chooses the agent at handoff.';
  case 'agent-selected-at-handoff': return 'The build lead selected the agent at handoff.';
  case 'independent-review-excludes-implementation-company': return 'Independent review excludes the implementation provider’s company.';
  }
}

export const skippedReason: Record<ModelLaunchPreviewSkippedReasonCode, string> = {
  'different-company': 'Excluded by the cross-company fallback policy',
  'never-use': 'Excluded by model settings',
  'provider-unavailable': 'Provider unavailable',
  'provider-disconnected': 'Provider disconnected',
  'catalog-unavailable': 'Model catalog unavailable',
  'model-unavailable': 'Model unavailable',
  'effort-unavailable': 'Effort unavailable',
  'route-filtered': 'Unavailable for the approved subscription or current policy',
};

export function previewPolicy(policy: ModelLaunchRequestPolicy): string {
  switch (policy.code) {
  case 'exact-model-required': return `The launch requires ${ policy.candidate.model }.`;
  case 'first-choice-unavailable': return `First choice ${ policy.candidate.model } is unavailable.`;
  case 'override-policy': return {
    never: 'Launch overrides are not allowed.',
    listed: 'Launch overrides must use a listed model.',
    any: 'Launch overrides can use any eligible model.',
  }[policy.policy];
  }
}
