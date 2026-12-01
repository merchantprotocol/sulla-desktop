// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

import type { AgentPolicy, VaultItemPlaintext } from '@sulla/vault-crypto';

/**
 * Keeps an agent-created website login's two access controls in step when the human saves it in
 * the Vault console. The Desktop fill gate reads the website properties (llm_access, agents); the
 * console edits the item's agentPolicy. Without this, a human who turns agent access off in the
 * console would still leave the creating agent able to autofill.
 *
 * Whichever control the human changed in this save wins: a changed policy (mode or level) sets
 * llm_access, otherwise a changed llm_access property sets the policy. The allow-list lives in the
 * agents property (the console has no agent picker and always sends an empty list); a non-empty
 * list in the saved policy replaces it. agentPolicy.agents is then rewritten to that allow-list.
 * A blank, empty or malformed allow-list fails closed: llm_access none and policy only_me.
 * Human-created website logins are never passed here, so their behaviour is unchanged.
 */
export class AgentWebsiteLoginPolicySync {
  constructor(private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata()) {}

  /** Only website logins carry the properties the Desktop fill gate reads. */
  governs(item: VaultItemPlaintext): boolean {
    return item.integration?.integrationId === 'website' && !!item.integration.properties;
  }

  /** Returns the item to store, with its website properties and agentPolicy in step. */
  apply(stored: VaultItemPlaintext, incoming: VaultItemPlaintext): VaultItemPlaintext {
    if (!this.governs(incoming)) return incoming;
    const properties: Record<string, string> = { ...incoming.integration!.properties };
    const storedProperties: Record<string, string> = stored.integration?.integrationId === 'website' ? stored.integration.properties ?? {} : {};
    let policy: AgentPolicy = { ...incoming.agentPolicy, agents: [...(incoming.agentPolicy.agents ?? [])] };
    const storedPolicy = stored.agentPolicy;

    const policyChanged = policy.mode !== storedPolicy?.mode || policy.level !== storedPolicy.level;
    if (policyChanged) {
      properties.llm_access = policy.mode === 'agents' ? policy.level : 'none';
    } else if (properties.llm_access !== storedProperties.llm_access) {
      policy = { ...policy, ...this.policyLevelFor(properties.llm_access) };
    }

    if (policy.agents.length && !this.sameList(policy.agents, storedPolicy?.agents ?? [])) {
      properties.agents = JSON.stringify(policy.agents);
    }
    const allowList = this.websiteLoginMetadata.agentAllowListFrom(properties.agents);
    if (Array.isArray(allowList) && allowList.length) {
      policy = { ...policy, agents: [...allowList] };
    } else {
      // A blank, empty or malformed allow-list must not widen an agent's login to every agent
      // (the gate reads an empty list that way): it means no agents, so access is off.
      properties.agents = '[]';
      properties.llm_access = 'none';
      policy = { ...policy, mode: 'only_me', agents: [] };
    }

    return { ...incoming, agentPolicy: policy, integration: { ...incoming.integration!, properties } };
  }

  /** The console policy that shows a stored llm_access value (absent means autofill). */
  private policyLevelFor(llmAccess: string | undefined): Pick<AgentPolicy, 'mode' | 'level'> {
    if (llmAccess === 'none') return { mode: 'only_me', level: 'metadata' };
    return { mode: 'agents', level: llmAccess === 'metadata' || llmAccess === 'full' ? llmAccess : 'autofill' };
  }

  private sameList(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }
}
