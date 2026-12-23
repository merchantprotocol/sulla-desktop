// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Preferences → AI models → Defaults: who answers a new chat when no agent is picked, and who runs the
 * heartbeat. Approved mockup: Projects/sulla-desktop/mockups/model-routing (Jonathon, 2026-11-02).
 */

import type { AgentModelChoice } from './modelRoutingTypes';

/** `agent`: that agent runs with its own Model setting. `model`: the row's shipped default agent runs on `choice`. */
export type ModelDefaultChoice =
 | { kind: 'agent'; agentId: string; modelChoice?: AgentModelChoice }
 | { kind: 'model'; choice: AgentModelChoice };

/** The legacy stored Heartbeat shape, accepted only while migrating existing settings. */
export interface LegacyHeartbeatDefaultChoice {
 agentId: string;
 modelChoice: AgentModelChoice;
}

/** Compatibility name for consumers that describe the Heartbeat row's default value. */
export type HeartbeatDefaultChoice = ModelDefaultChoice;

export type ModelDefaultValue = ModelDefaultChoice;

export interface ModelDefaults {
 chat: ModelDefaultChoice;
 heartbeat: ModelDefaultChoice;
}

export type ModelDefaultKey = keyof ModelDefaults;
export const MODEL_DEFAULT_KEYS: readonly ModelDefaultKey[] = ['chat', 'heartbeat'];

export interface HeartbeatLastSkip {
 at: string;
 reason: string;
 providerId?: string;
}

/** One enabled agent in Defaults; each row chooses its own preferred first item. */
export interface DefaultAgentOption {
 slug: string;
 name: string;
 whenToCall: string;
 /** The agent's own Model setting, so the card can show what it resolves to. */
 modelChoice: AgentModelChoice;
 /** Whether the definition has a model choice of its own, rather than inheriting the Heartbeat default. */
 hasModelChoice: boolean;
}

export interface ModelDefaultsState {
 defaults: ModelDefaults;
 /** What Reset to default restores. */
 recommended: ModelDefaults;
 agents: DefaultAgentOption[];
 /** The latest skipped wake, but only if it happened after the latest completed wake. */
 heartbeatLastSkip?: HeartbeatLastSkip;
}

export const MODEL_DEFAULTS_IPC = {
 get: 'model-defaults:get', // () => ModelDefaultsState
 set: 'model-defaults:set', // (patch: Partial<ModelDefaults>) => ModelDefaultsState
 reset: 'model-defaults:reset', // () => ModelDefaultsState
} as const;

export const MODEL_DEFAULTS_CHANGED = 'model-defaults:changed' as const;

export function sameModelChoice(a: AgentModelChoice, b: AgentModelChoice): boolean {
 if (a.mode !== b.mode) return false;
 if (a.mode === 'class' && b.mode === 'class') return a.class === b.class;
 if (a.mode === 'pin' && b.mode === 'pin') return a.provider === b.provider && a.model === b.model;
 return true;
}

export function sameModelDefault(a: ModelDefaultValue, b: ModelDefaultValue): boolean {
 if (a.kind === 'agent' && b.kind === 'agent') {
  return a.agentId === b.agentId
   && ((!a.modelChoice && !b.modelChoice)
    || (!!a.modelChoice && !!b.modelChoice && sameModelChoice(a.modelChoice, b.modelChoice)));
 }
 if (a.kind === 'model' && b.kind === 'model') return sameModelChoice(a.choice, b.choice);
 return false;
}

/** True when both rows already equal the recommended defaults (Reset to default is disabled then). */
export function sameModelDefaults(a: ModelDefaults, b: ModelDefaults): boolean {
 return MODEL_DEFAULT_KEYS.every(key => sameModelDefault(a[key], b[key]));
}
