// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { newerBuiltinAgentSlug } from '../../../shared/agentJobNames';
import { DomainWriterIdentity, type SubconsciousIdentityCandidate } from '../../../shared/DomainWriterIdentity';

import { randomUUID } from 'node:crypto';

import { AgentModelCategoryPolicy } from '../../languagemodels/AgentModelCategoryPolicy';
import { HeartbeatModelOwnershipPolicy } from '../../languagemodels/HeartbeatModelOwnershipPolicy';
import type { AgentModelChoice } from '../../languagemodels/modelRoutingTypes';
import { postgresClient } from '../PostgresClient';
import { JsonObjectParser } from './JsonObjectParser';
import { RedisUseCaseChangePublisherFactory } from '../../useCases/RedisUseCaseChangePublisherFactory';
import type { PoolClient } from 'pg';

import type { UseCaseChangePublisher } from '../../useCases/UseCaseChangeBus';

export type AgentDefinitionStatus = 'draft' | 'production' | 'archive';
export type AgentSourceKind = 'local' | 'filesystem-import' | 'marketplace';
export type AgentCostTier = 'low' | 'medium' | 'high';
export type AgentRunLocation = 'vm' | 'container';
export type AgentModelSlot = 'primary' | 'secondary' | 'subconscious';
export const AGENT_MODEL_SLOTS: readonly AgentModelSlot[] = ['primary', 'secondary', 'subconscious'];

export const DEFAULT_AGENT_RUN_LOCATION: AgentRunLocation = 'container';

export const AGENT_COST_TIERS: readonly AgentCostTier[] = ['low', 'medium', 'high'];

export interface ModelPriorityEntry {
  provider: string;
  model:    string;
}

export interface AgentDefinition {
  id:                      string;
  slug:                    string;
  name:                    string;
  description:             string;
  system_prompt:           string;
  soul_content:            string;
  allowed_tools:           string[];
  skill_refs:              string[];
  routine_refs:            string[];
  model_priority:          ModelPriorityEntry[];
  version:                 string | null;
  status:                  AgentDefinitionStatus;
  enabled:                 boolean;
  source_template_slug:    string | null;
  content_hash:            string | null;
  config:                  Record<string, unknown>;
  prompt_content:          string;
  goals_content:           string;
  prompt_files:            Record<string, string>;
  provider:                string | null;
  model:                   string | null;
  model_slot:              AgentModelSlot | null;
  model_choice:            import('../../languagemodels/modelRoutingTypes').AgentModelChoice | null;
  /** True when the stored row explicitly chose a non-default model choice before class normalization. */
  model_choice_explicit?:  boolean;
  source_kind:             AgentSourceKind;
  marketplace_template_id: string | null;
  marketplace_slug:        string | null;
  marketplace_version:     string | null;
  marketplace_author:      string | null;
  /** True once the owner edited a marketplace or Use Case linked row; protects it from package overwrites. */
  user_edited?:            boolean;
  /** Directory card: situations where this agent is the right call. */
  when_to_call:            string;
  /** Directory card: situations where another agent fits better. */
  when_not_to_call:        string;
  /** Directory card: what a caller must put in the brief. */
  send:                    string;
  /** Directory card: what the caller gets back. */
  returns:                 string;
  cost_tier:               AgentCostTier | null;
  /** Agent slugs this agent may call. Empty means it calls no one. */
  can_call:                string[];
  /** This agent may be selected for a new chat. NULL = not set. */
  front_door:              boolean | null; agent_awareness: boolean;
  /** Seeded from the bundled built-in catalog (agent/builtinAgents). */
  is_builtin:              boolean;
  /** Hash of the managed content the built-in seeder last wrote. */
  builtin_hash:            string | null;
  run_location:            AgentRunLocation;
  /** Opt-in "Run sandboxed": own private container instead of the shared repo workspace. Always set by rowToDefinition; optional so older fixtures stay valid. */
  run_sandboxed?:          boolean;
  /** Files identity of the published package currently projected into this row. */
  use_case_file_id?:       string | null;
  use_case_version_id?:    string | null;
  created_at:              string;
  updated_at:              string;
}

