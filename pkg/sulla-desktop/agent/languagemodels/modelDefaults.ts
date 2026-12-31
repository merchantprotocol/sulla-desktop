// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Defaults for new chats and the heartbeat (Preferences → AI models → Defaults). Stored in the
 * `modelDefaults` setting. The old `heartbeatProvider` / `heartbeatModelId` settings are migrated on the
 * first read and left in place, so anything that still reads them keeps working.
 */

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { HeartbeatRunAuditModel } from '../database/models/HeartbeatRunAuditModel';
import { agentDefinitionService } from '../services/AgentDefinitionService';
import { resolveRoutableAgent, SULLA_ROUTE_AGENT_ID, DEFAULT_ROUTE_GRAPH_AGENT_ID, type RoutableAgent } from '../services/ChatAgentRouting';
import { isKnownProvider, modelRouter } from './modelRouter';
import { isAgentModelChoice, providerForModelId } from './threadModelChoice';
import { HeartbeatModelOwnershipPolicy } from './HeartbeatModelOwnershipPolicy';
import { captureWorkerRoute } from './workerModelBindings';
import { MODEL_DEFAULT_KEYS, sameModelDefault, type DefaultAgentOption, type LegacyHeartbeatDefaultChoice, type ModelDefaultChoice, type ModelDefaultKey, type ModelDefaults, type ModelDefaultsState } from './modelDefaultsTypes';
import type { AgentModelChoice } from './modelRoutingTypes';

export const MODEL_DEFAULTS_SETTING = 'modelDefaults';
export const HEARTBEAT_AGENT_ID = 'heartbeat';
const HEARTBEAT_DEFAULT_MIGRATION_SETTING = 'modelDefaultsHeartbeatMigratedV1';

const SULLA_WHEN_TO_CALL = 'Your everyday assistant: answers directly and hands work to the right specialist';
/** Legacy heartbeatModelId tier names → model classes. */
const LEGACY_TIERS: Record<string, AgentModelChoice> = {
  fast:     { mode: 'class', class: 'fast' },
  balanced: { mode: 'class', class: 'standard' },
  powerful: { mode: 'class', class: 'frontier' },
};

/** Shape check only (no lookups): a saved value that fails it is replaced by the default. */
export function isModelDefaultChoice(value: unknown): value is ModelDefaultChoice {
  const v = value as Record<string, unknown> | null | undefined;
  if (v?.kind === 'agent') {
    return typeof v.agentId === 'string' && !!v.agentId.trim()
      && (v.modelChoice === undefined || isAgentModelChoice(v.modelChoice));
  }
  return v?.kind === 'model' && isAgentModelChoice(v.choice);
}

/** Shape check for the legacy Heartbeat-only storage format. */
export function isLegacyHeartbeatDefaultChoice(value: unknown): value is LegacyHeartbeatDefaultChoice {
  const v = value as Record<string, unknown> | null | undefined;
  return typeof v?.agentId === 'string' && !!v.agentId.trim() && isAgentModelChoice(v.modelChoice);
}

/**
 * The heartbeat default implied by the old Heartbeat model settings, or null when they were left on
 * "default" (use the main model). Tier names become a class; an exact model id becomes a pin; a provider
 * with no model used the legacy default tier, Fast.
 */
export function legacyHeartbeatDefault(provider: unknown, model: unknown): ModelDefaultChoice | null {
  const p = typeof provider === 'string' ? provider.trim() : '';
  const m = typeof model === 'string' ? model.trim() : '';
  if (!p || p === 'default' || !isKnownProvider(p)) return null;
  const inferredProvider = providerForModelId(m);
  if (inferredProvider && inferredProvider !== p) {
    console.warn(`[modelDefaults] Ignoring legacy Heartbeat model pin: model provider ${ inferredProvider } differs from saved provider ${ p }.`);
    return null;
  }
  if (!m || m === 'default' || m === p) return { kind: 'model', choice: { ...LEGACY_TIERS.fast } };
  if (LEGACY_TIERS[m]) return { kind: 'model', choice: { ...LEGACY_TIERS[m] } };
  return { kind: 'model', choice: { mode: 'pin', provider: p, model: m } };
}

