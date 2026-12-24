// SPDX-License-Identifier: GPL-2.0-or-later
import yaml from 'yaml';

import { candidateKey, cleanAgentModelTiers, formatModelCandidate, tierEntries, tiersFromCandidates, type AgentModelTiers } from '@pkg/agent/languagemodels/agentModelTiers';

import type { ModelCandidate } from '@pkg/agent/languagemodels/modelRouter';
import type { WorkerModelBinding } from '@pkg/agent/languagemodels/workerModelBindings';

/** Normalize already-published agent packages, without rewriting their Files versions. */
export function readAgentPackage(files: Record<string, string>, slug: string): { anchor: string; manifest: Record<string, any> } {
  if (files['agent.json']) return parsedAgentPackage('agent.json', JSON.parse(files['agent.json']));
  const anchor = files['agent.yaml'] ? 'agent.yaml' : files['agent.yml'] ? 'agent.yml' : files['config.yaml'] ? 'config.yaml' : '';
  if (!anchor) throw new Error(`${ slug } is missing agent.json, agent.yaml, agent.yml, or config.yaml`);
  const value = yaml.parse(files[anchor]);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${ slug } has an invalid ${ anchor }`);
  if (anchor !== 'config.yaml' && value.apiVersion) return parsedAgentPackage(anchor, value);
  if (anchor === 'config.yaml') {
    const promptFiles = Object.fromEntries(Object.entries(files).filter(([name]) =>
      !name.includes('/') && name.endsWith('.md') && name !== 'environment.md'));
    const exactModel = typeof value.provider === 'string' && !!value.provider.trim() &&
      typeof value.model === 'string' && !!value.model.trim();
    const directoryFields = legacyDirectoryFields(value);
    const nestedDirectory = value.directory && typeof value.directory === 'object' && !Array.isArray(value.directory)
      ? legacyDirectoryFields(value.directory)
      : {};
    const directory = { ...directoryFields, ...nestedDirectory };
    return parsedAgentPackage(anchor, {
      apiVersion: 'sulla/v3', kind: 'Agent', manifestVersion: 1,
      metadata: { slug, title: String(value.name || slug), description: String(value.description || ''), version: String(value.version || '1.0.0') },
      spec: {
        prompt: promptFiles['prompt.md'] ?? '',
        soul: promptFiles['soul.md'] ?? '',
        goals: promptFiles['goals.md'] ?? '',
        tools: value.tools ?? [],
        skills: value.skills ?? [],
        routines: value.routines ?? [],
        ...(exactModel ? { provider: value.provider, model: value.model } : {}),
        ...(value.modelSlot === undefined ? {} : { modelSlot: value.modelSlot }),
        ...(value.modelChoice === undefined ? {} : { modelChoice: value.modelChoice }),
        ...(value.models === undefined ? {} : { models: value.models }),
        ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
        ...(typeof value.agentAwareness === 'boolean' ? { agentAwareness: value.agentAwareness } : {}),
        ...(value.runLocation === undefined ? {} : { runLocation: value.runLocation }),
        ...(typeof value.runSandboxed === 'boolean' ? { runSandboxed: value.runSandboxed } : {}),
        config: value,
        promptFiles,
        directory,
      },
    });
  }
  if (value.slug !== slug || typeof value.name !== 'string' || !value.name.trim() || typeof value.systemPrompt !== 'string' || !value.systemPrompt.trim()) {
    throw new Error(`${ slug } requires a matching slug, name, and systemPrompt in ${ anchor }`);
  }
  const directory = legacyDirectoryFields(value);
  return parsedAgentPackage(anchor, {
    apiVersion: 'sulla/v3', kind: 'Agent', manifestVersion: 1,
    metadata: { slug, title: value.name, description: value.description ?? '', version: value.version ?? '1.0.0' },
    spec: { prompt: value.systemPrompt, soul: value.soulContent ?? '', tools: value.allowedTools ?? [], skills: value.skillRefs ?? [],
      provider: value.provider, model: value.model, modelChoice: value.modelChoice, modelSlot: value.modelSlot,
      ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
      ...(value.models !== undefined ? { models: value.models } : {}),
      config: value.config ?? {}, promptFiles: {}, directory },
  });
}

/** Runtime-only row values that the sulla/v3 export manifest does not carry. */
export interface ConfigYamlRuntimeFields {
  runLocation?: 'vm' | 'container';
  /** The row's "Run sandboxed" choice; written only when true or when the package already states it. */
  runSandboxed?: boolean;
  modelSlot?: string | null;
  /** The row's live prompt; overrides spec.prompt when prompt_content is empty but system_prompt is not. */
  prompt?: string;
}

/**
 * Package-root Markdown that a config.yaml package carries for these prompt columns: the prompt
 * files themselves, then prompt.md/soul.md/goals.md from the columns when no file supplies them.
 */
export function configYamlMarkdownFiles(promptFiles: unknown, columns: { prompt?: unknown; soul?: unknown; goals?: unknown }): Record<string, string> {
  const source = promptFiles && typeof promptFiles === 'object' && !Array.isArray(promptFiles) ? promptFiles as Record<string, unknown> : {};
  const files = Object.fromEntries(Object.entries(source)
    .filter(([name, value]) => !name.includes('/') && name.endsWith('.md') && name !== 'environment.md' && typeof value === 'string')) as Record<string, string>;
  if (files['prompt.md'] === undefined && typeof columns.prompt === 'string') files['prompt.md'] = columns.prompt;
  if (files['soul.md'] === undefined && typeof columns.soul === 'string' && columns.soul) files['soul.md'] = columns.soul;
  if (files['goals.md'] === undefined && typeof columns.goals === 'string' && columns.goals) files['goals.md'] = columns.goals;
  return files;
}

/**
 * Serialize a sulla/v3 agent manifest into the canonical config.yaml package layout that
 * readAgentPackage() reads back: config.yaml carries every field, Markdown siblings carry prompts.
 */
export function configYamlAgentPackage(manifest: Record<string, any>, runtime: ConfigYamlRuntimeFields = {}): Record<string, string> {
  const metadata = manifest.metadata ?? {};
  const spec = manifest.spec ?? {};
  const directory = spec.directory ?? {};
  const { removedFromEditor: _removed, ...baseConfig } = (spec.config && typeof spec.config === 'object' && !Array.isArray(spec.config)) ? spec.config : {} as Record<string, unknown>;
  const defined = (entries: Record<string, unknown>) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
  const config = {
    ...baseConfig,
    ...defined({
      name:          metadata.title,
      description:   metadata.description ?? '',
      version:       metadata.version,
      enabled:       spec.enabled,
      agentAwareness: spec.agentAwareness,
      provider:      spec.provider,
      model:         spec.model,
      modelSlot:     runtime.modelSlot ?? spec.modelSlot,
      modelChoice:   spec.modelChoice,
      models:        spec.models,
      runLocation:   runtime.runLocation ?? spec.runLocation,
      runSandboxed:  runtime.runSandboxed === undefined
        ? spec.runSandboxed
        : runtime.runSandboxed || typeof spec.runSandboxed === 'boolean' ? runtime.runSandboxed : undefined,
      tools:         spec.tools ?? [],
      skills:        spec.skills ?? [],
      routines:      spec.routines ?? [],
      whenToCall:    directory.whenToCall ?? '',
      whenNotToCall: directory.whenNotToCall ?? '',
      send:          directory.send ?? '',
      returns:       directory.returns ?? '',
      costTier:      directory.costTier ?? null,
      canCall:       directory.canCall ?? [],
      frontDoor:     directory.frontDoor,
    }),
  };
  const files = configYamlMarkdownFiles(spec.promptFiles, { prompt: runtime.prompt ?? spec.prompt, soul: spec.soul, goals: spec.goals });
  files['config.yaml'] = yaml.stringify(config);
  return files;
}

function legacyDirectoryFields(value: Record<string, any>): Record<string, any> {
  return Object.fromEntries(['whenToCall', 'whenNotToCall', 'send', 'returns', 'costTier', 'canCall', 'frontDoor']
    .filter(key => value[key] !== undefined)
    .map(key => [key, value[key]]));
}

function parsedAgentPackage(anchor: string, manifest: Record<string, any>) {
  if (manifest?.spec?.enabled !== undefined && typeof manifest.spec.enabled !== 'boolean') {
    throw new Error('spec.enabled must be a boolean');
  }
  if (manifest?.spec?.models !== undefined) agentPackageModels(manifest);
  return { anchor, manifest };
}

/**
 * The models an agent package declares. `pin` is the legacy single exact model (flat binding, legacy
 * launch behaviour); `tiers` is `spec.models.tiers`. Undefined: the agent inherits shared routing.
 */
export type AgentPackageModels =
  | { kind: 'pin'; candidates: [ModelCandidate] }
  | { kind: 'tiers'; candidates: ModelCandidate[]; modelTiers: AgentModelTiers };

const MODELS_KEYS = ['version', 'tiers', 'crossCompanyFallback', 'allowLaunchOverride', 'preset'] as const;
const TIER_KEYS = ['candidates', 'pick'] as const;
const CANDIDATE_KEYS = ['provider', 'model', 'effort'] as const;

function unknownKey(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  const extra = Object.keys(value).find(key => !allowed.includes(key));
  if (extra) throw new Error(`${ field }.${ extra } is not a supported agent model setting`);
}

/** Validate `spec.models` with errors that name the exact field. */
function packageModelTiers(models: unknown): AgentModelTiers {
  if (!models || typeof models !== 'object' || Array.isArray(models)) throw new Error('spec.models must be an object with a tiers list');
  const value = models as Record<string, any>;
  unknownKey(value, MODELS_KEYS, 'spec.models');
  if (value.version !== undefined && value.version !== 1) throw new Error('spec.models.version must be 1');
  if (!Array.isArray(value.tiers) || !value.tiers.length || value.tiers.length > 10) throw new Error('spec.models.tiers must list one to ten tiers');
  value.tiers.forEach((tier: any, t: number) => {
    const field = `spec.models.tiers[${ t }]`;
    if (!tier || typeof tier !== 'object' || Array.isArray(tier)) throw new Error(`${ field } must be an object with candidates`);
    unknownKey(tier, TIER_KEYS, field);
    if (!Array.isArray(tier.candidates) || !tier.candidates.length || tier.candidates.length > 10) throw new Error(`${ field }.candidates must list one to ten models`);
    tier.candidates.forEach((candidate: any, c: number) => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error(`${ field }.candidates[${ c }] must be an object with provider and model`);
      unknownKey(candidate, CANDIDATE_KEYS, `${ field }.candidates[${ c }]`);
    });
  });
  try {
    return cleanAgentModelTiers({ ...value, version: 1 });
  } catch (error) {
    throw new Error(`spec.models: ${ error instanceof Error ? error.message : String(error) }`);
  }
}

/** Every model representation in the package, reconciled; contradictory representations are rejected. */
export function agentPackageModels(manifest: Record<string, any>): AgentPackageModels | undefined {
  const pin = explicitAgentPackageModel(manifest);
  const spec = manifest.spec;
  if (spec.models === undefined) return pin ? { kind: 'pin', candidates: [pin] } : undefined;
  const modelTiers = packageModelTiers(spec.models);
  const candidates = tierEntries(modelTiers).map(entry => entry.candidate);
  // A legacy pin may accompany tiers for older readers, but only as Tier 1's first model.
  if (pin && candidateKey(pin) !== candidateKey(candidates[0])) {
    const field = spec.modelChoice?.mode === 'pin' ? 'spec.modelChoice' : 'spec.provider/spec.model';
    throw new Error(`${ field } (${ formatModelCandidate(pin) }) conflicts with spec.models.tiers[0].candidates[0] (${ formatModelCandidate(candidates[0]) }). Remove the legacy pin or make it match.`);
  }
  return { kind: 'tiers', candidates, modelTiers };
}

/**
 * Add the exact installation mapping to an exported agent manifest, without its subscription
 * accounts: a flat single-model mapping stays a legacy pin; anything else becomes `spec.models`.
 */
export function withAgentPackageModels(manifest: Record<string, any>, binding?: Pick<WorkerModelBinding, 'candidates' | 'modelTiers'>): Record<string, any> {
  if (!binding?.candidates?.length) return manifest;
  const { models: _models, provider: _provider, model: _model, ...spec } = manifest.spec ?? {};
  const first = binding.modelTiers ? tierEntries(binding.modelTiers)[0].candidate : binding.candidates[0];
  const pin = { mode: 'pin', provider: first.provider, model: first.model, ...(first.effort ? { effort: first.effort } : {}) };
  if (!binding.modelTiers && binding.candidates.length === 1) return { ...manifest, spec: { ...spec, modelChoice: pin } };
  const modelTiers = cleanAgentModelTiers(binding.modelTiers ?? tiersFromCandidates(binding.candidates));
  return { ...manifest, spec: { ...spec, modelChoice: pin, models: modelTiers } };
}

/** Return only an exact package-requested model; class/list choices stay with global routing. */
export function explicitAgentPackageModel(manifest: Record<string, any>): ModelCandidate | undefined {
  const spec = manifest.spec;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('Agent package has an invalid spec');
  const choice = spec.modelChoice;
  if (choice !== undefined && !['pin', 'list', 'class'].includes(choice?.mode)) throw new Error('spec.modelChoice.mode must be pin, list, or class');
  const candidate = choice?.mode === 'pin'
    ? { provider: choice.provider, model: choice.model, ...(choice.effort !== undefined ? { effort: choice.effort } : {}) }
    : spec.provider !== undefined || spec.model !== undefined
      ? { provider: spec.provider, model: spec.model }
      : undefined;
  if (!candidate) return undefined;
  if (typeof candidate.provider !== 'string' || !candidate.provider.trim() || typeof candidate.model !== 'string' || !candidate.model.trim()) {
    throw new Error('Agent package model pin requires an exact provider and model');
  }
  if (choice?.mode === 'pin' && ((spec.provider && spec.provider !== candidate.provider) || (spec.model && spec.model !== candidate.model))) {
    throw new Error('Agent package provider/model fields conflict with its model pin');
  }
  if (candidate.effort !== undefined && (typeof candidate.effort !== 'string' || !/^[a-z]{2,10}$/.test(candidate.effort))) {
    throw new Error('Agent package model effort is invalid');
  }
  return { provider: candidate.provider.trim(), model: candidate.model.trim(), ...(candidate.effort ? { effort: candidate.effort } : {}) };
}