export interface AgentDefinitionInput {
  slug:                   string;
  name:                   string;
  description?:           string;
  systemPrompt?:          string;
  soulContent?:           string;
  allowedTools?:          string[];
  skillRefs?:             string[];
  routineRefs?:           string[];
  modelPriority?:         ModelPriorityEntry[];
  version?:               string | null;
  status?:                AgentDefinitionStatus;
  enabled?:               boolean;
  sourceTemplateSlug?:    string | null;
  contentHash?:           string | null;
  config?:                Record<string, unknown>;
  promptContent?:         string;
  goalsContent?:          string;
  promptFiles?:           Record<string, string>;
  provider?:              string | null;
  model?:                 string | null;
  modelSlot?:             AgentModelSlot | null;
  modelChoice?:           import('../../languagemodels/modelRoutingTypes').AgentModelChoice | null;
  sourceKind?:            AgentSourceKind;
  marketplaceTemplateId?: string | null;
  marketplaceSlug?:       string | null;
  marketplaceVersion?:    string | null;
  marketplaceAuthor?:     string | null;
  whenToCall?:            string;
  whenNotToCall?:         string;
  send?:                  string;
  returns?:               string;
  costTier?:              AgentCostTier | null;
  canCall?:               string[];
  frontDoor?:             boolean | null; agentAwareness?: boolean;
  isBuiltin?:             boolean;
  builtinHash?:           string | null;
  runLocation?:           AgentRunLocation;
  runSandboxed?:          boolean;
}

export interface AgentDefinitionPatch {
  name?:                  string;
  description?:           string;
  systemPrompt?:          string;
  soulContent?:           string;
  allowedTools?:          string[];
  skillRefs?:             string[];
  routineRefs?:           string[];
  modelPriority?:         ModelPriorityEntry[];
  version?:               string | null;
  status?:                AgentDefinitionStatus;
  enabled?:               boolean;
  sourceTemplateSlug?:    string | null;
  contentHash?:           string | null;
  config?:                Record<string, unknown>;
  promptContent?:         string;
  goalsContent?:          string;
  promptFiles?:           Record<string, string>;
  provider?:              string | null;
  model?:                 string | null;
  modelSlot?:             AgentModelSlot | null;
  modelChoice?:           import('../../languagemodels/modelRoutingTypes').AgentModelChoice | null;
  sourceKind?:            AgentSourceKind;
  marketplaceTemplateId?: string | null;
  marketplaceSlug?:       string | null;
  marketplaceVersion?:    string | null;
  marketplaceAuthor?:     string | null;
  whenToCall?:            string;
  whenNotToCall?:         string;
  send?:                  string;
  returns?:               string;
  costTier?:              AgentCostTier | null;
  canCall?:               string[];
  frontDoor?:             boolean | null; agentAwareness?: boolean;
  isBuiltin?:             boolean;
  builtinHash?:           string | null;
  runLocation?:           AgentRunLocation;
  runSandboxed?:          boolean;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(item => String(item).trim()).filter(Boolean) : [];
}
function toCostTier(value: unknown): AgentCostTier | null {
  const tier = String(value ?? '').trim().toLowerCase();
  return (AGENT_COST_TIERS as readonly string[]).includes(tier) ? tier as AgentCostTier : null;
}
function toAgentModelSlot(value: unknown): AgentModelSlot | null {
  const tier = String(value ?? '').trim().toLowerCase();
  return (AGENT_MODEL_SLOTS as readonly string[]).includes(tier) ? tier as AgentModelSlot : null;
}
function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value ?? '');
}
export interface AgentRuntimeContentRow {
  name: string | null; description: string | null; system_prompt: string | null; prompt_content: string | null;
  soul_content: string | null; goals_content: string | null; allowed_tools: string[] | null; skill_refs: string[] | null;
  routine_refs: string[] | null; prompt_files: unknown; config: unknown; when_to_call: string | null; when_not_to_call: string | null;
  send: string | null; returns: string | null; cost_tier: string | null; can_call: string[] | null; agent_awareness: boolean | null;
  run_location: string | null; run_sandboxed?: boolean | null; model_slot: string | null;
}

