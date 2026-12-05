// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Per-account AI access policy for vault credentials (the `llm_access` field).
 *
 *   none      — AI cannot see or use the credential
 *   metadata  — AI sees non-secret fields only
 *   autofill  — AI may use it through Sulla-controlled paths (browser autofill,
 *               native tools) but never receives the secret value
 *   full      — AI may read and use every value
 *
 * The level is chosen by the human. Agents must never be able to raise it,
 * and must not be able to route a secret into code they author (functions,
 * workflow steps) unless the account allows it.
 */

import { agentPolicyFromLegacyLlmAccess } from '../../../../packages/vault-crypto/src/itemSchema.js';
import { AgentPolicyGate } from '../../../../services/sulla-vault/src/localAuthority/AgentPolicyGate.js';
import { resolveAgentIdentity, type AgentIdentityMetadata } from '../utils/agentIdentity';

export type LlmAccessLevel = 'none' | 'metadata' | 'autofill' | 'full';

/** Properties only the human (UI) may write; agent tools must refuse them. */
export const AGENT_PROTECTED_PROPERTIES: readonly string[] = Object.freeze(['llm_access']);

/** Integrations that hold human login passwords rather than service API keys. */
const HUMAN_LOGIN_INTEGRATIONS: readonly string[] = Object.freeze(['website']);

export function resolveLlmAccess(stored: string | null | undefined): LlmAccessLevel {
  return stored === 'none' || stored === 'metadata' || stored === 'full' ? stored : 'autofill';
}

/**
 * May a secret from this account be injected into agent-authored code
 * (function env vars, workflow capability tokens)? Such code can print the
 * value back to the agent, so this is equivalent to "the AI can read it".
 *
 *   - none / metadata: never.
 *   - website logins: only with full access (autofill means "never see").
 *   - service integrations (API keys) at autofill: allowed — that is the
 *     documented "use for tool integrations" meaning of autofill.
 */
export function mayInjectSecretIntoAgentCode(integrationId: string, level: LlmAccessLevel): boolean {
  if (level === 'none' || level === 'metadata') return false;
  if (HUMAN_LOGIN_INTEGRATIONS.includes(integrationId)) return level === 'full';

  return true;
}

/**
 * The one place agent tools turn a stored `llm_access` value into the level a
 * specific agent gets. It applies the same rule the vault broker uses
 * (`AgentPolicyGate`, backed by `@sulla/domain` AgentAccessPolicy), including the item's agent allow-list: an empty or
 * absent list allows every agent, a non-empty list only the listed agents
 * (owner decision 2026-11-11). An agent outside the list gets `none`.
 */
export class AgentCredentialAccess {
  constructor(private readonly gate: AgentPolicyGate = AgentPolicyGate.shared()) {}

  levelFor(input: { storedLevel: string | null | undefined; agentId: string; agents?: readonly string[] | null }): LlmAccessLevel {
    const level = resolveLlmAccess(input.storedLevel);
    if (level === 'none') return 'none';
    const policy = { ...agentPolicyFromLegacyLlmAccess(level), agents: [...(input.agents ?? [])] };

    return this.gate.allows(policy, { agentId: input.agentId, level: 'metadata' }).allowed ? level : 'none';
  }

  /**
   * The calling agent's id for vault policy checks. It is the same identity the vault stamps on
   * agent writes: the verified broker claim (executionContext.agent_id) when the tool has one,
   * otherwise the graph identity the broker context is issued from (agentId, then wsChannel).
   * routedAgentId is a chat-routing hint, not an identity, so it is never used here.
   */
  agentIdFrom(
    metadata: AgentIdentityMetadata | null | undefined,
    executionContext?: { agent_id?: unknown } | null,
  ): string {
    const verified = typeof executionContext?.agent_id === 'string' ? executionContext.agent_id.trim() : '';
    return verified || resolveAgentIdentity(metadata) || 'sulla';
  }

  /** Human-owned website logins never use the legacy implicit `sulla` principal. */
  attributableAgentIdFrom(
    metadata: AgentIdentityMetadata | null | undefined,
    executionContext?: { agent_id?: unknown } | null,
  ): string | null {
    const verified = typeof executionContext?.agent_id === 'string' ? executionContext.agent_id.trim() : '';
    if (verified) return /^[A-Za-z0-9_.:-]{1,80}$/.test(verified) ? verified : null;
    const graphIdentity = resolveAgentIdentity(metadata);
    return graphIdentity && /^[A-Za-z0-9_.:-]{1,80}$/.test(graphIdentity) ? graphIdentity : null;
  }
}