/** Shipped defaults: Sulla answers new chats; the shipped Heartbeat persona runs Heartbeat wakes. */
export async function shippedModelDefaults(): Promise<ModelDefaults> {
  return {
    chat:      { kind: 'agent', agentId: SULLA_ROUTE_AGENT_ID },
    heartbeat: { kind: 'model', choice: { mode: 'list' } },
  };
}

interface HeartbeatMigrationSettings {
  get: (property: string, defaultValue?: unknown) => Promise<unknown>;
  set: (property: string, value: unknown, cast?: string) => Promise<void>;
}

/** One-time upgrade from the former shipped Sulla heartbeat default. */
export class ModelDefaultsHeartbeatMigration {
  /** Keep the legacy Sulla assignment intact until any enabled Heartbeat agent row is routable. */
  deferredLegacySullaMigration = false;

  constructor(
    private readonly settings: HeartbeatMigrationSettings = SullaSettingsModel,
    private readonly heartbeatIsSeeded: () => Promise<boolean> = async() => Boolean(await resolveRoutableAgent(HEARTBEAT_AGENT_ID).catch(() => null)),
  ) {}

  async migrate(saved: Partial<ModelDefaults> | null, readOnly = false): Promise<Partial<ModelDefaults> | null> {
    if (await this.settings.get(HEARTBEAT_DEFAULT_MIGRATION_SETTING, false)) return null;

    const previousHeartbeat = (saved as any)?.heartbeat as unknown;
    const oldShippedDefault = isModelDefaultChoice(previousHeartbeat)
      && previousHeartbeat.kind === 'agent'
      && previousHeartbeat.agentId === SULLA_ROUTE_AGENT_ID;
    if (oldShippedDefault) {
      // Do not stamp the marker until an enabled, non-archived Heartbeat row is routable.
      if (!await this.heartbeatIsSeeded()) {
        this.deferredLegacySullaMigration = true;
        return null;
      }
      const legacy = legacyHeartbeatDefault(
        await this.settings.get('heartbeatProvider', 'default'),
        await this.settings.get('heartbeatModelId', ''),
      );
      const modelChoice = legacy?.kind === 'model' ? legacy.choice : { mode: 'list' as const };
      const migrated = {
        ...saved,
        heartbeat: { kind: 'model' as const, choice: modelChoice },
      };
      if (!readOnly) {
        await this.settings.set(MODEL_DEFAULTS_SETTING, migrated, 'json');
        await this.settings.set(HEARTBEAT_DEFAULT_MIGRATION_SETTING, true, 'boolean');
      }
      return migrated;
    }

    if (!readOnly) await this.settings.set(HEARTBEAT_DEFAULT_MIGRATION_SETTING, true, 'boolean');
    return null;
  }

  normalize(value: unknown, logConversion: boolean): ModelDefaultChoice | null {
    if (isModelDefaultChoice(value)) {
      return value.kind === 'agent'
        ? { kind: 'agent', agentId: value.agentId.trim(), ...(value.modelChoice ? { modelChoice: value.modelChoice } : {}) }
        : value;
    }
    if (!isLegacyHeartbeatDefaultChoice(value)) return null;
    if (value.agentId.trim() === HEARTBEAT_AGENT_ID) {
      if (value.modelChoice.mode === 'list') {
        if (logConversion) console.info('[modelDefaults] Converted the legacy Heartbeat list default to the Heartbeat agent choice.');
        return { kind: 'agent', agentId: HEARTBEAT_AGENT_ID, modelChoice: value.modelChoice };
      }
      if (logConversion) console.info('[modelDefaults] Converted the legacy Heartbeat agent model choice to the model default shape.');
      return { kind: 'model', choice: value.modelChoice };
    }
    if (logConversion) console.info('[modelDefaults] Converted the legacy Heartbeat assigned agent and model choice to the agent default shape.');
    return { kind: 'agent', agentId: value.agentId.trim(), modelChoice: value.modelChoice };
  }
}