export interface SubconsciousSlotResolution {
  modelSlot:     AgentModelSlot | null;
  modelChoice:   AgentModelChoice;
  provider:      null;
  model:         null;
  modelPriority: ModelPriorityEntry[];
  config:        Record<string, unknown>;
}

export interface AgentDefinitionUpdateOptions {
  /** Mark a linked Files projection as owner-edited only for an actual editor content change. */
  markLinkedOwnerEdited?: boolean;
}

/**
 * Resolves model slot and choice normalization for agent definitions.
 *
 * Preserves `model_slot = 'subconscious'` strictly for marked internal
 * subconscious definitions (`DomainWriterIdentity.isInternalSubconscious`),
 * keeping legacy migration-0137 user rows normalized to `model_slot = null`.
 * Never accepts pinned providers/models or non-subconscious classes on internal
 * subconscious definitions so the user's Subconscious routing role stays in charge.
 */
export class SubconsciousDefinitionSlotPolicy {
  constructor(private readonly categoryPolicy: AgentModelCategoryPolicy = new AgentModelCategoryPolicy()) {}

  isInternalSubconscious(candidate: SubconsciousIdentityCandidate | null | undefined): boolean {
    return DomainWriterIdentity.isInternalSubconscious(candidate);
  }

  resolve(input: {
    candidate: SubconsciousIdentityCandidate;
    choice?:   AgentModelChoice | null;
    model?:    unknown;
    slot?:     unknown;
    slug?:     string;
    config?:   Record<string, unknown>;
  }): SubconsciousSlotResolution {
    const rawConfig = input.config ?? {};
    if (this.isInternalSubconscious(input.candidate)) {
      const incomingClass = input.choice?.mode === 'class' ? String(input.choice.class) : '';
      const resolved = this.categoryPolicy.resolve({
        choice: incomingClass === 'subconscious' ? input.choice : undefined,
        model:  null,
        slot:   'subconscious',
        slug:   input.slug,
      });
      const modelChoice: AgentModelChoice = String(resolved.mode === 'class' ? resolved.class : '') === 'subconscious'
        ? resolved
        : { mode: 'list' };
      return {
        modelSlot:     'subconscious',
        modelChoice,
        provider:      null,
        model:         null,
        modelPriority: [],
        config:        this.configWithChoice(rawConfig, modelChoice),
      };
    }

    const category = this.categoryPolicy.resolve({
      choice: input.choice,
      model:  input.model,
      slot:   input.slot,
      slug:   input.slug,
    });
    return {
      modelSlot:     null,
      modelChoice:   category,
      provider:      null,
      model:         null,
      modelPriority: [],
      config:        this.categoryPolicy.config(rawConfig, category),
    };
  }

  private configWithChoice(config: Record<string, unknown>, choice: AgentModelChoice): Record<string, unknown> {
    const {
      provider: _provider,
      model: _model,
      modelSlot: _slot,
      modelPriority: _priority,
      model_choice: _snake,
      ...rest
    } = config;
    return { ...rest, modelChoice: choice };
  }
}

export function rowToDefinition(row: any): AgentDefinition {
  const parsedConfig = JsonObjectParser.parse(row.config);
  const modelOwnership = new HeartbeatModelOwnershipPolicy();
  const resolved = new SubconsciousDefinitionSlotPolicy().resolve({
    candidate: {
      slug:       row.slug == null ? null : String(row.slug),
      is_builtin: row.is_builtin === true,
      config:     parsedConfig,
    },
    choice: row.model_choice,
    model:  row.model,
    slot:   row.model_slot,
    slug:   row.slug == null ? undefined : String(row.slug),
    config: parsedConfig,
  });
  return {
    id:                      String(row.id),
    slug:                    String(row.slug),
    name:                    String(row.name),
    description:             String(row.description ?? ''),
    system_prompt:           String(row.system_prompt ?? ''),
    soul_content:            String(row.soul_content ?? ''),
    allowed_tools:           toStringArray(row.allowed_tools),
    skill_refs:              toStringArray(row.skill_refs),
    routine_refs:            toStringArray(row.routine_refs),
    model_priority:          resolved.modelPriority,
    version:                 row.version == null ? null : String(row.version),
    status:                  row.status as AgentDefinitionStatus,
    enabled:                 row.enabled !== false,
    source_template_slug:    row.source_template_slug == null ? null : String(row.source_template_slug),
    content_hash:            row.content_hash == null ? null : String(row.content_hash),
    config:                  resolved.config,
    prompt_content:          String(row.prompt_content ?? ''),
    goals_content:           String(row.goals_content ?? ''),
    prompt_files:            JsonObjectParser.parse(row.prompt_files) as Record<string, string>,
    provider:                resolved.provider,
    model:                   resolved.model,
    model_slot:              resolved.modelSlot,
    model_choice:            resolved.modelChoice,
    model_choice_explicit:   modelOwnership.isExplicitNonDefaultChoice(row.model_choice),
    source_kind:             (row.source_kind ?? 'local') as AgentSourceKind,
    marketplace_template_id: row.marketplace_template_id == null ? null : String(row.marketplace_template_id),
    marketplace_slug:        row.marketplace_slug == null ? null : String(row.marketplace_slug),
    marketplace_version:     row.marketplace_version == null ? null : String(row.marketplace_version),
    marketplace_author:      row.marketplace_author == null ? null : String(row.marketplace_author),
    when_to_call:            String(row.when_to_call ?? ''),
    when_not_to_call:        String(row.when_not_to_call ?? ''),
    send:                    String(row.send ?? ''),
    returns:                 String(row.returns ?? ''),
    cost_tier:               toCostTier(row.cost_tier),
    can_call:                toStringArray(row.can_call),
    front_door:              typeof row.front_door === 'boolean' ? row.front_door : null, agent_awareness: row.agent_awareness !== false,
    is_builtin:              row.is_builtin === true,
    builtin_hash:            row.builtin_hash == null ? null : String(row.builtin_hash),
    run_location:            row.run_location === 'vm' ? 'vm' : DEFAULT_AGENT_RUN_LOCATION,
    run_sandboxed:           row.run_sandboxed === true,
    user_edited:             row.user_edited === true,
    use_case_file_id:        row.use_case_file_id == null ? null : String(row.use_case_file_id),
    use_case_version_id:     row.use_case_version_id == null ? null : String(row.use_case_version_id),
    created_at:              toIso(row.created_at),
    updated_at:              toIso(row.updated_at),
  };
}