export async function getModelDefaults(readOnly = false): Promise<ModelDefaults> {
  let saved = await SullaSettingsModel.get(MODEL_DEFAULTS_SETTING, null) as Partial<ModelDefaults> | null;
  const heartbeatMigration = new ModelDefaultsHeartbeatMigration();
  saved = await heartbeatMigration.migrate(saved, readOnly) ?? saved;

  const legacy = legacyHeartbeatDefault(
    await SullaSettingsModel.get('heartbeatProvider', 'default'),
    await SullaSettingsModel.get('heartbeatModelId', ''),
  );
  const legacyModelChoice = legacy?.kind === 'model' ? legacy.choice : { mode: 'list' as const };
  let heartbeat = heartbeatMigration.normalize(saved?.heartbeat, !readOnly);
  if (heartbeat?.kind === 'agent' && !heartbeat.modelChoice && legacy?.kind === 'model') {
    // Older agent assignments inherited the pre-modelDefaults Heartbeat provider/model settings.
    heartbeat = { ...heartbeat, modelChoice: legacy.choice };
  }
  if (saved && isModelDefaultChoice(saved.chat) && heartbeat) {
    if (!readOnly && !heartbeatMigration.deferredLegacySullaMigration
      && (!isModelDefaultChoice(saved.heartbeat) || !sameModelDefault(saved.heartbeat, heartbeat))) {
      await SullaSettingsModel.set(MODEL_DEFAULTS_SETTING, { chat: saved.chat, heartbeat }, 'json');
    }
    return { chat: saved.chat, heartbeat };
  }

  // First read (or a damaged value): start from the shipped defaults, keep any valid saved row, and carry
  // over the old heartbeat model settings.
  const next = await shippedModelDefaults();
  next.heartbeat = { kind: 'model', choice: legacyModelChoice };
  if (isModelDefaultChoice(saved?.chat)) next.chat = saved.chat;
  if (heartbeat) next.heartbeat = heartbeat;
  if (!readOnly && !heartbeatMigration.deferredLegacySullaMigration) await SullaSettingsModel.set(MODEL_DEFAULTS_SETTING, next, 'json');
  return next;
}

/** Full validation for a value the human picked: the agent must exist and be enabled; a pin needs a known provider. */
export async function validateModelDefault(value: unknown, _key?: ModelDefaultKey): Promise<ModelDefaultChoice> {
  if (!isModelDefaultChoice(value)) throw new Error('Invalid model default');
  if (value.kind === 'agent') {
    const agentId = value.agentId.trim();
    if (!await resolveRoutableAgent(agentId)) throw new Error('Default agent must exist and be enabled');
    const modelChoice = value.modelChoice;
    if (modelChoice?.mode === 'pin') {
      if (!isKnownProvider(modelChoice.provider)) throw new Error(`Unknown model provider: ${ modelChoice.provider }`);
      return { kind: 'agent', agentId, modelChoice: { mode: 'pin', provider: modelChoice.provider, model: modelChoice.model.trim(), ...(modelChoice.effort ? { effort: modelChoice.effort } : {}) } };
    }
    if (modelChoice?.mode === 'class') return { kind: 'agent', agentId, modelChoice: { mode: 'class', class: modelChoice.class } };
    return { kind: 'agent', agentId, ...(modelChoice ? { modelChoice: { mode: 'list' as const } } : {}) };
  }
  const choice = value.choice;
  if (choice.mode === 'pin') {
    if (!isKnownProvider(choice.provider)) throw new Error(`Unknown model provider: ${ choice.provider }`);
    return { kind: 'model', choice: { mode: 'pin', provider: choice.provider, model: choice.model.trim() } };
  }
  return { kind: 'model', choice: choice.mode === 'class' ? { mode: 'class', class: choice.class } : { mode: 'list' } };
}

export async function setModelDefaults(patch: Partial<ModelDefaults>): Promise<ModelDefaults> {
  const current = await getModelDefaults();
  const next: ModelDefaults = { ...current };
  for (const key of MODEL_DEFAULT_KEYS) {
    if (patch?.[key] === undefined) continue;
    next[key] = await validateModelDefault(patch[key], key);
  }
  await SullaSettingsModel.set(MODEL_DEFAULTS_SETTING, next, 'json');
  return next;
}

export async function resetModelDefaults(): Promise<ModelDefaults> {
  const value = await shippedModelDefaults();
  await SullaSettingsModel.set(MODEL_DEFAULTS_SETTING, value, 'json');
  return value;
}

function firstClause(text: string): string { return text.split(/;\s*/)[0].trim() }

/** Enabled agents for the dropdown; the renderer applies each row's preferred first item. */
export async function enabledDefaultAgents(): Promise<DefaultAgentOption[]> {
  const [definitions, routing] = await Promise.all([
    agentDefinitionService.list().catch(() => []),
    modelRouter.getEditableState().catch(() => ({ workerBindings: {} } as Awaited<ReturnType<typeof modelRouter.getEditableState>>)),
  ]);
  const modelOwnership = new HeartbeatModelOwnershipPolicy();
  const rest = definitions
    .filter(a => a.enabled && a.status !== 'archive' && a.slug !== SULLA_ROUTE_AGENT_ID && a.slug !== DEFAULT_ROUTE_GRAPH_AGENT_ID)
    .map(a => {
      const workerModelRoute = captureWorkerRoute(a.slug, a.id, routing.workerBindings ?? {});
      const ownership = modelOwnership.resolve({
        modelChoice: a.model_choice,
        modelChoiceExplicit: a.model_choice_explicit === true,
        workerModelRoute,
      });
      return {
        slug:           a.slug,
        name:           a.name || a.slug,
        whenToCall:     firstClause(a.when_to_call || a.description || ''),
        modelChoice:    ownership.modelChoice ?? { mode: 'list' as const },
        hasModelChoice: ownership.hasOwnModel,
      };
    });
  return [{ slug: SULLA_ROUTE_AGENT_ID, name: 'Sulla', whenToCall: SULLA_WHEN_TO_CALL, modelChoice: { mode: 'list' }, hasModelChoice: false }, ...rest];
}

export async function modelDefaultsState(): Promise<ModelDefaultsState> {
  const [defaults, recommended, agents, heartbeatLastSkip] = await Promise.all([
    getModelDefaults(),
    shippedModelDefaults(),
    enabledDefaultAgents(),
    HeartbeatRunAuditModel.latestSkipAfterLastCompletedRun(),
  ]);
  return { defaults, recommended, agents, ...(heartbeatLastSkip ? { heartbeatLastSkip } : {}) };
}

export interface ResolvedDefault {
  /** The agent that runs: the chosen agent, or Sulla for a model default or a chosen agent that is gone or off. */
  agent:        RoutableAgent;
  /** Set only for a model default: stored on the thread so BaseNode routes Sulla on it. */
  modelChoice?: AgentModelChoice;
  /** True when the chosen agent is missing or turned off, so Sulla stands in. */
  fellBack:     boolean;
}

export async function resolveDefaultChoice(value: ModelDefaultChoice): Promise<ResolvedDefault> {
  const sulla = (await resolveRoutableAgent(SULLA_ROUTE_AGENT_ID))!;
  if (value.kind === 'model') return { agent: sulla, modelChoice: value.choice, fellBack: false };
  const agent = await resolveRoutableAgent(value.agentId).catch(() => null);
  return { agent: agent ?? sulla, fellBack: !agent };
}