function required(value: string, field: string): string {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${ field } is required.`);
  return normalized;
}

/**
 * Same string as builtinAgents FRONT_DOOR_CHOSEN_KEY. Inlined so this model
 * does not load the built-in catalog. Tests lock the two spellings together.
 * Presence with value null means the editor saved front door "not set".
 */
const FRONT_DOOR_CHOSEN = 'frontDoorChosen';

function configForFrontDoorChoice(config: Record<string, unknown> | undefined, frontDoor: boolean | null): Record<string, unknown> | undefined {
  const base = config ?? {};
  const chosen = Object.prototype.hasOwnProperty.call(base, FRONT_DOOR_CHOSEN);
  if (frontDoor === null) {
    if (chosen && base[FRONT_DOOR_CHOSEN] === null) return undefined;
    return { ...base, [FRONT_DOOR_CHOSEN]: null };
  }
  if (!chosen) return undefined;
  const rest = { ...base };
  delete rest[FRONT_DOOR_CHOSEN];
  return rest;
}

function validateModelPriority(entries: ModelPriorityEntry[] = []): ModelPriorityEntry[] {
  return entries.map(entry => ({
    provider: required(entry.provider, 'model_priority.provider'),
    model:    required(entry.model, 'model_priority.model'),
  }));
}

export class AgentDefinitionModel {
  static async get(id: string): Promise<AgentDefinition | null> {
    const row = await postgresClient.queryOne('SELECT * FROM agent_definitions WHERE id = $1 LIMIT 1', [id]);
    return row ? rowToDefinition(row) : null;
  }

  static async findExactBySlug(slug: string): Promise<AgentDefinition | null> {
    const row = await postgresClient.queryOne('SELECT * FROM agent_definitions WHERE slug = $1 LIMIT 1', [slug]);
    return row ? rowToDefinition(row) : null;
  }

  /** Raw runtime content columns, unnormalized, for comparing a row with a Files projection. */
  static async findRuntimeContent(slug: string): Promise<AgentRuntimeContentRow | null> {
    return postgresClient.queryOne<AgentRuntimeContentRow>(`SELECT name,description,system_prompt,prompt_content,soul_content,goals_content,
      allowed_tools,skill_refs,routine_refs,prompt_files,config,when_to_call,when_not_to_call,send,returns,cost_tier,can_call,
      agent_awareness,run_location,run_sandboxed,model_slot FROM agent_definitions WHERE slug=$1 LIMIT 1`, [slug]);
  }

  static async findBySlug(slug: string): Promise<AgentDefinition | null> {
    const exact = await this.findExactBySlug(slug);
    if (exact) return exact;
    const alias = newerBuiltinAgentSlug(slug);
    const replacement = alias ? await this.findExactBySlug(alias) : null;
    return replacement?.is_builtin ? replacement : null;
  }

  static async list(status?: AgentDefinitionStatus): Promise<AgentDefinition[]> {
    const rows = status
      ? await postgresClient.query('SELECT * FROM agent_definitions WHERE status = $1 ORDER BY name ASC, slug ASC', [status])
      : await postgresClient.query('SELECT * FROM agent_definitions ORDER BY name ASC, slug ASC', []);
    return rows.map(rowToDefinition);
  }

  /** `useCaseChanges` hears the committed row (post-commit, never throws). */
  static async create(input: AgentDefinitionInput, useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create(), transaction?: { client: PoolClient; id: string }): Promise<AgentDefinition> {
    const resolved = new SubconsciousDefinitionSlotPolicy().resolve({
      candidate: {
        slug:      input.slug,
        isBuiltin: input.isBuiltin === true,
        config:    input.config ?? {},
      },
      choice: input.modelChoice,
      model:  input.model,
      slot:   input.modelSlot,
      slug:   input.slug,
      config: input.config ?? {},
    });
    input = {
      ...input,
      modelChoice:   resolved.modelChoice,
      provider:      resolved.provider,
      model:         resolved.model,
      modelSlot:     resolved.modelSlot,
      modelPriority: resolved.modelPriority,
      config:        resolved.config,
    };
    // Stamp after the policy rewrite so an explicit null is not dropped. Undefined stays fillable.
    if (input.frontDoor === null) {
      const marked = configForFrontDoorChoice(input.config, null);
      if (marked) input = { ...input, config: marked };
    }
    const slug = required(input.slug, 'slug');
    const replacement = newerBuiltinAgentSlug(slug);
    if (replacement && !input.isBuiltin && (await this.findExactBySlug(replacement))?.is_builtin) {
      throw new Error(`Choose another slug. "${ slug }" is a compatibility alias for "${ replacement }".`);
    }
    const name = required(input.name, 'name');
    const sql = `
      INSERT INTO agent_definitions (
        id, slug, name, description, system_prompt, soul_content,
        allowed_tools, skill_refs, routine_refs, model_priority,
        version, status, enabled, source_template_slug, content_hash,
        config, prompt_content, goals_content, prompt_files, provider, model, model_slot, model_choice,
        source_kind, marketplace_template_id, marketplace_slug, marketplace_version, marketplace_author,
        when_to_call, when_not_to_call, send, returns, cost_tier, can_call, is_builtin, builtin_hash, front_door, agent_awareness, run_location, run_sandboxed
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,
        $16::jsonb,$17,$18,$19::jsonb,$20,$21,$22,$23::jsonb,$24,$25,$26,$27,$28,
        $29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40)
      RETURNING *
    `;
    const params = [
      transaction?.id ?? `agent-${ randomUUID() }`, slug, name, input.description ?? '', input.systemPrompt ?? '', input.soulContent ?? '',
      toStringArray(input.allowedTools), toStringArray(input.skillRefs), toStringArray(input.routineRefs),
      JSON.stringify(validateModelPriority(input.modelPriority)), input.version ?? null,
      input.status ?? 'draft', input.enabled !== false, input.sourceTemplateSlug ?? null, input.contentHash ?? null,
      JSON.stringify(input.config ?? {}), input.promptContent ?? input.systemPrompt ?? '', input.goalsContent ?? '',
      JSON.stringify(input.promptFiles ?? {}), input.provider ?? null, input.model ?? null, toAgentModelSlot(input.modelSlot), JSON.stringify(input.modelChoice ?? { mode: 'list' }),
      input.sourceKind ?? 'local', input.marketplaceTemplateId ?? null, input.marketplaceSlug ?? null,
      input.marketplaceVersion ?? null, input.marketplaceAuthor ?? null,
      input.whenToCall ?? '', input.whenNotToCall ?? '', input.send ?? '', input.returns ?? '',
      toCostTier(input.costTier), toStringArray(input.canCall), input.isBuiltin === true, input.builtinHash ?? null,
      typeof input.frontDoor === 'boolean' ? input.frontDoor : null, input.agentAwareness !== false,
      input.runLocation ?? DEFAULT_AGENT_RUN_LOCATION, input.runSandboxed === true,
    ];
    const row = transaction ? (await transaction.client.query(sql, params)).rows[0] : await postgresClient.queryOne(sql, params);
    if (!row) throw new Error(`Failed to create agent definition ${ slug }.`);
    if (!transaction) useCaseChanges.announce({ type: 'agent', slug: String(row.slug), change: 'updated' });
    return rowToDefinition(row);
  }

  /**
   * Apply a patch. When expectedUpdatedAt is given the write only lands if the
   * row has not changed since it was read (compare-and-set on updated_at);
   * otherwise null is returned and nothing is written.
   */
  static async update(
    id: string,
    patch: AgentDefinitionPatch,
    expectedUpdatedAt?: string,
    useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create(),
    options: AgentDefinitionUpdateOptions = {},
  ): Promise<AgentDefinition | null> {
    if (patch.modelChoice !== undefined || patch.provider !== undefined || patch.model !== undefined || patch.modelSlot !== undefined || patch.modelPriority !== undefined || patch.config !== undefined || patch.isBuiltin !== undefined) {
      const current = await this.get(id);
      if (!current) return null;
      const slotPolicy = new SubconsciousDefinitionSlotPolicy();
      const mergedConfig = patch.config ?? current.config;
      const candidate: SubconsciousIdentityCandidate = slotPolicy.isInternalSubconscious(current)
        ? current
        : {
          slug:       current.slug,
          is_builtin: patch.isBuiltin ?? current.is_builtin,
          config:     mergedConfig,
        };
      const resolved = slotPolicy.resolve({
        candidate,
        choice: patch.modelChoice ?? current.model_choice,
        model:  patch.model,
        slot:   patch.modelSlot,
        slug:   current.slug,
        config: mergedConfig,
      });
      patch = {
        ...patch,
        modelChoice:   resolved.modelChoice,
        provider:      resolved.provider,
        model:         resolved.model,
        modelSlot:     resolved.modelSlot,
        modelPriority: resolved.modelPriority,
        config:        resolved.config,
      };
    }
    if (patch.frontDoor !== undefined) {
      let base = patch.config;
      if (!base) {
        const current = await this.get(id);
        if (!current) return null;
        base = current.config;
      }
      const marked = configForFrontDoorChoice(base, patch.frontDoor);
      if (marked) patch = { ...patch, config: marked };
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown, cast = '') => {
      sets.push(`${ column } = $${ params.length + 1 }${ cast }`);
      params.push(value);
    };
    if (patch.name !== undefined) add('name', required(patch.name, 'name'));
    if (patch.description !== undefined) add('description', patch.description);
    if (patch.systemPrompt !== undefined) add('system_prompt', patch.systemPrompt);
    if (patch.soulContent !== undefined) add('soul_content', patch.soulContent);
    if (patch.allowedTools !== undefined) add('allowed_tools', toStringArray(patch.allowedTools));
    if (patch.skillRefs !== undefined) add('skill_refs', toStringArray(patch.skillRefs));
    if (patch.routineRefs !== undefined) add('routine_refs', toStringArray(patch.routineRefs));
    if (patch.modelPriority !== undefined) add('model_priority', JSON.stringify(validateModelPriority(patch.modelPriority)), '::jsonb');
    if (patch.version !== undefined) add('version', patch.version);
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.enabled !== undefined) add('enabled', patch.enabled);
    if (patch.sourceTemplateSlug !== undefined) add('source_template_slug', patch.sourceTemplateSlug);
    if (patch.contentHash !== undefined) add('content_hash', patch.contentHash);
    if (patch.config !== undefined) add('config', JSON.stringify(patch.config), '::jsonb');
    if (patch.promptContent !== undefined) add('prompt_content', patch.promptContent);
    if (patch.goalsContent !== undefined) add('goals_content', patch.goalsContent);
    if (patch.promptFiles !== undefined) add('prompt_files', JSON.stringify(patch.promptFiles), '::jsonb');
    if (patch.provider !== undefined) add('provider', patch.provider);
    if (patch.model !== undefined) add('model', patch.model);
    if (patch.modelSlot !== undefined) add('model_slot', toAgentModelSlot(patch.modelSlot));
    if (patch.modelChoice !== undefined) add('model_choice', JSON.stringify(patch.modelChoice));
    if (patch.sourceKind !== undefined) add('source_kind', patch.sourceKind);
    if (patch.marketplaceTemplateId !== undefined) add('marketplace_template_id', patch.marketplaceTemplateId);
    if (patch.marketplaceSlug !== undefined) add('marketplace_slug', patch.marketplaceSlug);
    if (patch.marketplaceVersion !== undefined) add('marketplace_version', patch.marketplaceVersion);
    if (patch.marketplaceAuthor !== undefined) add('marketplace_author', patch.marketplaceAuthor);
    if (patch.whenToCall !== undefined) add('when_to_call', patch.whenToCall);
    if (patch.whenNotToCall !== undefined) add('when_not_to_call', patch.whenNotToCall);
    if (patch.send !== undefined) add('send', patch.send);
    if (patch.returns !== undefined) add('returns', patch.returns);
    if (patch.costTier !== undefined) add('cost_tier', toCostTier(patch.costTier));
    if (patch.canCall !== undefined) add('can_call', toStringArray(patch.canCall));
    if (patch.frontDoor !== undefined) add('front_door', typeof patch.frontDoor === 'boolean' ? patch.frontDoor : null); if (patch.agentAwareness !== undefined) add('agent_awareness', patch.agentAwareness);
    if (patch.isBuiltin !== undefined) add('is_builtin', patch.isBuiltin);
    if (patch.builtinHash !== undefined) add('builtin_hash', patch.builtinHash);
    if (patch.runLocation !== undefined) add('run_location', patch.runLocation === 'container' ? 'container' : 'vm');
    if (patch.runSandboxed !== undefined) add('run_sandboxed', patch.runSandboxed === true);
    if (sets.length === 0) return AgentDefinitionModel.get(id);
    sets.push(options.markLinkedOwnerEdited
      ? "user_edited = CASE WHEN source_kind = 'marketplace' OR use_case_file_id IS NOT NULL THEN true ELSE user_edited END"
      : "user_edited = CASE WHEN source_kind = 'marketplace' THEN true ELSE user_edited END");
    sets.push('updated_at = now()');
    params.push(id);
    let where = `id = $${ params.length }`;
    if (expectedUpdatedAt) {
      params.push(expectedUpdatedAt);
      // JS dates carry ms only; allow for the dropped microseconds.
      where += ` AND abs(extract(epoch FROM updated_at - $${ params.length }::timestamptz)) < 0.002`;
    }
    const row = await postgresClient.queryOne(`UPDATE agent_definitions SET ${ sets.join(', ') } WHERE ${ where } RETURNING *`, params);
    if (!row) return null;
    useCaseChanges.announce({ type: 'agent', slug: String(row.slug), change: 'updated' });
    return rowToDefinition(row);
  }

  /** Persist a Files manifest's explicit run location inside the activation transaction. */
  static async updateRunLocation(client: PoolClient, id: string, runLocation: AgentRunLocation): Promise<void> {
    await client.query('UPDATE agent_definitions SET run_location=$2 WHERE id=$1', [id,runLocation]);
  }

  /** Persist a Files manifest's explicit "Run sandboxed" choice inside the activation transaction. */
  static async updateRunSandboxed(client: PoolClient, id: string, runSandboxed: boolean): Promise<void> {
    await client.query('UPDATE agent_definitions SET run_sandboxed=$2 WHERE id=$1', [id,runSandboxed]);
  }

  /**
   * Set front_door only while it is still unset. The explicit-null marker is
   * checked in this UPDATE, so a save that lands after the seed read still wins.
   * Returns true when the row was filled.
   */
  static async fillFrontDoor(slug: string, frontDoor: boolean): Promise<boolean> {
    const row = await postgresClient.queryOne(
      'UPDATE agent_definitions SET front_door = $2 WHERE slug = $1 AND front_door IS NULL AND NOT jsonb_exists(config, $3) RETURNING id',
      [slug, frontDoor, FRONT_DOOR_CHOSEN],
    );
    return !!row;
  }

  static async setStatus(id: string, status: AgentDefinitionStatus, useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create()): Promise<AgentDefinition | null> {
    return AgentDefinitionModel.update(id, { status }, undefined, useCaseChanges);
  }

  static async delete(id: string, useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create()): Promise<boolean> {
    const row = await postgresClient.queryOne('DELETE FROM agent_definitions WHERE id = $1 RETURNING id, slug', [id]);
    if (row) useCaseChanges.announce({ type: 'agent', slug: String(row.slug), change: 'deleted' });
    return !!row;
  }

  /** Keep an explicit removal for Files-backed definitions so scans cannot reinstall them. */
  static async removeFromEditor(id: string, useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create()): Promise<{ slug: string; archived: boolean } | null> {
    const row = await postgresClient.queryOne<{ slug: string; archived: boolean }>(`WITH archived AS (
      UPDATE agent_definitions SET status = 'archive', enabled = FALSE, updated_at = NOW(),
        config = COALESCE(config, '{}'::jsonb) || '{"removedFromEditor":true}'::jsonb
      WHERE id = $1 AND use_case_file_id IS NOT NULL RETURNING slug, TRUE AS archived
    ), removed AS (
      DELETE FROM agent_definitions WHERE id = $1 AND use_case_file_id IS NULL RETURNING slug, FALSE AS archived
    ) SELECT slug, archived FROM archived UNION ALL SELECT slug, archived FROM removed`, [id]);
    if (row) useCaseChanges.announce({ type: 'agent', slug: row.slug, change: 'deleted' });
    return row ?? null;
  }

  /** Import-once semantics: an existing DB row always wins over legacy files. */
  static async importIfMissing(input: AgentDefinitionInput): Promise<AgentDefinition> {
    const existing = await AgentDefinitionModel.findBySlug(input.slug);
    if (existing) return existing;
    return AgentDefinitionModel.create(input);
  }
}
