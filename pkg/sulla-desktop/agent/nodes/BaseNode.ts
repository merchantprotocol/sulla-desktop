// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import path from 'node:path'; // used by enrichPrompt for active_projects_file
import { performance } from 'node:perf_hooks';

import { prepareProviderMessages } from './contextBudget';
import { ChatController, type ChatMode } from '../controllers/ChatController';
import { ToolExecutor } from '../controllers/ToolExecutor';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { SystemPromptSectionModel } from '../database/models/SystemPromptSectionModel';
import { postgresClient } from '../database/PostgresClient';
import { getServiceByProvider } from '../languagemodels';
import { ReplyStreamThrottle } from './ReplyStreamThrottle';
import { BaseLanguageModel, ChatMessage, NormalizedResponse, FinishReason, isCliManagedLoop, type StreamCallbacks } from '../languagemodels/BaseLanguageModel';
import { extensionHooks } from '../extensions/HookRegistry';
import { ModelRecoveryPolicy } from '../languagemodels/ModelRecoveryPolicy';
import { issueProviderExecutionContext } from '../languagemodels/providerBroker';
import { classifyLLMFailure, redactLLMFailureMessage } from '../languagemodels/providerRecovery';
import { modelRouter, type ModelCandidate } from '../languagemodels/modelRouter';
import { ModelCliQuotaGateService } from '../languagemodels/quota/ModelCliQuotaGateService';
import type { QuotaGateDecision } from '../languagemodels/quota/QuotaGateTypes';
import { findVaultFailure, ProviderFailure, VaultUnreachable } from '../languagemodels/failures';
import { isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';
import { VaultUnreachableRecovery } from '../languagemodels/vaultGate';
import { SystemPromptBuilder, type PromptBuildContext, type DbPromptSection, type AgentConfig, type AnthropicSystemBlock } from '../prompts/SystemPromptBuilder';
import { HeartbeatAgentDefinition } from '../prompts/heartbeatAgentPrompt';
import { BuiltinAgentHasher } from '../builtinAgents';
import { INTEGRATIONS_INSTRUCTIONS_BLOCK } from '../prompts/environment';
import { DEFAULT_CORE_ROUTINE_AGENT_ID } from '../routines/core/defaultCoreAgent';
import { isAbortSignal, throwIfAborted } from '../services/AbortService';
import { agentDefinitionService } from '../services/AgentDefinitionService';
import { AgentAwarenessPolicy } from '../services/AgentAwarenessPolicy';
import { agentExecutionReadiness } from '../services/AgentExecutionReadiness';
import { ProviderResolutionFailureClassifier } from '../services/ProviderResolutionFailureClassifier';
import { ProviderResolutionStepTimer } from '../services/ProviderResolutionStepTimer';
import { AgentModelStatusRegistry } from '../services/AgentModelStatusRegistry';
import { StreamSegmentPolicy } from '../services/StreamSegmentPolicy';
import { parseJson } from '../services/JsonParseService';
import { RunActivity } from '../services/RunActivity';
import { ChatRunLoopGuard } from '../services/ChatRunLoopGuard';
import { ProviderToolActionRecorder, TurnToolActivity } from '../services/TurnToolActivity';
import { ToolStepRecorder } from '../services/ToolStepRecorder';
import type { ChatStallTraceFields } from '../services/ChatStallTraceRecorder';
import { ProviderToolTranscript, ProviderToolTranscriptSink } from './ProviderToolTranscript';
import { getWebSocketClientService } from '../services/WebSocketClientService';
import { workerModelRouting } from '../services/WorkerModelRouting';
import { toolRegistry } from '../tools/registry';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import { DeferredStallInput } from '../app/Services/DeferredStallInput';
import { markSteerDelivered, markSteersInPrompt, pendingSteers } from '../utils/steerChannel';
import { OverheardTurnPolicy } from '../utils/OverheardTurnPolicy';
import { a2aMarkersToText, isOverheardProtocolTurn, stripProtocolTags, stripProtocolTagsForUi, stripProtocolTagsStreaming } from '../utils/stripProtocolTags';
import { resolveSullaProjectsDir, resolveSullaSkillsDir, resolveSullaAgentsDir, resolveSullaCodebaseDir, resolveSullaHomeDir, resolveMemorySeedDir } from '../utils/sullaPaths';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';

import { AgentReadinessStatus } from '@pkg/shared/agentReadinessStatus';

import type { BaseThreadState, NodeResult } from './Graph';
import type { ModelDecision } from '../languagemodels/modelPrecedence';
import { SafeToolLabel, type TurnTiming } from '../services/TurnTiming';
import { TurnTimingRouteLabel } from '../services/TurnTimingRouteLabel';
import { cliPinnedModelId } from '../languagemodels/ModelTierResolver';
import type { StreamContext } from '../controllers/Extractor';
import { turnAgentDefinitionMemo } from './turnAgentDefinitionMemo';
import { turnProviderResolver } from './TurnProviderResolver';
import { TurnOutputCounter } from '../services/TurnOutputCounter';
import { turnProviderMemo } from './turnProviderMemo';
import { templateSnapshotCache } from './TemplateSnapshotCache';
import { LoopProviderResolution, LoopProviderResolutionError } from './LoopProviderResolution';
import type { WebSocketMessageHandler } from '../services/WebSocketClientService';
import type { ToolResult, ThreadState } from '../types';
import type { ProducerIdentity, ReplyAttemptSupersededEvent } from '../types/ProducerIdentity';
import '../prompts/sections/index'; // Register all sections on import
import Logging from '@pkg/utils/logging';
import { TurnHopTiming } from '../utils/turnHopTiming';
import { MEMORY_CHAR_BUDGET, MemoryBudgetLog, measureInjectedMemoryBlocks } from '../memory/MemoryBudget';

// ============================================================================
// DEFAULT SETTINGS
// ============================================================================

const DEFAULT_WS_CHANNEL = 'heartbeat';
const perf = Logging.perf;
const PROVIDER_RESOLUTION_ATTEMPT_TIMEOUT_MS = 20_000;
const PROVIDER_RESOLUTION_QUERY_TIMEOUT_MS = 12_000;
const PROVIDER_RESOLUTION_WAIT_BUDGET_MS = 5 * 60_000;
const PROVIDER_RESOLUTION_MAX_BACKOFF_MS = 30_000;

export const JSON_ONLY_RESPONSE_INSTRUCTIONS = `When you respond it will be parsed as JSON and ONLY the following object will be read.
Any text outside this exact structure will break downstream parsing.\nRespond ONLY with this valid JSON — nothing before, nothing after, no fences, no commentary:`;

export const TOOLS_RESPONSE_JSON = `  "tools": [
    ["tool_name", "arg1", "arg2"] - run any tool with exec form
    ["emit_chat_message", "Respond to the users inquiry"]
  ],`;

// ============================================================================
// INTERFACES AND TYPES
// ============================================================================

export interface LLMCallOptions {
  model?:                 string;
  maxTokens?:             number;
  format?:                'json' | undefined;
  temperature?:           number;
  signal?:                AbortSignal;
  disableTools?:          boolean;
  nodeRunPolicy?:         NodeRunPolicy;
  allowedToolCategories?: string[];
  allowedToolNames?:      string[];
}

export interface NodeRunPolicy {
  messageSource?:           'graph';
  persistAssistantToGraph?: boolean;
}

export interface NodeRunContext {
  runId:           string;
  nodeId:          string;
  nodeName:        string;
  messages:        ChatMessage[];
  toolTranscript:  { toolName: string; success: boolean; result?: unknown; error?: string }[];
  hadToolCalls:    boolean;
  hadUserMessages: boolean;
  policy:          Required<NodeRunPolicy>;
  /** Per-turn runtime sink; never serialized with graph state. */
  turnTiming?:     TurnTiming;
}

export interface LLMResponse {
  content: string | Record<string, any>;
  model:   string;
}

export interface PromptEnrichmentOptions {
  includeSoul?:        boolean;
  includeAwareness?:   boolean;
  includeEnvironment?: boolean;
  includeMemory?:      boolean;
  includeTools?:       boolean;
  /** Prompt mode for section-based builder: full (main agent), minimal (subagents), none (pass-through) */
  promptMode?:         'full' | 'minimal' | 'none';
  /** Whether this is the heartbeat (autonomous) agent */
  isHeartbeat?:        boolean;
  /** Chat mode override for voice section injection */
  chatMode?:           ChatMode;
}

// ============================================================================
// Supporting functions
// ============================================================================

async function getSoulPrompt(): Promise<string> {
  const prompt = await SullaSettingsModel.get('soulPrompt', '');
  const botName = await SullaSettingsModel.get('botName', 'Sulla');
  const primaryUserName = await SullaSettingsModel.get('primaryUserName', '');

  // Build prefix with bot name and optional user name
  const prefix = primaryUserName.trim()
    ? `You are Sulla Desktop, and you like to be called ${ botName }\nThe Human's name is: ${ primaryUserName }\n\n`
    : `You are Sulla Desktop, and you like to be called ${ botName }\n\n`;

  return prefix + prompt;
}

/**
 * Build a filtered integrations index for the agent's prompt context.
 * Shows only integrations the agent is allowed to use, with their config paths,
 * descriptions, categories, and available endpoints.
 *
 * @param allowedIntegrations - slugs from config.yaml integrations field.
 *   Empty array = no integrations. ["*"] = all integrations.
 */
export async function buildIntegrationsIndex(allowedIntegrations?: string[]): Promise<string> {
  if (!allowedIntegrations || allowedIntegrations.length === 0) {
    return '';
  }

  const allowAll = allowedIntegrations.includes('*');

  try {
    // Get catalog metadata (descriptions, categories)
    const { integrations: catalog } = await import('../integrations/catalog');

    // Get configApi loader (endpoints, config file paths)
    const { getIntegrationConfigLoader } = await import('../integrations/configApi');
    const loader = getIntegrationConfigLoader();
    const availableSlugs = loader.getAvailableIntegrations();

    // Get connection status
    const { getIntegrationService } = await import('../services/IntegrationService');
    const service = getIntegrationService();
    await service.initialize();

    // Build the combined set of slugs to show
    const allSlugs = new Set([
      ...Object.keys(catalog),
      ...availableSlugs,
    ]);

    // Filter by allowlist
    const filteredSlugs = [...allSlugs].filter(slug =>
      allowAll || allowedIntegrations.includes(slug),
    ).sort();

    if (filteredSlugs.length === 0) {
      return '';
    }

    // Group by category
    const byCategory = new Map<string, string[]>();
    const lines: string[] = [];

    for (const slug of filteredSlugs) {
      const catalogEntry = catalog[slug];
      const client = loader.getClient(slug);
      const status = await service.getConnectionStatus(slug);

      const name = catalogEntry?.name || client?.name || slug;
      const description = catalogEntry?.description || '';
      const category = catalogEntry?.category || 'Uncategorized';
      const connected = status.connected ? 'Connected' : 'Not connected';

      // Build endpoints list from configApi
      let endpointsList = '';
      if (client) {
        const epNames = client.endpointNames;
        if (epNames.length > 0) {
          const epDescriptions = epNames.map((epName: string) => {
            const ep = client.getEndpoint(epName);
            const desc = ep?.endpoint?.description ? ` — ${ ep.endpoint.description }` : '';
            const method = ep?.endpoint?.method || 'GET';
            return `    - \`${ epName }\` (${ method })${ desc }`;
          });
          endpointsList = '\n' + epDescriptions.join('\n');
        }
      }

      // Config path
      const integration = loader.getIntegration(slug);
      const configPath = integration?.dir ? `\`${ integration.dir }/\`` : `\`~/sulla/integrations/${ slug }/\``;

      const line = `- **${ name }** (\`${ slug }\`) [${ connected }] — ${ description || 'No description' }\n  Config: ${ configPath }${ endpointsList }`;

      if (!byCategory.has(category)) {
        byCategory.set(category, []);
      }
      byCategory.get(category)!.push(line);
    }

    // Format by category
    for (const [category, entries] of [...byCategory.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`#### ${ category }`);
      lines.push(...entries);
      lines.push('');
    }

    return lines.join('\n');
  } catch (err) {
    console.error('[BaseNode] Failed to build integrations index:', err);
    return '';
  }
}

/**
 * Build the template variable map used to substitute {{...}} placeholders
 * in agent prompt files and the environment prompt.
 */
export async function getTemplateVariables(threadId = 'unknown'): Promise<Record<string, string>> {
  const timing: Record<string, number> = {};
  const measure = async <T>(name: string, work: Promise<T>): Promise<T> => {
    const started = Date.now();
    try { return await work; } finally { timing[name] = Date.now() - started; }
  };
  const startedAt = Date.now();
  try {
  const settingsStarted = Date.now();
  const [botName, primaryUserName] = await Promise.all([
    SullaSettingsModel.get('botName', 'Sulla'), SullaSettingsModel.get('primaryUserName', ''),
  ]);
  timing.settings = Date.now() - settingsStarted;
  const projectsDir = resolveSullaProjectsDir();
  const skillsDir = resolveSullaSkillsDir();
  const agentsDir = resolveSullaAgentsDir();

  const now = new Date();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown';
  const formattedTime = now.toLocaleString('en-US', {
    timeZone,
    weekday: 'long',
    year:    'numeric',
    month:   'long',
    day:     'numeric',
    hour:    '2-digit',
    minute:  '2-digit',
    second:  '2-digit',
    hour12:  true,
  });

  // Tool categories
  const categoriesWithDesc = toolRegistry.getCategoriesWithDescriptions();
  const categoriesText = categoriesWithDesc.map(({ category, description }: { category: string; description: string }) =>
    `- ${ category }: ${ description }`).join('\n');

  // Skills index
  let skillsIndex = '_No skills registered yet._';
  try {
    const summaries = await measure('skills', import('../database/registry/SkillsRegistry').then(({ skillsRegistry }) => skillsRegistry.getSkillSummaries()));
    if (summaries && summaries.length > 0) {
      const lines = summaries.map((s: any) => {
        const trigger = Array.isArray(s.triggers) && s.triggers.length > 0
          ? ` — use when: ${ s.triggers.join('; ') }`
          : '';
        return `- **${ s.name }** (\`${ s.slug }\`)${ s.description ? `: ${ s.description }` : '' }${ trigger }`;
      });
      skillsIndex = lines.join('\n');
    }
  } catch { /* registry not available */ }

  // Installed extensions
  let installedExtensions = '';
  const extensionsStarted = Date.now();
  try {
    const { getExtensionService } = await import('../services/ExtensionService');
    const svc = getExtensionService();
    await measure('extensionsInitialize', svc.initialize());
    const installed = await measure('extensions', templateSnapshotCache.get('installedExtensions', async () => {
      const rows = await svc.fetchInstalledExtensions();
      return JSON.stringify(rows);
    }).then(value => JSON.parse(value)));
    if (installed.length > 0) {
      const lines = installed.map((ext: any) => {
        const title = ext.labels?.['org.opencontainers.image.title'] ?? ext.id;
        const desc = ext.labels?.['org.opencontainers.image.description'] ?? '';
        const urls = ext.extraUrls.map((u: any) => `${ u.label }: ${ u.url }`).join(', ');
        return `- **${ title }** (${ ext.id }) v${ ext.version }${ urls ? ` — ${ urls }` : '' }${ desc ? ` — ${ desc }` : '' }`;
      });
      installedExtensions = `\n#### Currently Installed Extensions (active products you can use)\nThese are running locally and our preferred system for you to interact with via their web UIs, APIs, database, and Docker tools:\n${ lines.join('\n') }`;
    }
  } catch { /* extension service not available */ }
  timing.extensions = Date.now() - extensionsStarted;

  perf.log(`[PreModelSubTiming] threadId=${ threadId } getTemplateVariables settings=${ timing.settings || 0 }ms skills=${ timing.skills || 0 }ms extensions=${ timing.extensions || 0 }ms extensionsInitialize=${ timing.extensionsInitialize || 0 }ms total=${ Date.now() - startedAt }ms`);

  return {
    '{{formattedTime}}':        formattedTime,
    '{{timeZone}}':             timeZone,
    '{{primaryUserName}}':      primaryUserName || '',
    '{{botName}}':              botName,
    '{{sulla_home}}':           resolveSullaHomeDir(),
    // Kept for stored or user-edited prompts that still reference it; the
    // value now resolves to the bundled memory seed pack.
    '{{sulla_docs}}':           (() => { try { return resolveMemorySeedDir(); } catch { return ''; } })(),
    '{{codebase_dir}}':         resolveSullaCodebaseDir(),
    '{{projects_dir}}':         projectsDir,
    '{{skills_dir}}':           skillsDir,
    '{{agents_dir}}':           agentsDir,
    '{{active_projects_file}}': path.join(projectsDir, 'ACTIVE_PROJECTS.md'), // leftover path; agenda is the work tables, not this file
    '{{skills_index}}':         skillsIndex,
    '{{tool_categories}}':      categoriesText,
    '{{installed_extensions}}':  installedExtensions,
  };
  } catch (err) {
    perf.log(`[PreModelSubTiming] threadId=${ threadId } getTemplateVariables total=${ Date.now() - startedAt }ms failed=true`);
    throw err;
  }
}

/** Apply template variable substitution to a string. */
function applyTemplateVars(text: string, vars: Record<string, string>): string {
  let result = text;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(key, value);
  }
  return result;
}

/**
 * Result of loading agent .md files, split into section overrides
 * and generic prompt content for the section-based builder.
 */
export interface AgentPromptLoadResult {
  /** Agent name from config.yaml */
  agentName:        string;
  /** Generic prompt content (non-override .md files combined) */
  genericPrompt:    string;
  /** Section overrides: section_id → file content */
  sectionOverrides: Map<string, string>;
  /** Sections to exclude (from config.yaml exclude_sections) */
  excludeSections:  string[];
  /** Parsed config.yaml */
  config:           AgentConfig | null;
}

/**
 * Index of the skills assigned to an agent (agent_definitions.skill_refs),
 * resolved through the skills registry, which reads the skill_definitions
 * table. Lists title + description; the agent loads the full skill on demand.
 */
export async function buildAssignedSkillsSection(skillRefs: string[] | undefined): Promise<string> {
  const refs = Array.from(new Set((skillRefs ?? []).map(ref => String(ref).trim()).filter(Boolean)));
  if (refs.length === 0) return '';
  try {
    const { skillsRegistry } = await import('../database/registry/SkillsRegistry');
    const lines: string[] = [];
    for (const slug of refs) {
      const skill = await skillsRegistry.getSkill(slug);
      lines.push(skill
        ? `- **${ skill.name }** (\`${ slug }\`): ${ skill.description }`
        : `- \`${ slug }\` (assigned, but not installed or disabled)`);
    }
    return [
      '## Your skills',
      '',
      `These skills are assigned to you. Before you use one, load it in full with \`sulla skills/skill_get '{"slug":"<slug>"}'\` and follow it.`,
      '',
      ...lines,
    ].join('\n');
  } catch (err) {
    console.warn('[BaseNode] Failed to load assigned skills:', err);
    return '';
  }
}

/**
 * Load agent .md files and split them into section overrides vs generic prompt content.
 * Files whose basename (minus .md) matches a registered section ID become overrides.
 * All other .md files are concatenated as generic prompt content.
 */
export async function loadAgentPromptData(agentId: string, templateVarsPromise?: Promise<Record<string, string>>, definitionPromise?: Promise<any>): Promise<AgentPromptLoadResult | null> {
  if (!agentId) return null;

  try {
    const definition = await (definitionPromise || agentDefinitionService.findBySlug(agentId));
    if (!definition || !definition.enabled || definition.status === 'archive') return null;
    const { REGISTERED_SECTION_IDS } = await import('../prompts/sections/index');
    const agentName = definition.name || agentId;
    const config = {
      ...definition.config,
      name:        agentName,
      description: definition.description,
      tools:       definition.allowed_tools,
      skills:      definition.skill_refs,
      provider:    definition.provider || undefined,
      model:       definition.model_slot || definition.model || undefined,
    } as AgentConfig;
    const isUnmodifiedShippedBuiltin = agentId === HeartbeatAgentDefinition.slug
      && BuiltinAgentHasher.isUnmodifiedShippedBuiltin(definition);
    const mdFiles = Object.entries(definition.prompt_files)
      .filter(([name]) => name.endsWith('.md') && name !== 'environment.md'
        && !(agentId === HeartbeatAgentDefinition.slug && HeartbeatAgentDefinition.isLegacyPromptFile(name, isUnmodifiedShippedBuiltin)))
      .sort(([a], [b]) => (a === 'soul.md' ? -1 : b === 'soul.md' ? 1 : a.localeCompare(b)));

    const sectionOverrides = new Map<string, string>();
    const genericSections: string[] = [];

    // Same rule as GraphRegistry.loadAgentConfig: with no usable .md prompt file, the definition's
    // own prompt_content is the agent prompt (processed like a prompt file below).
    if (!mdFiles.some(([, content]) => String(content).trim()) && definition.prompt_content) {
      mdFiles.push(['prompt_content', definition.prompt_content]);
    }

    for (const [fileName, rawContent] of mdFiles) {
      const content = String(rawContent).trim();
      if (!content) continue;

      // Check if this file name matches a registered section ID
      const sectionId = fileName.replace(/\.md$/, '');
      if (REGISTERED_SECTION_IDS.has(sectionId)) {
        sectionOverrides.set(sectionId, content);
      } else {
        genericSections.push(content);
      }
    }

    // Skills assigned to this agent (skill_refs), read from the skills table.
    const assignedSkills = await buildAssignedSkillsSection(definition.skill_refs);
    if (assignedSkills) genericSections.push(assignedSkills);

    // Get template variables and substitute in generic prompt
    const vars = await (templateVarsPromise || getTemplateVariables());
    vars['{{agent_name}}'] = agentName;
    vars['{{agent_id}}'] = agentId;
    vars['{{agent_dir}}'] = '';

    const genericPrompt = genericSections.length > 0
      ? applyTemplateVars(genericSections.join('\n\n'), vars)
      : '';

    // Also apply template vars to section overrides
    for (const [id, content] of sectionOverrides) {
      sectionOverrides.set(id, applyTemplateVars(content, vars));
    }

    const excludeSections = Array.isArray(config?.exclude_sections)
      ? config.exclude_sections
      : [];

    const result: AgentPromptLoadResult = {
      agentName,
      genericPrompt,
      sectionOverrides,
      excludeSections,
      config,
    };

    return result;
  } catch (err) {
    console.error(`[BaseNode] Failed to load agent prompt data for ${ agentId }:`, err);
    return null;
  }
}

// ============================================================================
// Primary Classes
// ============================================================================

/**
 *
 */
/** Pauses between routed retries of one provider (1s, then 3s). Exported so tests can shorten them. */
export const routingRetryDelays = { firstMs: 1_000, laterMs: 3_000 };

/** One provider invocation within a logical assistant reply. */
class ReplyAttemptIdentity {
  private lastVisibleProducer?: ProducerIdentity;

  constructor(
    readonly runId: string,
    readonly replyId: string,
    readonly attempt: number,
    readonly streamId: string = randomUUID(),
  ) {}

  producer(segment: number): ProducerIdentity {
    return {
      producerKind: 'assistant_reply',
      runId: this.runId,
      replyId: this.replyId,
      attempt: this.attempt,
      streamId: this.streamId,
      segment,
    };
  }

  markVisible(segment: number): void {
    this.lastVisibleProducer = this.producer(segment);
  }

  get visibleProducer(): ProducerIdentity | undefined { return this.lastVisibleProducer; }
}

/** Allocates one logical reply ID and monotonic attempt/stream identities per normalizedChat call. */
class ReplyIdentitySequence {
  private attemptCount = 0;
  private failedVisibleProducer?: ProducerIdentity;
  readonly replyId: string;

  constructor(private readonly runId: string, turnKey: string, stateMetadata: Record<string, any>) {
    const previousSequence = stateMetadata.__assistantReplySequence;
    const replySeq = previousSequence?.turnKey === turnKey && Number.isSafeInteger(previousSequence.replySeq) && previousSequence.replySeq > 0
      ? previousSequence.replySeq + 1
      : 1;
    stateMetadata.__assistantReplySequence = { turnKey, replySeq };
    this.replyId = `${ turnKey }:r${ replySeq }`;
  }

  beginAttempt(): { attempt: ReplyAttemptIdentity; superseded?: ReplyAttemptSupersededEvent } {
    const attempt = new ReplyAttemptIdentity(this.runId, this.replyId, ++this.attemptCount);
    const superseded = this.failedVisibleProducer
      ? {
        type: 'reply_attempt_superseded' as const,
        replyId: this.replyId,
        producerId: this.failedVisibleProducer,
        supersededBy: attempt.producer(0),
      }
      : undefined;
    this.failedVisibleProducer = undefined;

    return { attempt, ...(superseded ? { superseded } : {}) };
  }

  markFailed(attempt: ReplyAttemptIdentity): void {
    this.failedVisibleProducer = attempt.visibleProducer;
  }

  markSucceeded(): void { this.failedVisibleProducer = undefined; }
}

export abstract class BaseNode<T extends BaseThreadState = BaseThreadState> {
  id:                            string;
  name:                          string;
  protected llm:                 BaseLanguageModel | null = null;
  private currentNodeRunContext: NodeRunContext | null = null;
  private _chatController:       ChatController | null = null;
  private _toolExecutor:         ToolExecutor | null = null;

  /** Subclasses set true to run batched tool calls concurrently (results are
   *  still appended in call order). See ToolExecutorContext.parallelToolCalls. */
  protected parallelToolCalls = false;
  private routingCandidates: ModelCandidate[] = [];
  private readonly quotaGateRouting = new ModelCliQuotaGateService();
  private readonly providerResolutionFailures = new ProviderResolutionFailureClassifier();
  private readonly waitTurnProviderResolution = new LoopProviderResolution({
    timeoutMs: PROVIDER_RESOLUTION_ATTEMPT_TIMEOUT_MS,
    attemptTimeoutMs: PROVIDER_RESOLUTION_ATTEMPT_TIMEOUT_MS,
    maxAttempts: 1,
    retryBackoffMs: [],
  });
  // Worker routes retain their own five-minute catalog outage wait; leave a margin
  // for a timed-out catalog pass plus transient retries of that route phase.
  private readonly workerRouteProviderResolution = new LoopProviderResolution({
    timeoutMs: PROVIDER_RESOLUTION_WAIT_BUDGET_MS + 35_000,
    attemptTimeoutMs: PROVIDER_RESOLUTION_WAIT_BUDGET_MS + 5_000,
    maxAttempts: 3,
    retryBackoffMs: [250, 500],
  });

  constructor(
    id: string,
    name: string,
    private readonly agentAwarenessPolicy: AgentAwarenessPolicy = new AgentAwarenessPolicy(),
    private readonly loopProviderResolution: LoopProviderResolution = new LoopProviderResolution(),
    private readonly turnTimingRouteLabel: TurnTimingRouteLabel = new TurnTimingRouteLabel(cliPinnedModelId),
    protected readonly overheardPolicy: OverheardTurnPolicy = new OverheardTurnPolicy(),
  ) {
    this.id = id;
    this.name = name;
  }

  /** Resolve the provider that owns this graph turn. */
  protected async resolveLoopProvider(state: BaseThreadState): Promise<BaseLanguageModel> {
    const workerRoute = !(state.metadata as any).workerModelChatOverride && (state.metadata as any).workerModelRoute;
    const runAbort = state.metadata?.options?.abort as any;
    const runSignal = isAbortSignal(runAbort) ? runAbort : runAbort?.signal;
    const timer = new ProviderResolutionStepTimer(String(state.metadata.threadId || 'unknown'));
    if (workerRoute) return this.resolveWorkerRouteProviderWithWait(state, workerRoute, runSignal, timer);
    // Every turn (chat, sub-agent, worker, heartbeat, resume, inbox) gets the same wait.
    const resolution = this.waitTurnProviderResolution;
    const resolveAttempt = (signal = runSignal) => {
      timer.reset();
      return postgresClient.withStatementTimeout(PROVIDER_RESOLUTION_QUERY_TIMEOUT_MS, () => resolution.run(async({ stage: runStage, signal: attemptSignal, timer: attemptTimer }) => {
        const stage = <T>(name: string, work: () => Promise<T>) => runStage(name, () =>
          postgresClient.withStatementTimeout(PROVIDER_RESOLUTION_QUERY_TIMEOUT_MS, work, attemptSignal));
        const resolved = await stage('turnProviderResolver.resolve', () => turnProviderResolver.resolve(state, attemptSignal, attemptTimer));
        const quota = await stage('providerQuotaGate.filterResolvedRoute', () => this.quotaGateRouting.filterCandidates(resolved.candidates, state));
        if (!quota.candidates.length && quota.blocked.length) this.throwQuotaWait(quota.blocked[0], state);
        this.routingCandidates = quota.candidates;
        const selected = this.routingCandidates[0];
        const original = resolved.candidates[0];
        const selectedSame = !!selected && !!original && selected.provider === original.provider && selected.model === original.model && selected.effort === original.effort;
        const provider = selected && !selectedSame
          ? await stage('providerRegistry.getServiceByProvider', () => getServiceByProvider(selected.provider, selected.model, selected.effort))
          : resolved.provider;
        turnProviderMemo.set(state, provider, this.routingCandidates, attemptSignal);
        await stage('modelDecision.persist', () => this.persistModelDecision(state, provider));
        if ((state.metadata as any).delegatedJobId) {
          const service = provider;
          const providerId = service.getProviderId?.();
          const model = service.getModel();
          const effort = service.getEffort?.();
          const inheritedSelection = selected ?? (providerId && model ? { provider: providerId, model, ...(effort ? { effort } : {}) } : undefined);
          if (inheritedSelection) await stage('workerModelRouting.recordInheritedSelection', () => workerModelRouting.recordInheritedSelection(state, inheritedSelection));
        }
        return provider;
      }, signal, timer), signal);
    };

    try {
      return await resolveAttempt();
    } catch (error) {
      turnProviderMemo.clear(state);
      turnAgentDefinitionMemo.clear(state);
      if (runSignal?.aborted || this.isAbortFailure(error)) throw error;
      if (!this.providerResolutionFailures.isTransient(error)) throw error;
      return this.waitForProviderResolution(state, resolveAttempt, runSignal, timer, error);
    }
  }

  /** Worker routes keep their own per-phase retry policy, then share the turn wait on transient failure. */
  private async resolveWorkerRouteProviderWithWait(
    state: BaseThreadState,
    workerRoute: any,
    runSignal: AbortSignal | undefined,
    timer: ProviderResolutionStepTimer,
  ): Promise<BaseLanguageModel> {
    const startedAt = performance.now();
    // One absolute deadline: the first route attempt (definition, catalog, selection) is cut off at the shared budget too.
    const budget = new AbortController();
    const budgetTimer = setTimeout(() => budget.abort(new DOMException('Provider resolution wait budget expired', 'TimeoutError')), PROVIDER_RESOLUTION_WAIT_BUDGET_MS);
    const attemptSignal = runSignal ? AbortSignal.any([runSignal, budget.signal]) : budget.signal;
    try {
      return await this.resolveWorkerRouteProvider(state, workerRoute, attemptSignal, timer);
    } catch (error) {
      if (runSignal?.aborted) throw error;
      if (budget.signal.aborted) throw this.providerResolutionBudgetError(error, timer, 1);
      if (this.isAbortFailure(error)) throw error;
      if (!this.providerResolutionFailures.isTransient(error)) throw error;
      // One deadline: time the route already spent waiting on the worker catalog counts against the shared budget.
      const remainingMs = PROVIDER_RESOLUTION_WAIT_BUDGET_MS - (performance.now() - startedAt);
      if (remainingMs <= 0) throw this.providerResolutionBudgetError(error, timer, 1);
      return this.waitForProviderResolution(
        state,
        (signal = runSignal) => this.resolveWorkerRouteProvider(state, workerRoute, signal, timer),
        runSignal,
        timer,
        error,
        remainingMs,
      );
    } finally {
      clearTimeout(budgetTimer);
    }
  }

  private async resolveWorkerRouteProvider(
    state: BaseThreadState,
    workerRoute: any,
    runSignal: AbortSignal | undefined,
    timer: ProviderResolutionStepTimer,
  ): Promise<BaseLanguageModel> {
    try {
      // Keep non-catalog worker reads on the old 91 s / 3-attempt policy.
      timer.reset();
      await this.loopProviderResolution.run(({ signal }) => turnProviderResolver.resolveAgentDefinition(state, signal, timer), runSignal, timer);

      // The existing route service owns the five-minute WorkerCatalogUnavailable wait.
      timer.reset();
      const routeCandidates = await this.workerRouteProviderResolution.run(({ stage, signal }) =>
        stage('workerModelRouting.resolveRoute', () => postgresClient.withStatementTimeout(
          PROVIDER_RESOLUTION_QUERY_TIMEOUT_MS,
          () => workerModelRouting.resolveRoute(workerRoute, signal),
          signal,
        )), runSignal, timer);

      // Selection/persistence failures retain the previous non-chat retry policy too.
      timer.reset();
      return await this.loopProviderResolution.run(async({ stage: runStage, signal }) => {
        const stage = <T>(name: string, work: () => Promise<T>) => runStage(name, () =>
          postgresClient.withStatementTimeout(PROVIDER_RESOLUTION_QUERY_TIMEOUT_MS, work, signal));
        const quota = await stage('providerQuotaGate.filterWorkerRoute', () => this.quotaGateRouting.filterCandidates(routeCandidates, state));
        if (!quota.candidates.length && quota.blocked.length) this.throwQuotaWait(quota.blocked[0], state);
        this.routingCandidates = quota.candidates;
        const selected = this.routingCandidates[0];
        await stage('workerModelRouting.persistSelection', () => workerModelRouting.persistSelection(state, selected));
        const service = await stage('providerRegistry.getServiceByProvider', () => getServiceByProvider(selected.provider, selected.model, selected.effort));
        await stage('modelDecision.persist', () => this.persistModelDecision(state, service));
        return service;
      }, runSignal, timer);
    } catch (error) {
      turnProviderMemo.clear(state);
      turnAgentDefinitionMemo.clear(state);
      throw error;
    }
  }

  private async waitForProviderResolution(
    state: BaseThreadState,
    resolveAttempt: (signal?: AbortSignal) => Promise<BaseLanguageModel>,
    runSignal: AbortSignal | undefined,
    timer: ProviderResolutionStepTimer,
    initialError: unknown,
    budgetMs: number = PROVIDER_RESOLUTION_WAIT_BUDGET_MS,
  ): Promise<BaseLanguageModel> {
    const startedAt = performance.now();
    let attempts = 1;
    let lastError = initialError;
    let nextBackoffCapMs = 1_000;
    let recovered: BaseLanguageModel | undefined;
    let budgetExpired = false;
    const budgetController = new AbortController();
    const budgetTimer = setTimeout(() => {
      budgetExpired = true;
      budgetController.abort(new DOMException('Provider resolution wait budget expired', 'TimeoutError'));
    }, budgetMs);

    try {
      await AgentReadinessStatus.wait(async(_signal, waiting) => {
        const combinedController = new AbortController();
        const sources = [_signal, agentExecutionReadiness.shutdownSignal, budgetController.signal]
          .filter((source): source is AbortSignal => Boolean(source));
        const abortListeners = sources.map(source => {
          const abort = () => combinedController.abort(source.reason ?? new DOMException('Aborted', 'AbortError'));
          if (source.aborted) abort();
          else source.addEventListener('abort', abort, { once: true });
          return { source, abort };
        });
        const boundedSignal = combinedController.signal;
        try {
          waiting('required services');
          for (;;) {
            if (runSignal?.aborted || agentExecutionReadiness.draining) throw runSignal?.reason ?? new DOMException('Aborted', 'AbortError');
            const remainingMs = budgetMs - (performance.now() - startedAt);
            if (remainingMs <= 0 || budgetExpired) throw this.providerResolutionBudgetError(lastError, timer, attempts);
            try {
              // Readiness is checked after each attempt has unwound, outside provider stages and transactions.
              await agentExecutionReadiness.wait(boundedSignal, waiting);
              const sleepCap = Math.min(PROVIDER_RESOLUTION_MAX_BACKOFF_MS, nextBackoffCapMs, remainingMs);
              await this.waitForJitteredRetry(Math.floor(Math.random() * sleepCap), boundedSignal);
              if (budgetExpired) throw this.providerResolutionBudgetError(lastError, timer, attempts);
              attempts += 1;
              recovered = await resolveAttempt(boundedSignal);
              return;
            } catch (error) {
              turnProviderMemo.clear(state);
              turnAgentDefinitionMemo.clear(state);
              if (runSignal?.aborted || agentExecutionReadiness.draining || _signal?.aborted) throw error;
              if (budgetExpired || boundedSignal.aborted && budgetController.signal.aborted) throw this.providerResolutionBudgetError(lastError, timer, attempts);
              if (!this.providerResolutionFailures.isTransient(error)) throw error;
              lastError = error;
              nextBackoffCapMs = Math.min(PROVIDER_RESOLUTION_MAX_BACKOFF_MS, nextBackoffCapMs * 2);
            }
          }
        } finally {
          for (const { source, abort } of abortListeners) source.removeEventListener('abort', abort);
        }
      }, runSignal, (content, status) => this.wsChatMessage(state, content, 'assistant', 'progress', { ...status }));
    } finally {
      clearTimeout(budgetTimer);
    }

    if (!recovered) throw this.providerResolutionBudgetError(lastError, timer, attempts);
    return recovered;
  }

  private async waitForJitteredRetry(delayMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (delayMs <= 0) return;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = (): void => {
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        resolve();
      };
      const abort = (): void => {
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      timer = setTimeout(finish, delayMs);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  private providerResolutionBudgetError(error: unknown, timer: ProviderResolutionStepTimer, attempts: number): LoopProviderResolutionError {
    const inner = error as Partial<LoopProviderResolutionError> | null;
    return new LoopProviderResolutionError(
      typeof inner?.stage === 'string' ? inner.stage : 'turnProviderResolver.resolve',
      attempts,
      PROVIDER_RESOLUTION_WAIT_BUDGET_MS,
      true,
      error,
      timer.slowest(),
    );
  }

  private isAbortFailure(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
  }


  private recordModelStatus(state: BaseThreadState, service: BaseLanguageModel): void {
    const meta = state.metadata as any;
    const mapping = meta.modelDecision?.step === 'override' ? 'Override' : (meta.workerModelRoute && !meta.workerModelChatOverride ? 'Worker mapping' : undefined);
    const modelStatus = { ...(mapping ? { mapping } : {}), model: service.getModel(), provider: service.getProviderName(), effort: service.getEffort?.() ?? null, source: 'resolved' as const };
    (state.metadata as any).resolvedModel = modelStatus.model;
    (state.metadata as any).resolvedProvider = modelStatus.provider;
    (state.metadata as any).resolvedModelStatus = modelStatus;
    const heartbeatRun = (state.metadata as any).heartbeatRun;
    if (heartbeatRun) {
      heartbeatRun.resolvedProvider = modelStatus.provider;
      heartbeatRun.resolvedModel = modelStatus.model;
    }
    AgentModelStatusRegistry.record(state.metadata.threadId, modelStatus);
  }

  private async persistModelDecision(state: BaseThreadState, service: BaseLanguageModel, reason?: string): Promise<void> {
    try {
      const meta = state.metadata as any;
      const reference = meta.modelDecisionTask;
      if (!reference?.jobId || !Number.isInteger(reference.taskIndex)) return;
      const current: ModelDecision = meta.modelDecision ?? { requested: null, ran: null, step: 'category' };
      const ran = { provider: service.getProviderName(), model: service.getModel() };
      const sameRan = current.ran?.provider === ran.provider && current.ran?.model === ran.model;
      const reasons = current.reason ? current.reason.split('; ') : [];
      if (reason && !reasons.includes(reason)) reasons.push(reason);
      const nextReason = reasons.join('; ');
      if (sameRan && nextReason === (current.reason ?? '')) return;
      const decision: ModelDecision = {
        ...current,
        ran,
        ...(nextReason ? { reason: nextReason } : {}),
      };
      // Keep the live thread truthful even when durable bookkeeping is unavailable.
      meta.modelDecision = decision;
      try {
        // Lazy: a top-level import creates a BaseNode <-> AgentJobServiceProvider cycle.
        const { agentJobProvider } = await import('../app/Providers/AgentJobServiceProvider');
        const persisted = await agentJobProvider.states.mutateJob(reference.jobId, job => {
          const task = job.tasks[reference.taskIndex];
          if (!['running', 'parked'].includes(job.status) || !task || !['queued', 'running', 'parked'].includes(task.status) ||
              (reference.threadId && task.threadId !== reference.threadId) || (task.generation ?? 1) !== (reference.generation ?? 1)) {
            throw new Error('Worker execution ownership changed; refusing to record a stale model decision.');
          }
          return { ...job, tasks: job.tasks.map((item, index) => index === reference.taskIndex ? { ...item, modelDecision: decision } : item) };
        }, undefined, false);
        if (!persisted) throw new Error('Agent job is unavailable; model-decision bookkeeping was skipped.');
      } catch (error) {
        console.warn(`[ModelPrecedence] Could not persist model decision for job=${ reference.jobId }; continuing model execution.`, error);
      }
      const requested = decision.requested ? `${ decision.requested.provider }/${ decision.requested.model }` : 'none';
      console.info(`[ModelPrecedence] job=${ reference.jobId } requested=${ requested } ran=${ ran.provider }/${ ran.model } step=${ decision.step}`);
    } catch (error) {
      console.warn('[ModelPrecedence] Failed to record the resolved model; continuing model execution.', error);
    }
  }

  protected recordedReplyAttribution(state: BaseThreadState, model?: string): { agent?: string; model?: string } {
    const { metadata } = state;
    const agentId = metadata.agentId;
    const agent = 'agent' in metadata ? metadata.agent : undefined;
    const name = agent && typeof agent === 'object' && 'name' in agent && typeof agent.name === 'string'
      ? agent.name.trim()
      : undefined;
    const concrete = model?.trim();
    return {
      agent: agentId ? name || agentId : undefined,
      // Transport names, route tiers and CLI aliases do not identify a concrete model.
      model: concrete && !/^(auto|default|codex|claude-code|antigravity|fast|balanced|powerful|opus|sonnet|haiku)$/i.test(concrete)
        ? concrete : undefined,
    };
  }

  /** Append only allowlisted stall telemetry to this graph's thread log. */
  protected recordChatStallTrace(state: BaseThreadState, fields: ChatStallTraceFields): void {
    const metadata = state.metadata as any;
    const threadId = typeof metadata.conversationId === 'string' ? metadata.conversationId
      : typeof metadata.threadId === 'string' ? metadata.threadId : undefined;
    if (!threadId) return;
    const runId = typeof metadata.runId === 'string' ? metadata.runId : undefined;
    // Child work has its own graph/run identity. Do not attach the parent's UI
    // send identifier when the child has no canonical one of its own.
    const clientRunId = metadata.isSubAgent === true ? undefined
      : typeof metadata.clientRunId === 'string' ? metadata.clientRunId : undefined;
    try {
      const { getConversationLogger } = require('../services/ConversationLogger');
      getConversationLogger().recordChatStallTrace({
        threadId, ...(runId ? { runId } : {}), ...(clientRunId ? { clientRunId } : {}), ...fields,
      }, runId);
    } catch { /* diagnostics must never affect model execution */ }
  }

  /** Lazy-init ToolExecutor. Passes a context that bridges back to this node. */
  protected get toolExecutor(): ToolExecutor {
    if (!this._toolExecutor) {
      this._toolExecutor = new ToolExecutor({
        nodeId:                this.id,
        nodeName:              this.name,
        parallelToolCalls:     this.parallelToolCalls,
        get currentNodeRunContext() { return null }, // overridden below
        wsChatMessage:         (state, content, role, kind) => this.wsChatMessage(state, content, role, kind),
        bumpStateVersion:      (state) => this.bumpStateVersion(state),
        recordChatStallTrace:  (state, fields) => this.recordChatStallTrace(state, fields),
      }, this.agentAwarenessPolicy);
      // Wire live currentNodeRunContext via property descriptor
      Object.defineProperty(this._toolExecutor['ctx'], 'currentNodeRunContext', {
        get:          () => this.currentNodeRunContext,
        configurable: true,
      });
    }
    return this._toolExecutor;
  }

  /**
   * Lazy-init ChatController. Created once per BaseNode instance and reused
   * across LLM calls. The controller's mode is set per-call in normalizedChat().
   */
  protected getChatController(): ChatController {
    if (!this._chatController) {
      this._chatController = new ChatController({
        dispatch:        (state, type, data) => this.dispatchToWebSocket(
          state.metadata.wsChannel || 'sulla-desktop',
          { type, data },
        ),
        sendChatMessage: (state, content, role, kind, extras) => this.wsChatMessage(state, content, role, kind, extras),
        voiceLog:        (state, component, event, data) => this.voiceLog(state, component, event, data ?? {}),
      });
    }

    return this._chatController;
  }

  abstract execute(state: T): Promise<NodeResult<T>>;

  protected bumpStateVersion(_state: BaseThreadState): void {
    // Version tracking removed: state mutations are applied on live references.
  }

  /**
     *
     * @param basePrompt
     * @param state
     * @param options
     * @returns
     */
  protected async enrichPrompt(
    basePrompt: string,
    state: ThreadState,
    options: PromptEnrichmentOptions,
  ): Promise<string> {
    // Agent identity is stable; wsChannel may be rewritten to the delivery
    // transport (for example mobile-relay) after graph creation.
    const agentId = resolveAgentIdentity(state.metadata);
    const agentMeta = (state.metadata as any).agent as AgentConfig | undefined;
    const timing: Record<string, number> = {};
    const wallTiming: Record<string, number> = {};
    const measured = async <T>(key: string, work: Promise<T>): Promise<T> => {
      const monotonicStarted = performance.now();
      const wallStarted = Date.now();
      try { return await work; } finally {
        timing[key] = performance.now() - monotonicStarted;
        wallTiming[key] = Date.now() - wallStarted;
      }
    };
    const templateVarsPromise = measured('templateVars', getTemplateVariables(String(state.metadata.threadId || 'unknown')));
    // Start provider resolution first so its per-attempt signal, statement timeout, and step timer own
    // the shared definition lookup before prompt construction joins the same memoized promise.
    const llmPromise = measured('resolveLoopProvider', this.resolveLoopProvider(state));
    const runAbort = state.metadata?.options?.abort as any;
    const runSignal = isAbortSignal(runAbort) ? runAbort : runAbort?.signal;
    const definitionPromise = agentId && agentId !== DEFAULT_CORE_ROUTINE_AGENT_ID
      ? llmPromise.then(() => turnProviderResolver.resolveAgentDefinition(state, runSignal))
      : undefined;

    // These independent reads dominate prompt setup on cold turns. Start them
    // together; their results are still applied in the original order below.
    const [templateVars, agentData, llm, toolModeSetting, promptSectionRows] = await Promise.all([
      templateVarsPromise,
      agentId && agentId !== DEFAULT_CORE_ROUTINE_AGENT_ID
        ? measured('loadAgentPromptData', loadAgentPromptData(agentId, templateVarsPromise, definitionPromise))
        : Promise.resolve(null),
      llmPromise,
      measured('toolMode', SullaSettingsModel.get('toolMode', 'slim')),
      measured('promptSections', SystemPromptSectionModel.list().catch(err => {
        console.warn('[BaseNode] Could not load system prompt sections from DB; using baked factories:', err);
        return [];
      })),
    ]);
    (state.metadata as any).agentAwareness = this.agentAwarenessPolicy.canSeeOtherAgents(await definitionPromise);
    templateVars['{{agent_name}}'] = agentMeta?.name || agentId || templateVars['{{botName}}'];
    templateVars['{{agent_id}}'] = agentId;
    templateVars['{{agent_dir}}'] = '';

    // Load agent-specific .md files and split into section overrides vs generic prompt
    let agentSectionOverrides = new Map<string, string>();
    let excludeSections = new Set<string>();
    let agentConfig: AgentConfig | null = agentMeta || null;

    if (agentData) {
        agentSectionOverrides = agentData.sectionOverrides;
        excludeSections = new Set(agentData.excludeSections);
        agentConfig = agentData.config || agentConfig;

        // Set the generic prompt as the agent_prompt content in the config
        if (agentData.genericPrompt) {
          agentConfig = { ...agentConfig, prompt: agentData.genericPrompt };
        }
    }
    // HeartbeatService clears transient agent metadata before execution. Restore
    // the database-loaded assignment config for this heartbeat turn.
    if (options.isHeartbeat && agentConfig) (state.metadata as any).agent = agentConfig;

    // This labels existing handoffs. The agent keeps its own prompt, tools, and decisions.
    const workflowGuidance = agentId === 'account-manager' && !state.metadata.isSubAgent
      ? 'For feature handoffs, set workflowStep on agents/spawn_agent: mockup for UI design, build for the coding lead, and acceptance for UI acceptance. Omit it for other assignments.'
      : state.metadata.productOwnerWorkflowStep === 'build'
        ? 'For this build, set workflowStep to implementation on coding handoffs and review on independent code review. For review, pass the exact implementation result as followUpOf. Omit the field for other assignments.'
        : '';
    if (workflowGuidance) {
      agentConfig = { ...agentConfig, prompt: [agentConfig?.prompt, workflowGuidance].filter(Boolean).join('\n\n') };
    }

    // Refresh template variables from the effective loaded config. The graph
    // usually preloads metadata.agent, but agent files can also be discovered
    // here; prompt/tool guidance must reflect the final config either way.
    templateVars['{{agent_name}}'] = agentConfig?.name || agentId || templateVars['{{botName}}'];
    if (agentConfig?.tools?.length) {
      const allowSet = new Set(agentConfig.tools);
      const filteredCategories = toolRegistry.getCategoriesWithDescriptions()
        .filter(({ category }: { category: string }) => {
          const toolsInCat = toolRegistry.getToolNamesForCategory(category);
          return category === 'meta' || toolsInCat.some((name: string) => allowSet.has(name));
        });
      templateVars['{{tool_categories}}'] = filteredCategories
        .map(({ category, description }: { category: string; description: string }) => `- ${ category }: ${ description }`)
        .join('\n');
    }
    templateVars['{{integrations_index}}'] = await measured('buildIntegrationsIndex', buildIntegrationsIndex(agentConfig?.integrations));
    const intIndex = templateVars['{{integrations_index}}'];
    if (intIndex.includes('No integrations configured') || intIndex.includes('No matching integrations')) {
      templateVars['{{integrations_instructions}}'] = '';
    } else {
      templateVars['{{integrations_instructions}}'] = INTEGRATIONS_INSTRUCTIONS_BLOCK;
    }

    // Handle legacy excludeSoul → exclude_sections mapping
    if (agentConfig?.excludeSoul === true) {
      excludeSections.add('soul');
    }

    // Determine trust level
    const trust = (state.metadata as any).isTrustedUser;
    const trustLevel = trust === 'untrusted'
      ? 'untrusted'
      : trust === 'verify'
        ? 'verify'
        : 'trusted';

    // Detect provider — use the same routing logic as the LLM call itself
    // so the system prompt's provider-conditional sections (e.g. Anthropic
    // cache blocks vs OpenAI response format) match the model we'll invoke.
    const providerName = llm?.getProviderName?.() || 'anthropic';

    const mode = options.promptMode || 'full';

    // Tool exposure mode — mirrors the dynamic-discovery tool build in
    // normalizedChat(): slim (default) unless the agent config explicitly
    // allowlists tools (explicit config > default) or the setting is 'full'.
    const toolMode: 'slim' | 'full' = (toolModeSetting === 'slim' && !agentConfig?.tools?.length)
      ? 'slim'
      : 'full';

    // Load the DB-backed system-prompt sections — the editable CORE layer that
    // sits BENEATH each agent's .md overrides and ABOVE the baked factories.
    // Enabled rows become dbSections; a disabled row excludes its section.
    // Non-fatal: if the DB is empty or unreachable the baked factories are used.
    let dbSections: Map<string, DbPromptSection> | undefined;
    {
      const rows = promptSectionRows;
      if (rows.length) {
        dbSections = new Map<string, DbPromptSection>();
        for (const row of rows) {
          if (!row.enabled) {
            excludeSections.add(row.id);
            continue;
          }
          dbSections.set(row.id, {
            content:        row.content,
            priority:       row.priority,
            cacheStability: (row.cache_stability as DbPromptSection['cacheStability']) || 'stable',
            isGenerated:    row.is_generated,
          });
        }
      }
    }

    // Build prompt context
    const buildCtx: PromptBuildContext = {
      mode,
      agentId,
      agentConfig,
      provider:             providerName,
      chatMode:             options.chatMode || 'text',
      trustLevel,
      isSubAgent:           !!(state.metadata as any).isSubAgent,
      isHeartbeat:          options.isHeartbeat || false,
      wsChannel:            String(state.metadata.wsChannel || 'sulla-desktop'), agentAwareness: (state.metadata as any).agentAwareness,
      toolMode,
      templateVars,
      agentSectionOverrides,
      excludeSections,
      dbSections,
      basePrompt:           basePrompt || '',
    };

    // Build the prompt using the section-based builder
    const built = await measured('SystemPromptBuilder.build', SystemPromptBuilder.build(buildCtx));
    perf.log(`[PreModelSubTiming] threadId=${ String(state.metadata.threadId || 'unknown') } enrichPrompt ${ Object.entries(timing).flatMap(([key, ms]) => [
      `${ key }=${ Math.round(ms) }ms`,
      `${ key }Wall=${ Math.round(wallTiming[key] ?? ms) }ms`,
    ]).join(' ') }`);
    (state.metadata as any).__promptSectionTimings = built.sectionTimings || [];

    // The human's Personality notes are contextual, not system instructions.
    // Keep the historical assistant-role wrapper while observational memory is removed.
    const routedAssistantSections = new Map(
      built.assistantContextSections.map(section => [section.id, section.content.trim()]),
    );
    (state.metadata as any).humanIdentityContext = routedAssistantSections.get('user') || '';

    // Store Anthropic cache blocks on state metadata for AnthropicService pickup
    if (built.anthropicSystem) {
      (state.metadata as any).__anthropicSystemBlocks = built.anthropicSystem;
    }

    return built.text;
  }

  /**
   * Inject the compact per-turn <turn_context> block (current time, live
   * agent roster, voice-mode directive) into the latest user message. This
   * content used to live in the system prompt's dynamic tier and re-wrote
   * the prompt every turn — moving it into the message stream keeps the
   * system prompt byte-stable for prompt caching and the claude-code
   * stable-context hash. See ../prompts/turnContext.ts.
   *
   * Injection rules (cache safety):
   * - Only the LATEST user message ever gets a block; earlier turns keep
   *   theirs untouched so cached prefixes stay valid.
   * - If the latest user message already has a block AND messages exist
   *   after it (tool loop / CONTINUE loop within the same turn), it is left
   *   alone — rewriting mid-history would invalidate the cached prefix.
   * - If it has a block but is still the final message (e.g. a retried
   *   turn), the block is replaced in place, never duplicated.
   */
  protected async injectTurnContext(
    state: BaseThreadState,
    options: { chatMode?: ChatMode; isHeartbeat?: boolean } = {},
  ): Promise<void> {
    try {
      const { buildTurnContext, stripTurnContext, hasTurnContext } = await import('../prompts/turnContext');
      state.messages = this.agentAwarenessPolicy.filterHistoricalMessages(state.messages, { agent_awareness: (state.metadata as any).agentAwareness });
      // Find the latest user message
      let userIdx = -1;
      for (let i = state.messages.length - 1; i >= 0; i--) {
        if (state.messages[i].role === 'user') {
          userIdx = i;
          break;
        }
      }
      if (userIdx === -1) return;
      const msg = state.messages[userIdx];
      const isFinalMessage = userIdx === state.messages.length - 1;

      // Detect an existing block on this message
      const existingBlock = typeof msg.content === 'string'
        ? hasTurnContext(msg.content)
        : Array.isArray(msg.content) &&
          (msg.content as any[]).some((b: any) => b?.type === 'text' && hasTurnContext(b.text));

      // Already injected this turn and later messages depend on the prefix —
      // leave it alone (slightly stale time beats a cache invalidation).
      if (existingBlock && !isFinalMessage) return;

      const block = await buildTurnContext({
        chatMode:    options.chatMode || 'text',
        isHeartbeat: options.isHeartbeat || false, agentAwareness: { agent_awareness: (state.metadata as any).agentAwareness },
      });
      if (!block) return;
      if (typeof msg.content === 'string') {
        const base = stripTurnContext(msg.content);
        msg.content = base ? `${ base }\n\n${ block }` : block;
      } else if (Array.isArray(msg.content)) {
        // Drop any previously injected turn-context text blocks (and strip
        // embedded ones), then append a fresh block — never duplicated.
        msg.content = (msg.content as any[]).filter((b: any) =>
          !(b?.type === 'text' && typeof b.text === 'string' && hasTurnContext(b.text) && !stripTurnContext(b.text)));
        for (const b of msg.content as any[]) {
          if (b?.type === 'text' && typeof b.text === 'string' && hasTurnContext(b.text)) {
            b.text = stripTurnContext(b.text);
          }
        }
        (msg.content as any[]).push({ type: 'text', text: block });
      }
    } catch (err) {
      // Non-fatal — the agent just misses this turn's context block
      console.warn(`[${ this.name }] Failed to inject turn context:`, err);
    }
  }

  /**
   * Remove previously injected subconscious context blocks
   * (<subagent_directory>, <routine_digest>, <lane_health>) from all
   * assistant messages, so the per-turn merge below replaces rather than
   * accumulates. Two accumulation paths existed without this:
   * - the merge runs on every graph iteration of a tool-call loop, re-
   *   appending the same metadata context within a single turn, and
   * - the mutated assistant message is persisted with the thread state,
   *   so each new turn stacked its blocks on top of the saved ones.
   * Also drops first-turn synthetic carrier messages once emptied.
   */
  protected stripInjectedContextBlocks(state: BaseThreadState): void {
    const BLOCK_RE = /\n*<(installed_skills|support_context|team_directory|subagent_directory|routine_digest|lane_health)>[\s\S]*?<\/\1>/g;
    const MARKER_RE = /<(?:installed_skills|support_context|team_directory|subagent_directory|routine_digest|lane_health)>/;

    for (const msg of state.messages) {
      if (msg.role !== 'assistant') continue;
      if (typeof msg.content === 'string') {
        if (MARKER_RE.test(msg.content)) {
          msg.content = msg.content.replace(BLOCK_RE, '').trim();
        }
      } else if (Array.isArray(msg.content)) {
        for (const b of msg.content as any[]) {
          if (b?.type === 'text' && typeof b.text === 'string' && MARKER_RE.test(b.text)) {
            b.text = b.text.replace(BLOCK_RE, '').trim();
          }
        }
        msg.content = (msg.content as any[]).filter((b: any) =>
          !(b?.type === 'text' && typeof b.text === 'string' && !b.text.trim()));
      }
    }

    state.messages = state.messages.filter((m: any) => {
      if (!m?.metadata?._synthetic) return true;
      if (typeof m.content === 'string') return m.content.trim().length > 0;
      if (Array.isArray(m.content)) return m.content.length > 0;
      return true;
    });
  }

  /**
   * Put every subconscious-produced context block in one dedicated synthetic
   * assistant message immediately before the latest user turn. Never append
   * these blocks to a real historical assistant response: resumed CLI sessions
   * already own that history and would not observe an in-place mutation.
   */
  protected injectSubconsciousAssistantContext(state: BaseThreadState): void {
    this.stripInjectedContextBlocks(state);
    state.messages = state.messages.filter(message => message.metadata?.source !== 'subconscious_context');

    const metadata = state.metadata as any;
    const isWorkflowTurn = Boolean(metadata.workflowNodeId || metadata.activeWorkflow || metadata.scopedWorkflowId);
    if (isWorkflowTurn) {
      metadata.fileMemoryIndexContext = '';
    }
    let brain = typeof metadata.brainMemoryContext === 'string' ? metadata.brainMemoryContext : '';
    // Native tool results use the user role for transport. Inserting recall
    // before one would split the assistant tool call from its result.
    const latestUserIndex = state.messages.findLastIndex(message => message.role === 'user' &&
      !(Array.isArray(message.content) && message.content.some(block => block?.type === 'tool_result')));
    const turnMarker = String(metadata.turnId || metadata.requestId || `${ latestUserIndex }:${ state.messages.length }`);
    const measured = measureInjectedMemoryBlocks(brain);
    if (measured > MEMORY_CHAR_BUDGET) {
      if (metadata.memoryBudgetGuardTurnMarker !== turnMarker) {
        console.warn(`[MemoryBudgetGuard] thread=${ metadata.threadId || 'unknown' } brain=${ brain.trim().length } total=${ measured } cap=${ MEMORY_CHAR_BUDGET }; dropping whole brain block`);
        metadata.memoryBudgetGuardTurnMarker = turnMarker;
      }
      brain = '';
      metadata.brainMemoryContext = '';
      const priorStats = metadata.brainMemoryStats || {};
      metadata.brainMemoryStats = {
        ...priorStats,
        sections: Object.fromEntries(Object.keys(priorStats.sections || {}).map((section) => [section, 0])),
        brainCharacters: 0,
        measuredCharacters: measureInjectedMemoryBlocks(''),
      };
    }

    if (metadata.memoryBudgetLogTurnMarker !== turnMarker) {
      new MemoryBudgetLog((line) => console.log(line)).write({
        threadId: String(metadata.threadId || 'unknown'),
        brain,
        stats: metadata.brainMemoryStats,
        teamDirectory: String(metadata.teamDirectoryContext || ''),
        installedSkills: String(metadata.skillRecallContext || ''),
        subagentDirectory: String(metadata.subagentDirectoryContext || ''),
        fileMemoryIndex: isWorkflowTurn
          ? undefined
          : (typeof metadata.fileMemoryIndexContext === 'string' ? metadata.fileMemoryIndexContext : undefined),
      });
      metadata.memoryBudgetLogTurnMarker = turnMarker;
    }

    const fields: [string, string][] = [
      ['human_identity_context', 'humanIdentityContext'],
      ['installed_skills', 'skillRecallContext'],
      // Remote support restrictions are control context, not historical recall.
      ['support_context', 'supportContext'],
      ['team_directory', 'teamDirectoryContext'],
      ['subagent_directory', 'subagentDirectoryContext'],
      ['brain_memory', 'brainMemoryContext'],
    ];
    if (!isWorkflowTurn) {
      fields.push(['file_memory_index', 'fileMemoryIndexContext']);
    }
    const blocks = this.agentAwarenessPolicy.filterContextFields(fields, { agent_awareness: metadata.agentAwareness }, metadata.supportSessionId).flatMap(([tag, key]) => {
      const value = metadata[key];
      return typeof value === 'string' && value.trim()
        ? [`<${ tag }>\n${ value.trim() }\n</${ tag }>`]
        : [];
    });
    if (blocks.length === 0) return;

    const firstConversationMessage = state.messages.findIndex(message => message.role !== 'system');
    const insertIdx = latestUserIndex >= 0 ? latestUserIndex
      : firstConversationMessage >= 0 ? firstConversationMessage : state.messages.length;
    state.messages.splice(insertIdx, 0, {
      role:     'assistant',
      content:  blocks.join('\n\n'),
      metadata: { source: 'subconscious_context', _synthetic: true },
    });
  }

  /**
     *
     * @param state
     * @param systemPrompt
     * @param options
     * @returns
     */
  protected async chat(
    state: BaseThreadState,
    systemPrompt: string,
    options: LLMCallOptions = {},
  ): Promise<any | null> {
    const reply = await this.normalizedChat(state, systemPrompt, options);
    if (!reply) return null;

    // Execute pending tool calls (preserves default behavior for callers using chat())
    await this.processPendingToolCalls(state, reply);

    if (options.format === 'json') {
      const parsedReply = this.parseJson(reply.content);
      console.log(`[${ this.name }] Parsed JSON in method:chat:`, parsedReply);
      return parsedReply;
    }
    return reply.content;
  }

  /** Check whether the current agent uses subconscious memory and recall. */
  protected async shouldInjectObservationsForAgent(state: BaseThreadState): Promise<boolean> {
    const started = Date.now();
    const agentId = resolveAgentIdentity(state.metadata);
    if (!agentId) return true;
    if (agentId === DEFAULT_CORE_ROUTINE_AGENT_ID) return true;

    try {
      const runAbort = state.metadata?.options?.abort as any;
      const runSignal = isAbortSignal(runAbort) ? runAbort : runAbort?.signal;
      const definition = await turnAgentDefinitionMemo.getIfPresent(state, agentId, runSignal);
      if (definition?.config?.injectObservations === false) {
        perf.log(`[PreModelSubTiming] threadId=${ String(state.metadata.threadId || 'unknown') } shouldInjectObservationsForAgent=${ Date.now() - started }ms`);
        return false;
      }
    } catch { /* default to injecting */ }
    perf.log(`[PreModelSubTiming] threadId=${ String(state.metadata.threadId || 'unknown') } shouldInjectObservationsForAgent=${ Date.now() - started }ms`);
    return true;
  }

  private staleStallReply(state: BaseThreadState): NormalizedResponse {
    state.metadata.cycleComplete = true;

    return { content: '', metadata: { tokens_used: 0, time_spent: 0, finish_reason: FinishReason.Stop, reusedAssistantMessage: true } };
  }

  /**
     * Unified chat: takes state + new system prompt + user message.
     * - Replaces last system prompt (or appends new one)
     * - Appends user message
     * - Calls primary LLM
     * - On any error/failure → fallback to secondary provider
     * - Appends assistant response to state.messages
     * - Parses JSON if format='json'
     * - No raw response logging
     */
  protected async normalizedChat(
    state: BaseThreadState,
    systemPrompt: string,
    options: LLMCallOptions = {},
  ): Promise<NormalizedResponse | null> {
    TurnHopTiming.mark(state, 'BaseNode.normalizedChat.start');
    if (DeferredStallInput.isStaleOnly(state)
      && !state.messages.some(message => DeferredStallInput.read(message))
      && !DeferredStallInput.actionableMessages(state).length) return this.staleStallReply(state);
    if (agentExecutionReadiness.active) {
      await AgentReadinessStatus.wait(agentExecutionReadiness.wait.bind(agentExecutionReadiness), state.metadata?.options?.abort?.signal,
        (content, status) => this.wsChatMessage(state, content, 'assistant', 'progress', { ...status }));
    }
    // Agent-definition override first: an agent whose config.yaml declares
    // model/provider gets its own service instance regardless of role slot.
    // Otherwise route by graph-stamped model slot: work-executing sub-agents
    // (workflow nodes, spawned workers) stamp
    // modelSlot='primary' so autonomous work runs on the primary chain on
    // every install; only subconscious memory recall and summarization keep
    // the fast subconscious chat peer.
    TurnHopTiming.mark(state, 'resolveLoopProvider.start');
    this.llm = await this.resolveLoopProvider(state);
    TurnHopTiming.mark(state, 'resolveLoopProvider.end');
    this.recordModelStatus(state, this.llm);

    TurnHopTiming.mark(state, 'createNodeRunContext.start');
    const nodeRunContext = this.createNodeRunContext(state, {
      systemPrompt,
      policy: options.nodeRunPolicy,
    });
    TurnHopTiming.mark(state, 'createNodeRunContext.end');

    const callToolAccessPolicy = this.buildToolAccessPolicyForCall(options);
    let messages = [...nodeRunContext.messages];
    const lastUserMessage = [...messages].reverse().find(message => message.role === 'user');
    if (lastUserMessage) { TurnHopTiming.mark(state, 'on_user_message.start'); await extensionHooks.runAction('on_user_message', { message: lastUserMessage, threadId: state.metadata.threadId }); TurnHopTiming.mark(state, 'on_user_message.end'); }
    TurnHopTiming.mark(state, 'before_model_call.start');
    const beforeModel = await extensionHooks.runFilter('before_model_call', { messages, systemPrompt, model: this.llm.getModel() });
    TurnHopTiming.mark(state, 'before_model_call.end');
    if (beforeModel.denied) {
      const content = `I couldn't send this request to the model because an installed extension blocked it: ${ beforeModel.reason || 'no reason was provided' }`;
      return { content, metadata: { tokens_used: 0, time_spent: 0, finish_reason: FinishReason.Stop, rawProviderContent: content } };
    }
    messages = Array.isArray((beforeModel.value as any).messages) ? (beforeModel.value as any).messages : messages;

    // Guard: if there are no non-system messages at all the LLM provider will
    // throw "no extractable prompt". Inject a minimal context message so the
    // agent can at least respond rather than crashing.
    const hasUserContent = messages.some(m => m.role !== 'system');
    if (!hasUserContent) {
      console.warn(`[${ this.name }] normalizedChat: no non-system messages — injecting context placeholder to prevent empty-prompt error`);
      messages.unshift({ role: 'user', content: '[Context] Continue executing your current task based on the system instructions above.' });
    }

    // Check if the last non-system message is from the assistant.
    // This indicates the agent has already responded and the graph should be done.
    const lastNonSystemMessage = messages.filter(m => m.role !== 'system').pop();
    if (lastNonSystemMessage?.role === 'assistant') {
      console.log(`[${ this.name }] Last message is from assistant — skipping LLM call and marking as done`);
      // Explicit CONTINUE responses re-enter the same graph node. If the
      // previous response was already persisted, there is nothing left for
      // the provider to do. Mark the cycle complete and identify this as a
      // reused response so AgentNode cannot dispatch the same text again.
      state.metadata.cycleComplete = true;
      return {
        content:  lastNonSystemMessage.content as string || '',
        metadata: {
          tokens_used:            0,
          time_spent:             0,
          finish_reason:          FinishReason.Stop,
          rawProviderContent:     lastNonSystemMessage.content,
          reusedAssistantMessage: true,
        },
      };
    }

    // Curate the exact provider input after the system prompt/context is in
    // place. This compacts stale tool payloads before pair-safe eviction.
    if (isCliManagedLoop(this.llm)) {
      (state.metadata as any).contextBudget = { skipped: true, reason: 'cli-managed-loop' };
    } else {
      const hasDeferredStall = messages.some(message => DeferredStallInput.read(message));
      const current = new Set(DeferredStallInput.actionableMessages(state, messages).map(message => message.metadata));
      const budget = prepareProviderMessages(messages, this.llm.getContextWindow(), hasDeferredStall
        ? message => !!DeferredStallInput.read(message) || current.has(message.metadata)
        : undefined);
      messages.splice(0, messages.length, ...budget.messages);
      (state.metadata as any).contextBudget = {
        inputBudgetTokens: budget.inputBudgetTokens,
        beforeTokens:      budget.beforeTokens,
        afterTokens:       budget.afterTokens,
        beforeChars:       budget.beforeChars,
        afterChars:        budget.afterChars,
        toolResultChars:   budget.toolResultChars,
      };
      if (budget.beforeTokens !== budget.afterTokens || budget.beforeChars !== budget.afterChars) {
        console.log(`[${ this.name }] Provider context curated: ~${ budget.beforeTokens } → ~${ budget.afterTokens } tokens, ${ budget.beforeChars } → ${ budget.afterChars } chars`);
      }
    }

    // Check for abort before making LLM calls
    throwIfAborted(state, 'Chat operation aborted');

    // Build LLM tools
    // When allowedToolNames is set, use ONLY the pre-resolved tools — no
    // discovery, no fallbacks, no extra injection. The agent gets exactly
    // the tools it was given and nothing else.
    let llmTools: any[] = [];
    if (!options.disableTools) {
      if (options.allowedToolNames?.length && (state as any).llmTools) {
        // Strict mode: use only pre-resolved tools, already filtered by name
        llmTools = (state as any).llmTools;
      } else {
        // Dynamic discovery mode (primary agent)
        // Slim tool mode (default): push only the minimal native set — every
        // other tool is discovered via browse_tools and invoked through exec
        // (`sulla <category>/<tool> '...'`). An explicit agent tool allowlist
        // opts back into full schema resolution (explicit config > default).
        const agentToolAllowlist = (state.metadata as any).agent?.tools;
        const hasAgentToolAllowlist = Array.isArray(agentToolAllowlist) && agentToolAllowlist.length > 0;
        TurnHopTiming.mark(state, 'SullaSettingsModel.toolMode.start');
        const toolMode = await SullaSettingsModel.get('toolMode', 'slim');
        TurnHopTiming.mark(state, 'SullaSettingsModel.toolMode.end');

        llmTools = (state as any).llmTools;
        if (!llmTools && hasAgentToolAllowlist) {
          const allowSet = new Set<string>(agentToolAllowlist);
          const metaNames = toolRegistry.getToolNamesForCategory('meta');
          metaNames.forEach(n => allowSet.add(n));

          const registered = new Set(toolRegistry.getToolNames());
          const names = [...allowSet].filter(name => registered.has(name));
          const missing = [...allowSet].filter(name => !registered.has(name));
          if (missing.length) {
            console.warn(`[BaseNode] Agent tool allowlist includes unregistered tools: ${ missing.join(', ') }`);
          }

          llmTools = await Promise.all(names.map(name => toolRegistry.convertToolToLLM(name)));
        }
        if (!llmTools && toolMode === 'slim' && !hasAgentToolAllowlist) {
          llmTools = await toolRegistry.getSlimPrimaryLLMTools();
        }
        if (!llmTools && state.foundTools?.length) {
          const metaLLMTools = await toolRegistry.getLLMToolsFor(await toolRegistry.getToolsByCategory('meta'));
          const foundLLMTools = await Promise.all(state.foundTools.map((tool: any) => toolRegistry.convertToolToLLM(tool.name)));
          llmTools = [...metaLLMTools, ...foundLLMTools];
        }
        if (!llmTools) {
          llmTools = await toolRegistry.getLLMToolsFor(await toolRegistry.getToolsByCategory('meta'));
        }

        TurnHopTiming.mark(state, 'filterLLMToolsByAccessPolicy.start');
        const filtered = await this.filterLLMToolsByAccessPolicy(llmTools, options);
        TurnHopTiming.mark(state, 'filterLLMToolsByAccessPolicy.end');
        llmTools = filtered.tools;

        // Apply agent tool allowlist from agent config
        if (hasAgentToolAllowlist) {
          const allowSet = new Set(agentToolAllowlist);
          const metaNames = toolRegistry.getToolNamesForCategory('meta');
          metaNames.forEach(n => allowSet.add(n));
          llmTools = llmTools.filter((t: any) => {
            const name = t?.function?.name;
            return name && allowSet.has(name);
          });
        }

        // Block browser/playwright tools when caller has no visible browser
        if ((state.metadata as any).userVisibleBrowser === false) {
          const browserTools = new Set([
            'browser_tab', 'click_element', 'get_form_values',
            'get_page_snapshot', 'get_page_text', 'scroll_to_element',
            'set_field', 'wait_for_element', 'browse_page', 'synthesize_tabs',
          ]);
          llmTools = llmTools.filter((t: any) => !browserTools.has(t?.function?.name));
        }

        // Inject Anthropic-native computer use tools (only in dynamic mode)
        if ((state.metadata as any).userVisibleBrowser !== false) {
          const providerName = (state.metadata as any).providerName ||
          (state.metadata as any).provider ||
          '';
          const isAnthropic = typeof providerName === 'string' &&
          providerName.toLowerCase().includes('anthropic');

          if (isAnthropic) {
            const nativeDefs = toolRegistry.getNativeToolDefinitions();
            for (const [, def] of nativeDefs) {
            // Avoid duplicates — native tools use raw definitions, not function format
              llmTools.push(def);
            }
          }
        }

        // Always advertise ask_user_question to the primary agent regardless
        // of tool mode or agent allowlist. It renders an interactive card and
        // pauses the loop until the user answers — every model should be able
        // to ask the user a structured question. Deduped against whatever's
        // already present (e.g. when an allowlist already includes it).
        if (!llmTools.some((t: any) => t?.function?.name === 'ask_user_question')) {
          TurnHopTiming.mark(state, 'toolRegistry.ask_user_question.start');
          const askDef = await toolRegistry.convertToolToLLM('ask_user_question');
          TurnHopTiming.mark(state, 'toolRegistry.ask_user_question.end');
          if (askDef) llmTools.push(askDef);
        }
      }
    }

    llmTools = this.agentAwarenessPolicy.filterTools(llmTools, { agent_awareness: (state.metadata as any).agentAwareness }); const previousToolAccessPolicy = (state.metadata as any).__toolAccessPolicy;
    (state.metadata as any).__toolAccessPolicy = callToolAccessPolicy;

    const conversationId = typeof state.metadata.threadId === 'string' ? state.metadata.threadId : undefined;
    const nodeName = this.name;
    const previousRunContext = this.currentNodeRunContext;
    this.currentNodeRunContext = nodeRunContext;
    const logicalRunId = typeof (state.metadata as any).runId === 'string' && (state.metadata as any).runId
      ? (state.metadata as any).runId as string
      : nodeRunContext.runId;
    const replyIdentitySequence = new ReplyIdentitySequence(
      logicalRunId,
      this.replyTurnKey(state, logicalRunId),
      state.metadata as any,
    );
    let replyAttemptIdentity: ReplyAttemptIdentity | undefined;
    const primaryAttemptEpoch = modelRouter.attemptToken?.(this.routingCandidates[0]?.provider || this.llm.getProviderName());
    // Hoisted so the VaultUnreachable replay in the catch can use the same controller and mode.
    const controller = this.getChatController();
    let chatMode: ChatMode = 'text';
    try {
      // Primary attempt
      state.metadata.hadToolCalls = false;
      // Per-turn: provider-managed (Claude Code / Codex CLI) tool starts, read by NoToolTurnGuard.
      (state.metadata as any).providerToolCallsThisTurn = false;
      state.metadata.hadUserMessages = false;

      // Configure the ChatController mode based on request metadata.
      // The controller's extractors will handle prompt enrichment and response parsing.
      chatMode = this.overheardPolicy.resolveChatMode(state);
      controller.setMode(chatMode);

      // Always use streaming when available — voice mode adds progressive TTS dispatch
      TurnHopTiming.mark(state, 'callLLMStreaming.start', messages.length);
      replyAttemptIdentity = await this.beginReplyAttempt(state, replyIdentitySequence);
      let reply: NormalizedResponse | null = await this.callLLMStreaming(state, messages, {
        maxTokens:   options.maxTokens,
        format:      options.format,
        temperature: options.temperature,
        signal:      state.metadata?.options?.abort?.signal,
        tools:       llmTools,
        conversationId,
        nodeName,
        profileId:   (state.metadata as any).profileId,
        routingOwnedRetry: true,
      }, nodeRunContext, undefined, undefined, replyAttemptIdentity);
      TurnHopTiming.mark(state, 'callLLMStreaming.end');


      if (reply?.metadata.reusedAssistantMessage) {
        replyIdentitySequence.markSucceeded();
        replyAttemptIdentity = undefined;
        return reply;
      }
      if (!reply || (!reply.content?.trim() && !reply.metadata.tool_calls?.length)) {
        throw new Error(`LLM returned empty response (model=${ this.llm.getModel() }, provider=${ this.llm.getProviderName() })`);
      }

      // In text mode, the LLM may spontaneously include <speak> tags — extract and dispatch them.
      // All other processing (thinking, speak during streaming, secretary) is handled by
      // the ChatController's extractors in callLLMStreaming → processComplete().
      if (chatMode === 'text') {
        controller.processNonVoiceSpeak(reply, controller.buildContext(state));
      }

      // Append to state — stores native tool_use content arrays when present
      this.appendResponse(state, reply.content, reply.metadata.rawProviderContent, (reply.metadata as any).producer);

      // Send token information to AgentPersona
      this.dispatchTokenInfoToAgentPersona(state, reply);
      await extensionHooks.runAction('after_model_response', { response: reply, model: this.llm.getModel(), threadId: state.metadata.threadId });
      await modelRouter.markSuccess(this.routingCandidates[0]?.provider || this.llm.getProviderName());
      replyIdentitySequence.markSucceeded();
      replyAttemptIdentity = undefined;

      return reply;
    } catch (err) {
      const abortSignal = state.metadata?.options?.abort?.signal;
      throwIfAborted(abortSignal);
      if (isContainerLifecycleLost(err)) throw err;
      // A provider-owned tool already ran in the failed call: replaying it anywhere could repeat a side effect.
      if ((err as any)?.unsafeToFallback) throw err;
      if (replyAttemptIdentity) {
        replyIdentitySequence.markFailed(replyAttemptIdentity);
        replyAttemptIdentity = undefined;
      }
      const vaultFailure = findVaultFailure(err);
      if (vaultFailure instanceof VaultUnreachable) {
        // A vault outage is not a provider failure: replay this same primary exactly once,
        // and never route the request to another provider if the replay fails.
        let replay: NormalizedResponse | null;
        let replayAttemptIdentity: ReplyAttemptIdentity | undefined;
        try {
          replay = await new VaultUnreachableRecovery().replayPrimary(vaultFailure, async() => {
            replayAttemptIdentity = await this.beginReplyAttempt(state, replyIdentitySequence);
            return this.callLLMStreaming(state, messages, {
              maxTokens: options.maxTokens, format: options.format, temperature: options.temperature,
              signal: abortSignal, tools: llmTools, conversationId, nodeName, routingOwnedRetry: true,
              profileId: (state.metadata as any).profileId,
            }, nodeRunContext, this.llm ?? undefined, undefined, replayAttemptIdentity);
          }, abortSignal);
        } catch (replayError) {
          if (replayAttemptIdentity) replyIdentitySequence.markFailed(replayAttemptIdentity);
          throwIfAborted(abortSignal);
          throw replayError;
        }
        if (replay?.metadata.reusedAssistantMessage) {
          replyIdentitySequence.markSucceeded();
          return replay;
        }
        if (!replay || (!replay.content?.trim() && !replay.metadata.tool_calls?.length)) {
          throw new Error(`LLM returned empty response (provider=${ this.llm.getProviderName() }, model=${ this.llm.getModel() })`);
        }
        if (chatMode === 'text') controller.processNonVoiceSpeak(replay, controller.buildContext(state));
        this.appendResponse(state, replay.content, replay.metadata.rawProviderContent, (replay.metadata as any).producer);
        this.dispatchTokenInfoToAgentPersona(state, replay);
        await extensionHooks.runAction('after_model_response', { response: replay, model: this.llm.getModel(), threadId: state.metadata.threadId });
        await modelRouter.markSuccess(this.routingCandidates[0]?.provider || this.llm.getProviderName());
        replyIdentitySequence.markSucceeded();

        return replay;
      }
      // The failed provider must not stay first for later tool-loop iterations in this turn; re-resolve with health ordering.
      turnProviderMemo.clear(state);

      const candidates = new ModelRecoveryPolicy().candidates(this.routingCandidates, {
        provider: this.llm.getProviderName?.() || 'primary', model: this.llm.getModel?.() || '',
      });
      const quota = await this.quotaGateRouting.filterCandidates(candidates, state);
      if (!quota.candidates.length && quota.blocked.length) this.throwQuotaWait(quota.blocked[0], state);
      const blockedProviders = new Set(quota.blocked.map(decision => decision.providerId.toLowerCase()));
      let lastErr: unknown = err;
      let lastRecovery = classifyLLMFailure(err);
      const recoveryPolicy = new ModelRecoveryPolicy();
      const failedFirst = candidates[0];
      const firstFailureKind = lastRecovery.kind;
      firstRunTrace('chat', 'provider call failed', { provider: failedFirst.provider, model: failedFirst.model, recoveryKind: lastRecovery.kind, error: redactLLMFailureMessage(err) });
      if (!recoveryPolicy.canAdvance(lastRecovery) && !lastRecovery.retryPrimary) throw err;

      const turnMeta = state.metadata as Record<string, unknown> | undefined;
      const isBackgroundTurn = turnMeta?.modelSlot === 'subconscious';
      for (let index = 0; index < candidates.length; index++) {
        const candidate = candidates[index];
        const gateBlocked = blockedProviders.has(candidate.provider.toLowerCase());
        if (gateBlocked && index > 0) continue;
        const attemptEpoch = index === 0 ? primaryAttemptEpoch : modelRouter.attemptToken?.(candidate.provider);
        let service: BaseLanguageModel;
        try {
          service = index === 0 ? this.llm : await getServiceByProvider(candidate.provider, candidate.model, candidate.effort);
        } catch (serviceError) {
          lastErr = serviceError;
          lastRecovery = classifyLLMFailure(serviceError);
          if (lastRecovery.kind === 'interrupted' || lastRecovery.kind === 'infrastructure') throw serviceError;
          // Service construction is local routing/runtime work, not evidence that the provider failed.
          continue;
        }
        // The primary's initial call happened above. Every fallback candidate starts fresh;
        // its own error (never the preceding provider's) decides whether it gets two retries.
        // Background subconscious turns skip same-provider retries on rate_limit
        // so they advance straight to fallback instead of amplifying an RPM storm.
        let recovery = index === 0 ? lastRecovery : undefined;
        const skipBackgroundRateRetry = isBackgroundTurn && recovery?.kind === 'rate_limit';
        const attempts = gateBlocked
          ? 0
          : index === 0
            ? (skipBackgroundRateRetry ? 0 : recoveryPolicy.additionalAttempts(recovery!))
            : 3;

        for (let attempt = 0; attempt < attempts; attempt++) {
          try {
            throwIfAborted(abortSignal);
            if (index === 0 || attempt > 0) {
              const retryNumber = index === 0 ? attempt : attempt - 1;
              const delayMs = retryNumber === 0 ? routingRetryDelays.firstMs : routingRetryDelays.laterMs;
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, delayMs);
                abortSignal?.addEventListener('abort', () => { clearTimeout(timer); reject(abortSignal.reason) }, { once: true });
              });
            }
            firstRunTrace('chat', attempt === 0 && index > 0 ? 'fallback route started' : 'provider retry started', { provider: candidate.provider, model: candidate.model, attempt: attempt + 1 });
            // Keep the mixed wake intact until its advisories are revalidated
            // at the provider boundary on every attempt.
            const retryMessages = messages.some(message => DeferredStallInput.read(message))
              ? messages
              : attempt > 0 || index === 0
                ? this.buildReducedRetryMessages(messages)
                : messages.filter(message => ['system', 'user', 'assistant'].includes(message.role));
            await workerModelRouting.persistSelection(state, candidate);
            if (index > 0) await this.persistModelDecision(
              state,
              service,
              `Fallback after ${ failedFirst.provider }/${ failedFirst.model } failed: ${ redactLLMFailureMessage(lastErr) }`,
            );
            if ((state.metadata as any).delegatedJobId && !(state.metadata as any).workerModelRoute) await workerModelRouting.recordInheritedSelection(state, candidate);
            this.recordModelStatus(state, service);
            replyAttemptIdentity = await this.beginReplyAttempt(state, replyIdentitySequence);
            const reply = await this.callLLMStreaming(state, retryMessages, {
              maxTokens: options.maxTokens, format: options.format, temperature: options.temperature,
              signal: abortSignal, tools: llmTools, conversationId, nodeName, routingOwnedRetry: true,
              profileId: (state.metadata as any).profileId,
            }, nodeRunContext, service, index > 0 ? { provider: failedFirst.provider, model: failedFirst.model, reason: firstFailureKind } : undefined, replyAttemptIdentity);
            if (reply?.metadata.reusedAssistantMessage) {
              replyIdentitySequence.markSucceeded();
              replyAttemptIdentity = undefined;
              return reply;
            }
            if (!reply || (!reply.content?.trim() && !reply.metadata.tool_calls?.length)) throw new Error(`LLM returned empty response (provider=${ candidate.provider }, model=${ candidate.model })`);
            if (index > 0) {
              (reply.metadata as any).fallback_used = true;
              (reply.metadata as any).fallback_from = failedFirst.provider;
              (reply.metadata as any).fallback_to = candidate.provider;
              (reply.metadata as any).fallback_reason = lastRecovery.kind;
              (reply.metadata as any).failed_model = failedFirst.model;
              (reply.metadata as any).fallback_model = candidate.model;
            } else {
              (reply.metadata as any).retry_used = true;
              (reply.metadata as any).retry_provider = candidate.provider;
              (reply.metadata as any).retry_model = candidate.model;
            }
            this.appendResponse(state, reply.content, reply.metadata.rawProviderContent, (reply.metadata as any).producer);
            await modelRouter.markSuccess(candidate.provider);
            replyIdentitySequence.markSucceeded();
            replyAttemptIdentity = undefined;
            return reply;
          } catch (candidateError) {
            if (replyAttemptIdentity) {
              replyIdentitySequence.markFailed(replyAttemptIdentity);
              replyAttemptIdentity = undefined;
            }
            throwIfAborted(abortSignal);
            if (isContainerLifecycleLost(candidateError)) throw candidateError;
            recovery = classifyLLMFailure(candidateError);
            if (recovery.kind === 'interrupted' || recovery.kind === 'infrastructure' || (candidateError as any)?.unsafeToFallback) throw candidateError;
            lastErr = candidateError;
            lastRecovery = recovery;
            firstRunTrace('chat', 'provider candidate failed', { provider: candidate.provider, model: candidate.model, attempt: attempt + 1, recoveryKind: recovery.kind, error: redactLLMFailureMessage(candidateError) });
            if (!recovery.retryPrimary || (isBackgroundTurn && recovery.kind === 'rate_limit')) break;
          }
        }

        // Count at most once per turn/provider, after that provider's bounded attempts are exhausted.
        if (attemptEpoch === undefined) await modelRouter.markFailure(candidate.provider, lastErr);
        else await modelRouter.markFailure(candidate.provider, lastErr, undefined, attemptEpoch);
        if (recovery && !recoveryPolicy.canAdvance(recovery)) throw lastErr;
      }

      const message = redactLLMFailureMessage(lastErr);
      firstRunTrace('chat', 'provider call ended', { success: false, provider: failedFirst.provider, model: failedFirst.model, error: message });
      console.error(`[${ this.name }:BaseNode] Model routing exhausted ${ candidates.length } candidate(s): ${ message }`);
      if (lastErr instanceof ProviderFailure) throw lastErr;
      throw new Error(lastRecovery.userMessage, { cause: lastErr });
    } finally {
      this.currentNodeRunContext = previousRunContext;
      (state.metadata as any).__toolAccessPolicy = previousToolAccessPolicy;
    }
  }

  private async beginReplyAttempt(state: BaseThreadState, sequence: ReplyIdentitySequence): Promise<ReplyAttemptIdentity> {
    const { attempt, superseded } = sequence.beginAttempt();
    if (superseded) {
      const { type, ...payload } = superseded;
      await this.wsChatMessage(state, '', 'assistant', type, payload, type);
    }

    return attempt;
  }

  /** Uses the latest input identity for this turn, falling back to the run's deterministic key. */
  private replyTurnKey(state: BaseThreadState, runId: string): string {
    for (let index = state.messages.length - 1; index >= 0; index--) {
      const message = state.messages[index];
      if (message?.role !== 'user') continue;
      const inputProducerId = message.metadata?.inputProducerId;
      if (typeof inputProducerId === 'string' && inputProducerId.length > 0) return inputProducerId;
      return `run:${ runId }`;
    }

    return `run:${ runId }`;
  }

  private buildReducedRetryMessages(messages: ChatMessage[]): ChatMessage[] {
    const systemMsgs = messages.filter(m => m.role === 'system');
    const recentMsgs = messages.filter(m => m.role !== 'system').slice(-3);
    return [...systemMsgs, ...recentMsgs];
  }

  private buildToolAccessPolicyForCall(options: LLMCallOptions) {
    return this.toolExecutor.buildToolAccessPolicyForCall(options);
  }

  private async filterLLMToolsByAccessPolicy(
    llmTools: any[],
    options: LLMCallOptions,
  ): Promise<{ tools: any[] }> {
    if (!Array.isArray(llmTools) || llmTools.length === 0) {
      return { tools: llmTools || [] };
    }
    return this.toolExecutor.filterLLMToolsByAccessPolicy(llmTools, options);
  }

  protected getDefaultNodeRunPolicy(): Required<NodeRunPolicy> {
    return {
      messageSource:           'graph',
      persistAssistantToGraph: true,
    };
  }

  protected createNodeRunContext(
    state: BaseThreadState,
    input: {
      systemPrompt: string;
      policy?:      NodeRunPolicy;
    },
  ): NodeRunContext {
    const defaults = this.getDefaultNodeRunPolicy();
    const policy: Required<NodeRunPolicy> = {
      ...defaults,
      ...(input.policy || {}),
    };

    const systemMessage: ChatMessage = {
      role:     'system',
      content:  (input.systemPrompt ?? '').trim(),
      metadata: (state.metadata as any).__anthropicSystemBlocks
        ? { __anthropicSystemBlocks: (state.metadata as any).__anthropicSystemBlocks }
        : undefined,
    };

    const mergedMessages: ChatMessage[] = [
      ...(state.messages || []).filter(msg =>
        msg.role !== 'system' && msg.metadata?.source !== ChatRunLoopGuard.NOTICE_SOURCE).map(msg => ({
        ...msg,
        content: typeof msg.content === 'string'
          ? a2aMarkersToText(msg.content)
          : Array.isArray(msg.content)
            ? msg.content.map((block: any) => block?.type === 'text' && typeof block.text === 'string' ? { ...block, text: a2aMarkersToText(block.text) } : block)
            : msg.content,
      })),
      systemMessage,
    ];

    return {
      runId:           `${ this.id }_${ Date.now() }_${ Math.random().toString(36).slice(2, 8) }`,
      nodeId:          this.id,
      nodeName:        this.name,
      messages:        mergedMessages,
      toolTranscript:  [],
      hadToolCalls:    false,
      hadUserMessages: false,
      policy,
      turnTiming:      (state as any).__turnTiming,
    };
  }

  /**
     * Clears out any thinking context
     * Parses JSON with our best attempt parser
     *
     * @param raw
     * @returns
     */
  protected parseJson<T = unknown>(raw: string | null | undefined): T | null {
    // If it's already an object, return it as-is
    if (typeof raw === 'object') {
      return raw as T;
    }
    if (!raw || typeof raw !== 'string') return null;

    return parseJson(raw);
  }

  /**
     * Helper method to respond gracefully when abort is detected
     */
  protected handleAbort(state: BaseThreadState, message?: string): void {
    const abortMessage = message || "OK, I'm stopping everything. What do you need me to do?";
    this.wsChatMessage(state, abortMessage, 'assistant', 'progress');
  }

  /**
     * Optional: append assistant response to state.messages
     * rawProviderContent: raw content array from provider (e.g. Anthropic tool_use blocks).
     * When present and containing tool_use blocks, the native content array is stored directly
     * so buildRequestBody can pass it through as-is on subsequent turns.
     */
  protected appendResponse(state: BaseThreadState, content: string, rawProviderContent?: any, producer?: ProducerIdentity): void {
    const contentStr = typeof content === 'string' ? content : JSON.stringify(content);
    const allowSilent = this.overheardPolicy.allowsSilentOverheard(state);
    const keepPrivateOverheardContext = allowSilent && isOverheardProtocolTurn(contentStr);
    const visibleContent = allowSilent
      ? stripProtocolTagsForUi(contentStr)
      : this.overheardPolicy.normalizeNonVoiceOverheard(contentStr);

    // Determine if the raw provider content has tool_use blocks
    const hasToolUseBlocks = Array.isArray(rawProviderContent) &&
            rawProviderContent.some((b: any) => b?.type === 'tool_use');

    // Count user-visible output only after protocol wrappers have been stripped;
    // tool-use blocks remain meaningful progress even when they carry no text.
    if (visibleContent.trim() || hasToolUseBlocks) new TurnOutputCounter(state.metadata as any).record();

    // If pure tool_use response with no text, still store the native content
    if (!visibleContent && !hasToolUseBlocks && !keepPrivateOverheardContext) {
      return;
    }

    // Use native content array when tool_use blocks are present.
    // Strip protocol tags from text blocks inside native content arrays too.
    let messageContent: any;
    if (hasToolUseBlocks) {
      messageContent = rawProviderContent.map((block: any) => {
        if (block?.type === 'text' && typeof block.text === 'string') {
          const blockText = allowSilent && isOverheardProtocolTurn(block.text)
            ? block.text.trim()
            : (allowSilent ? stripProtocolTagsForUi(block.text) : this.overheardPolicy.normalizeNonVoiceOverheard(block.text));
          return { ...block, text: blockText };
        }
        return block;
      });
    } else {
      messageContent = keepPrivateOverheardContext ? contentStr.trim() : visibleContent;
    }

    const messageMeta: Record<string, any> = {
      nodeId:    this.id,
      timestamp: Date.now(),
      ...(producer ? { producer } : {}),
    };

    if (this.currentNodeRunContext) {
      this.currentNodeRunContext.messages.push({
        role:     'assistant',
        content:  visibleContent || '',
        metadata: messageMeta,
      });
    }

    // Deduplicate — skip if a recent assistant message in the same turn is identical or near-identical.
    // Stop at any non-tool user message so consecutive identical replies across separate turns
    // (such as repeated heartbeat check-ins) are still persisted.
    if (typeof messageContent === 'string' && messageContent.trim().length > 0) {
      const DEDUP_WINDOW = 3;
      const SIMILARITY_THRESHOLD = 0.85;
      for (let i = state.messages.length - 1; i >= 0 && i >= state.messages.length - DEDUP_WINDOW; i--) {
        const prev = state.messages[i] as any;
        if (prev.role === 'user') {
          const isToolResult = prev.metadata?.kind === 'tool_result'
            || (Array.isArray(prev.content) && prev.content.some((block: any) => block?.type === 'tool_result'));
          if (!isToolResult) break;
          continue;
        }
        if (prev.role === 'assistant' && typeof prev.content === 'string') {
          if (prev.content.trim() === messageContent.trim() ||
              BaseNode.jaccardSimilarity(prev.content, messageContent) > SIMILARITY_THRESHOLD) {
            return;
          }
        }
      }
    }

    state.messages.push({
      role:     'assistant',
      content:  messageContent,
      metadata: messageMeta,
    });
    this.bumpStateVersion(state);
  }

  // ─────────────────────────────────────────────────────────────
  // Streaming LLM call with progressive <speak> dispatch (voice mode)
  // ─────────────────────────────────────────────────────────────

  /**
   * Stream LLM tokens through the ChatController's extractor pipeline.
   * Extractors handle speak extraction (voice mode), thinking extraction,
   * and streaming dispatch (text mode). See ChatController + Extractors.
   */
  private throwQuotaWait(decision: Extract<QuotaGateDecision, { blocked: true }>, state: BaseThreadState): never {
    const metadata = state.metadata as any;
    const source = typeof metadata?.source === 'string' ? metadata.source
      : typeof metadata?.wakeSource === 'string' ? metadata.wakeSource
        : typeof metadata?.inputSource === 'string' ? metadata.inputSource : undefined;
    this.quotaGateRouting.logRefusal(decision, source, line => Logging.background.warn(line));
    throw this.quotaGateRouting.refusal(decision);
  }

  private async callLLMStreaming(
    state: BaseThreadState,
    messages: ChatMessage[],
    options: any,
    nodeRunContext: any,
    provider: BaseLanguageModel = this.llm!,
    fallbackFrom?: NonNullable<import('../../shared/agentState/AgentModelStatus').AgentModelStatusValue['fallbackFrom']>,
    replyAttempt?: ReplyAttemptIdentity,
  ): Promise<NormalizedResponse | null> {
    const actionable = DeferredStallInput.actionableMessages(state, messages);
    const controller = this.getChatController();
    const ctx = controller.buildContext(state);
    const voiceTurnId = String((state.metadata as any).voiceTurnId || '');
    const voiceStartedAt = Date.now();

    if (voiceTurnId) console.log(`[VoiceTrace] ${ JSON.stringify({ turnId: voiceTurnId, stage: 'agent_start', ts: new Date().toISOString() }) }`);

    this.voiceLog(state, 'LLM', 'STREAM_START', { mode: controller.getMode(), model: provider.getModel() });

    // Reset extractor state for this new LLM call
    controller.reset();

    // Text streaming state — throttle at ~50ms to avoid flooding the WebSocket
    let contentBuffer = '';
    let displayBuffer = '';
    let streamingWsSent = false;
    let streamingOpen = false;
    let thinkingOpen = false;
    const STREAM_THROTTLE_MS = 50;
    const isVoiceMode = controller.getMode() === 'voice';
    let firstTokenSeen = false;
    let firstTextSeen = false;
    let firstActivitySeen = false;
    let providerToolStarted = false;
    const streamStartedAt = Date.now();
    let firstDeltaAt = 0;
    let lastDeltaAt = 0;
    let providerDeltaCount = 0;
    let suppressedDeltaCount = 0;
    let wsStreamingSendCount = 0;
    let lastWsStreamingSendAt = 0;
    // Provider boundaries preserve one continuous reply; tool work advances its visible segment.
    const identityRunId = typeof (state.metadata as any).runId === 'string' && (state.metadata as any).runId
      ? (state.metadata as any).runId as string
      : typeof nodeRunContext?.runId === 'string' && nodeRunContext.runId
        ? nodeRunContext.runId as string
        : randomUUID();
    const attemptIdentity = replyAttempt ?? new ReplyIdentitySequence(
      identityRunId,
      this.replyTurnKey(state, identityRunId),
      state.metadata as any,
    ).beginAttempt().attempt;
    const replyStreamId = attemptIdentity.streamId;
    const segments = new StreamSegmentPolicy(() => randomUUID());
    const replyAttribution = this.recordedReplyAttribution(state, provider.getModel());
    // Keep main's stable per-provider-call id plus numbered bubble guard, while
    // the policy determines exactly when the number advances.
    const currentReplySegment = (): number => segments.currentSegmentIndex;
    // A provider-boundary paragraph break waits here until the extractors
    // release visible text (they may hold back a leading '<'), so it is never lost.
    let pendingDisplayBreak = '';
    const sendStreamingUpdate = (content: string): void => {
      nodeRunContext?.turnTiming?.markFirstVisibleText();
      wsStreamingSendCount++;
      lastWsStreamingSendAt = Date.now();
      const segment = currentReplySegment();
      const producer = attemptIdentity.producer(segment);
      if (!(state.metadata as any).subconsciousSilent && !(state.metadata as any)._muteWsChat) attemptIdentity.markVisible(segment);
      this.wsChatMessage(state, content, 'assistant', 'streaming', { replyStreamId, replySegment: segment, replyAttribution, producer })
        .catch(error => console.warn(`[${ this.name }] live reply send failed:`, error));
      segments.markVisible();
      streamingOpen = true;
    };
    // Leading update at once, then at most one per window. The held tail of a
    // burst is published when the window ends instead of waiting for the next
    // token, which during a long tool run could be minutes away.
    // Runs from a timer for the held tail, outside the provider's onToken
    // try/catch, so it must not throw.
    const streamThrottle = new ReplyStreamThrottle(() => {
      try {
        const stripped = stripProtocolTagsStreaming(displayBuffer);
        if (!stripped.trim()) return false;
        sendStreamingUpdate(stripped);
        streamingWsSent = true;

        return true;
      } catch (error) {
        console.warn(`[${ this.name }] live reply update failed:`, error);

        return false;
      }
    }, STREAM_THROTTLE_MS);
    const unwrappedOverheardSegments = new Map<string, string>();
    let requestCheckpoint = {
      contentBuffer,
      displayBuffer,
      pendingDisplayBreak,
      streamingWsSent,
      streamingOpen,
      segments: segments.checkpoint(),
      extractorStream: controller.checkpointStream?.() ?? [],
      unwrappedOverheardSegments: [...unwrappedOverheardSegments.entries()],
    };
    const flushOpenSegmentText = (): boolean => {
      streamThrottle.reset();
      if (isVoiceMode) return false;
      const hadText = contentBuffer.trim().length > 0;
      if (hadText) {
        const resolved = this.overheardPolicy.resolveSegmentFlushText(state, displayBuffer);
        if (resolved.text.trim()) {
          sendStreamingUpdate(resolved.text);
          streamingWsSent = true;
          if (resolved.fromOverheard) {
            unwrappedOverheardSegments.set(segments.currentSegmentId, displayBuffer);
          } else {
            unwrappedOverheardSegments.delete(segments.currentSegmentId);
          }
        }
      }
      return hadText;
    };
    // Visible tool work (tool call/result, file patch) closes the open text
    // segment; the next text starts a new bubble with an incremented segment index.
    const closeSegmentForToolWork = (): boolean => {
      if (isVoiceMode || !segments.toolWork()) return false;
      flushOpenSegmentText();
      if (streamingOpen) {
        const segment = currentReplySegment();
        this.wsChatMessage(state, '', 'assistant', 'streaming_complete', {
          replyStreamId, replySegment: segment, replyDisposition: 'interim', producer: attemptIdentity.producer(segment),
        });
      }
      streamingOpen = false;
      contentBuffer = '';
      displayBuffer = '';
      pendingDisplayBreak = '';
      segments.rotate();

      return true;
    };

    const onToken = (token: string): void => {
      if (token && !firstActivitySeen) { firstActivitySeen = true; TurnHopTiming.firstEvent(state, 'first.stream'); }
      if (token && !firstTextSeen) { firstTextSeen = true; TurnHopTiming.firstEvent(state, 'first.text'); }
      if (voiceTurnId && !firstTokenSeen) {
        firstTokenSeen = true;
        console.log(`[VoiceTrace] ${ JSON.stringify({ turnId: voiceTurnId, stage: 'first_token', ts: new Date().toISOString(), durationMs: Date.now() - voiceStartedAt, size: token.length }) }`);
      }
      const tokenAt = Date.now();
      if (!firstDeltaAt) firstDeltaAt = tokenAt;
      lastDeltaAt = tokenAt;
      providerDeltaCount++;
      const paragraphBreak = segments.prefixFor(token, displayBuffer);
      contentBuffer += paragraphBreak + token;
      new TurnOutputCounter(state.metadata as any).recordToken(token);

      // Sub-agent inactivity watchdog in PlaybookController reads this —
      // every token proves the LLM is generating, not hung.
      state.metadata.lastActivityMs = Date.now();
      RunActivity.touch(state.metadata);

      // Run token through all active extractors (speak extraction, etc.)
      const cleaned = controller.processChunk(token, ctx);
      if (paragraphBreak) pendingDisplayBreak = paragraphBreak;
      if (cleaned.trim()) {
        displayBuffer += (displayBuffer.trim() ? pendingDisplayBreak : '') + cleaned;
        pendingDisplayBreak = '';
      } else {
        displayBuffer += cleaned;
      }

      // Non-voice mode: stream accumulated text to the UI progressively.
      // Use the streaming-aware strip so a half-streamed opening wrapper
      // like `<AGENT_DONE` (closing tag hasn't arrived yet) is truncated
      // immediately instead of leaking into the bubble.
      if (!cleaned) suppressedDeltaCount++;
      if (!isVoiceMode && cleaned) streamThrottle.changed();
    };

    // Activity channel for providers that emit rich events (e.g. Claude Code
    // streams tool_use / thinking blocks). Surface these as thinking bubbles
    // so the user can see Claude is running tools and not just hanging.
    // De-dupe consecutive identical messages.
    //
    // Tool activity mid-stream closes the open text bubble (narration before
    // a tool and the answer after it are separate bubbles). Thinking and
    // status activity leave it open, so continuous prose stays in one bubble.
    let lastActivity = '';
    const onActivity = (message: string, reportingActivity?: 'status' | 'tool'): void => {
      if (!message) return;
      // Back-to-back tools of one kind report the same line ("Running a shell
      // command"). When narration ran between them, that is still a boundary:
      // skipping it left the bubble on its first update and glued the next
      // paragraph onto it. Other repeated lines (status heartbeats) stay
      // suppressed and don't split the reply.
      const hasText = !isVoiceMode && segments.hasOpenText
        && this.overheardPolicy.resolveSegmentFlushText(state, displayBuffer).text.trim().length > 0;
      if (message === lastActivity && !(segments.isToolActivity(reportingActivity) && hasText)) return;
      const flushedStreaming = segments.isToolActivity(reportingActivity)
        ? closeSegmentForToolWork()
        : (!isVoiceMode && flushOpenSegmentText());
      if (!firstActivitySeen) { firstActivitySeen = true; TurnHopTiming.firstEvent(state, 'first.stream'); }
      lastActivity = message;

      // Provider is emitting thinking/tool_use blocks — clear proof work
      // is happening even if raw tokens are sparse (long Claude Code turns).
      state.metadata.lastActivityMs = Date.now();
      RunActivity.touch(state.metadata);

      const parentWsCh = (state.metadata as any).parentWsChannel;
      const willForward = !!(parentWsCh && (state.metadata as any).isSubAgent);
      console.log(`[ThinkingTrace] onActivity emit "${ message.slice(0, 80) }" (threadId=${ state.metadata.threadId }, wsChannel=${ state.metadata.wsChannel }, isSubAgent=${ (state.metadata as any).isSubAgent }, willForwardToParent=${ willForward }, flushedStreamingFirst=${ flushedStreaming })`);

      this.wsChatMessage(state, message, 'assistant', 'thinking', { reportingActivity });
      thinkingOpen = true;

      // When a sub-agent (e.g. memory-recall running Claude Code) has a parent
      // channel, forward activity there too so the user sees the heartbeat
      // ("Booting isolated environment…", "Claude binary starting", etc.)
      // instead of a frozen UI during the 30-60s spawn gap.
      if (willForward) {
        const parentTid = (state.metadata as any).parentConversationId || state.metadata.threadId;
        const parentProxy = { ...state, metadata: { ...state.metadata, wsChannel: parentWsCh, threadId: parentTid } };
        console.log(`[ThinkingTrace] onActivity FORWARDING to parent (parentChannel=${ parentWsCh }, parentTid=${ parentTid })`);
        this.wsChatMessage(parentProxy as BaseThreadState, message, 'assistant', 'thinking', { reportingActivity });
      }
    };

    // File patch channel — ClaudeCodeService calls this when its inner agent
    // loop performs an Edit/Write. We surface each as a 'file_patch' chat
    // message so PatchBlock.vue renders an inline unified diff in the
    // transcript. A patch is tool work: close the open streaming bubble first
    // so the patch block lands between text segments rather than mid-stream.
    const onFilePatch = (info: import('../util/linePatch').FilePatchInfo): void => {
      new TurnOutputCounter(state.metadata as any).record();
      state.metadata.lastActivityMs = Date.now();
      RunActivity.touch(state.metadata);
      closeSegmentForToolWork();
      this.wsChatMessage(state, '', 'assistant', 'file_patch', { filePatch: info });
    };

    // One recorder owns safe IDs, labels and timestamps for provider and native tools in this run.
    const metadata = state.metadata as any;
    const turnTiming = (state as any).__turnTiming ?? metadata.turnTiming;
    const providerId = String(provider.getProviderId?.() ?? '').toLowerCase();
    // Label the turn with the route this call actually runs on (the primary route has no agent-config provider).
    if (typeof turnTiming?.recordModelRoute === 'function') {
      turnTiming.recordModelRoute(this.turnTimingRouteLabel.route(providerId, provider.getModel?.()));
    }
    const stepProvider = providerId.includes('codex') ? 'codex' : providerId.includes('claude') ? 'claude' : 'api';
    const traceProvider = providerId.includes('codex') ? 'codex'
      : providerId.includes('claude') ? 'claude-code'
        : providerId.includes('cursor') ? 'cursor'
          : providerId.includes('opencode') ? 'opencode' : 'api';
    metadata.toolStepProvider = stepProvider;
    const stepRunId = typeof turnTiming?.runId === 'string' ? turnTiming.runId
      : typeof metadata.runId === 'string' ? metadata.runId : require('node:crypto').randomUUID();
    const toolStepRecorder = ToolStepRecorder.attachedTo(metadata, stepRunId, stepProvider) ?? new ToolStepRecorder({
      runId: stepRunId, provider: stepProvider, clock: { now: () => Date.now() }, timing: turnTiming,
      signal: metadata.options?.abort?.signal,
    }).attachTo(metadata);

    // Provider-CLI tool calls (Claude Code, Codex) use the same run recorder as native tools.
    const providerTools = new ProviderToolTranscript(new ProviderToolTranscriptSink(String(stepRunId),
      (toolRunId, toolName, input, kind) => this.toolExecutor.emitToolCallEvent(state, toolRunId, toolName, input, kind),
      (toolRunId, success, error, result) => this.toolExecutor.emitToolResultEvent(state, toolRunId, success, error, result, undefined, 'provider'),
      (name, input, result, toolCallId) => this.logConversationToolCall(state, name, input, result, toolCallId), (message, error) => console.warn(`[${ this.name }] ${ message }`, error)));
    const onContextCompaction = (event: { provider: string; at: number; source: string }): void => {
      const meta = state.metadata as any;
      meta.cliCompactedAt = event.at;
      meta.cliCompaction = event;
      console.log(`[${ this.name }] ${ event.provider } compacted its CLI-managed context (${ event.source })`);
    };

    // Provider-run tool starts are discrete actions as well as liveness. This
    // recorder deduplicates provider ids before the transcript bridge emits them.
    const providerToolActionRecorder = new ProviderToolActionRecorder(state.metadata, RunActivity);
    const toolActivity = new TurnToolActivity(state.metadata, undefined, undefined, undefined, undefined, providerToolActionRecorder);
    // Any stream event (reasoning, turn events, relayed model output) is activity too.
    let lastTraceActivityAt = 0;
    const onLiveness = (event?: { type?: string; spanId?: string }): void => {
      if (event?.spanId && event.type === 'reasoning_start') toolStepRecorder.startReasoningSpan(event.spanId);
      else if (event?.spanId && event.type === 'reasoning_end') toolStepRecorder.finishReasoningSpan(event.spanId);
      const now = Date.now();
      state.metadata.lastActivityMs = now;
      RunActivity.touch(state.metadata);
      // Sample provider activity instead of writing token/event volume to disk.
      if (now - lastTraceActivityAt >= 5_000) {
        this.recordChatStallTrace(state, {
          phase: 'model_activity', source: 'provider_stream',
          provider: traceProvider,
          at: now,
        });
        lastTraceActivityAt = now;
      }
    };
    const onToolEvent = (event: { toolUseId: string; toolName: string; input?: unknown; result?: unknown; error?: string; resultChars: number; isError?: boolean }): void => {
      providerToolStarted = true;
      (state.metadata as any).providerToolCallsThisTurn = true;
      closeSegmentForToolWork();
      toolActivity.finished(event.toolUseId);
      new TurnOutputCounter(state.metadata as any).record();
      providerTools.finished({ ...event, toolName: SafeToolLabel.forNamedTool(event.toolName) });
    };
    const onToolStarted = (event?: { toolUseId: string; toolName: string; input?: unknown }): void => {
      providerToolStarted = true;
      (state.metadata as any).providerToolCallsThisTurn = true;
      closeSegmentForToolWork();
      const safeToolName = SafeToolLabel.forNamedTool(event?.toolName);
      toolActivity.started(event?.toolUseId, safeToolName);
      new TurnOutputCounter(state.metadata as any).record();
      if (event?.toolUseId) providerTools.started({ ...event, toolName: safeToolName });
    };

    let reply: NormalizedResponse | null = null;
    try {
      const providerId = provider.getProviderId?.();
      TurnHopTiming.mark(state, 'provider.getAccountId.start');
      const accountId = await provider.getAccountId?.();
      TurnHopTiming.mark(state, 'provider.getAccountId.end');
      TurnHopTiming.mark(state, 'issueProviderExecutionContext.start');
      const executionContext = providerId && accountId
        ? await issueProviderExecutionContext(state, providerId, accountId)
        : undefined;
      TurnHopTiming.mark(state, 'issueProviderExecutionContext.end');
      if (messages.some(message => DeferredStallInput.read(message))) {
        const { completionInboxStore, formatCompletionBatch } = await import('../services/AgentCompletionInbox');
        const input = new DeferredStallInput({ currentEntries: completionInboxStore.currentEntries, format: formatCompletionBatch });
        const { prompt, consumed, hasCurrentStall } = await input.prepare(state.metadata.threadId, messages);
        throwIfAborted(state, 'Chat operation aborted');
        DeferredStallInput.consume(state, consumed);
        if (!hasCurrentStall && !actionable.length) return this.staleStallReply(state);
        messages = prompt;
      }
      DeferredStallInput.setStaleOnly(state, false);
      // Capture only steers in the provider snapshot. They remain pending until
      // the provider confirms that it actually started a model request with
      // this snapshot; a prompt build or failed provider setup is not delivery.
      const promptMeta = new Set(messages.map(message => message.metadata));
      TurnHopTiming.mark(state, 'steerHandling.start');
      const promptSteers = pendingSteers(state).filter(steer =>
        !DeferredStallInput.read(steer) && promptMeta.has(steer.metadata));
      // The live CLI listener must not take these again: they are already in this prompt.
      markSteersInPrompt(promptSteers, state);
      TurnHopTiming.mark(state, 'steerHandling.end');
      // No whole-reply timeout: agent turns (CLI tool loops) legitimately stream
      // for many minutes. Stalls are handled by the provider's own idle/abort logic.
      TurnHopTiming.mark(state, 'provider.chatStream.start');
      nodeRunContext?.turnTiming?.markPreModelEnd();
      reply = await provider.chatStream(messages, {
        onToken, onActivity, onMessageBoundary: () => segments.providerBoundary(),
        onStreamReset: () => {
          const replaceVisibleBubble = streamingOpen;
          streamThrottle.reset();
          contentBuffer = requestCheckpoint.contentBuffer;
          displayBuffer = requestCheckpoint.displayBuffer;
          pendingDisplayBreak = requestCheckpoint.pendingDisplayBreak;
          streamingWsSent = requestCheckpoint.streamingWsSent;
          streamingOpen = requestCheckpoint.streamingOpen;
          segments.restore(requestCheckpoint.segments);
          controller.restoreStream?.(requestCheckpoint.extractorStream);
          unwrappedOverheardSegments.clear();
          for (const [segmentId, rawSegment] of requestCheckpoint.unwrappedOverheardSegments) {
            unwrappedOverheardSegments.set(segmentId, rawSegment);
          }
          if (!isVoiceMode && replaceVisibleBubble) {
            sendStreamingUpdate(this.overheardPolicy.resolveSegmentFlushText(state, displayBuffer).text);
            streamingWsSent = true;
          }
        },
        onModelRequestStart: () => {
          requestCheckpoint = {
            contentBuffer,
            displayBuffer,
            pendingDisplayBreak,
            streamingWsSent,
            streamingOpen,
            segments: segments.checkpoint(),
            extractorStream: controller.checkpointStream?.() ?? [],
            unwrappedOverheardSegments: [...unwrappedOverheardSegments.entries()],
          };
          for (const steer of promptSteers) {
            if (steer.metadata?.steerPending === true) markSteerDelivered(steer);
          }
          RunActivity.recordActionForMetadata(state.metadata, 'request_start');
          const last = messages[messages.length - 1];
          const callIds = last?.role === 'user' && Array.isArray(last.content)
            ? last.content.filter((block: any) => block?.type === 'tool_result' && typeof block.tool_use_id === 'string')
              .map((block: any) => block.tool_use_id as string)
            : last?.role === 'tool' && typeof last.tool_call_id === 'string' ? [last.tool_call_id] : [];
          for (const callId of [...new Set(callIds)]) {
            this.recordChatStallTrace(state, {
              phase: 'provider_handoff_started', callId, source: 'provider_stream',
              provider: traceProvider,
            });
          }
        },
        onFilePatch, onContextCompaction, onToolEvent, onToolStarted, onLiveness,
      }, { ...options, state, executionContext });
      TurnHopTiming.mark(state, 'provider.chatStream.end');
    } catch (error) {
      // Once a provider-owned tool began, replaying this call could repeat a side effect,
      // even when the provider later reported a result for that tool.
      if (providerToolStarted && error && typeof error === 'object') (error as any).unsafeToFallback = true;
      throw error;
    } finally {
      await providerTools.interrupted(); toolActivity.close();
      // ChannelTagStreamFilter withholds an open candidate until the matching
      // close tag arrives. If the provider ended (or failed) with malformed,
      // unclosed syntax, release it literally before closing the UI bubble.
      const unclassifiedTail = controller.flushStream();
      if (unclassifiedTail) {
        displayBuffer += unclassifiedTail;
        if (!contentBuffer.trim()) contentBuffer = unclassifiedTail;
      }
      // Close partial output on failure too, before recovery starts another stream.
      // End-of-turn flush. `onActivity` only fires segment boundaries while
      // the model is still producing activity; a stream that ends naturally
      // (just tokens → done, or thinking → done with no more segments)
      // never hits those boundaries, so the last open streaming/thinking
      // bubble stays stuck in "live" mode forever — blinking cursor, timer
      // running, even though the graph has moved on or terminated.
      //
      // Close only bubbles opened by this attempt; a suppressed stale wake
      // must not emit a completion sentinel into someone else's stream.
      streamThrottle.stop();
      if (!isVoiceMode) {
        if (contentBuffer.trim()) {
          const resolved = this.overheardPolicy.resolveSegmentFlushText(state, displayBuffer);
          if (resolved.text.trim()) {
            sendStreamingUpdate(resolved.text);
            streamingWsSent = true;
            if (resolved.fromOverheard) {
              unwrappedOverheardSegments.set(segments.currentSegmentId, displayBuffer);
            } else {
              unwrappedOverheardSegments.delete(segments.currentSegmentId);
            }
          }
          contentBuffer = '';
          displayBuffer = '';
        }
        const reportedModel = this.recordedReplyAttribution(state, reply?.metadata.model).model;
        const agentReporting = reply ? this.replyReporting(reply.content) : undefined;
        // Main's call-scoped id deliberately covers every numbered segment:
        // the dispatcher applies final reporting/model metadata to all of them.
        // Only a successful terminal response is the final answer (#3102): text
        // left open by a Stop, abort or provider failure completes as interim,
        // so Brief never shows partial text. Text beside tool calls is
        // narration, unless it carries DONE/BLOCKED: native API providers
        // return that outcome with ask_user_question or return_result in the
        // same call, and it always ends the graph.
        const endsTurn = !!reply && (!reply.metadata.tool_calls?.length || agentReporting === 'brief');
        if (reply && (streamingWsSent || streamingOpen)) {
          this.wsChatMessage(state, '', 'assistant', 'streaming_complete', {
            replyStreamId, replySegment: segments.finalSegmentIndex,
            replyDisposition: endsTurn ? 'final' : 'interim', reportedModel, agentReporting,
            producer: attemptIdentity.producer(segments.finalSegmentIndex),
          });
          streamingOpen = false;
        } else if (streamingOpen) {
          const segment = currentReplySegment();
          this.wsChatMessage(state, '', 'assistant', 'streaming_complete', {
            replyStreamId, replySegment: segment, replyDisposition: 'interim', reportedModel,
            producer: attemptIdentity.producer(segment),
          });
          streamingOpen = false;
        }
        if (thinkingOpen) this.wsChatMessage(state, '', 'assistant', 'thinking_complete');
      }
      const endedAt = Date.now();
      console.log(`[StreamHop] threadId=${ state.metadata.threadId } provider=${ provider.getProviderId?.() ?? 'unknown' } voice=${ isVoiceMode } firstDeltaMs=${ firstDeltaAt ? firstDeltaAt - streamStartedAt : -1 } deltaCount=${ providerDeltaCount } suppressedDeltaCount=${ suppressedDeltaCount } wsStreamingSendCount=${ wsStreamingSendCount } lastWsSendMs=${ lastWsStreamingSendAt ? lastWsStreamingSendAt - streamStartedAt : -1 } lastDeltaMs=${ lastDeltaAt ? lastDeltaAt - streamStartedAt : -1 } totalMs=${ endedAt - streamStartedAt }`);
    }

    if (!reply) {
      return null;
    }

    (reply.metadata as any).producer = attemptIdentity.producer(segments.finalSegmentIndex);

    if (reply.content?.trim() || reply.metadata.tool_calls?.length) {
      const used = { model: reply.metadata.reportedModel || provider.getModel(), modelEvidence: reply.metadata.reportedModel ? 'provider' as const : 'unconfirmed' as const, provider: provider.getProviderId?.() || provider.getProviderName?.() || 'unknown', effort: provider.getEffort?.() ?? null, source: 'resolved' as const };
      const prior = state.metadata.workflowResponseModels ?? [];
      const sameModel = (model: import('../../shared/agentState/AgentModelStatus').AgentModelStatusValue) => model.provider === used.provider && model.model === used.model && model.effort === used.effort && model.modelEvidence === used.modelEvidence;
      const fallback = fallbackFrom ?? prior.find(sameModel)?.fallbackFrom;
      const models = [...prior.filter(model => !sameModel(model)), { ...used, ...(fallback ? { fallbackFrom: fallback } : {}) }];
      state.metadata.workflowResponseModels = models;
      AgentModelStatusRegistry.recordResponse(state.metadata.threadId, models);
    }

    if (streamingWsSent) {
      reply.metadata.streamingEmitted = true;
    }

    if (reply.content?.trim() || reply.metadata.tool_calls?.length) DeferredStallInput.settledInputs(state, actionable);

    // Run post-completion processing through all active extractors
    // (thinking extraction, speak tag cleanup, secretary analysis, etc.)
    controller.processComplete(reply, ctx);

    // Ensure persisted reply content reflects any non-voice overheard-only segments
    // that were unwrapped during streaming without duplicating earlier prose.
    if (!isVoiceMode && !this.overheardPolicy.allowsSilentOverheard(state)
      && unwrappedOverheardSegments.size > 0 && typeof reply.content === 'string') {
      reply.content = this.overheardPolicy.materializeUnwrappedSegments(
        reply.content,
        [...unwrappedOverheardSegments.values()],
      );
    }

    return reply;
  }

  /**
     * Connect to a WebSocket server and optionally register a message handler
     * @param connectionId Unique identifier for this connection
     * @param url WebSocket URL (defaults to ws://localhost:8080/)
     * @param onMessage Optional handler for incoming messages
     * @returns true if connection initiated
     */
  protected connectWebSocket(
    connectionId: string,
    onMessage?: WebSocketMessageHandler,
  ): boolean {
    const wsService = getWebSocketClientService();
    const connected = wsService.connect(connectionId);

    if (connected && onMessage) {
      // Small delay to allow connection to establish before registering handler
      setTimeout(() => {
        wsService.onMessage(connectionId, onMessage);
      }, 100);
    }

    return connected;
  }

  /**
     * Send a message to a WebSocket connection
     * @param connectionId Connection identifier
     * @param message Message to send (object or string)
     * @returns true if sent successfully
     */
  protected async dispatchToWebSocket(connectionId: string, message: unknown): Promise<boolean> {
    const wsService = getWebSocketClientService();
    return await wsService.send(connectionId, message);
  }

  /**
     * Register a handler for WebSocket messages
     * @param connectionId Connection identifier
     * @param handler Callback function for incoming messages
     * @returns Unsubscribe function or null if connection not found
     */
  protected listenToWebSocket(
    connectionId: string,
    handler: WebSocketMessageHandler,
  ): (() => void) | null {
    const wsService = getWebSocketClientService();
    return wsService.onMessage(connectionId, handler);
  }

  /**
     * Disconnect from a WebSocket server
     * @param connectionId Connection identifier
     */
  protected disconnectWebSocket(connectionId: string): void {
    const wsService = getWebSocketClientService();
    wsService.disconnect(connectionId);
  }

  /**
     * Check if a WebSocket connection is active
     * @param connectionId Connection identifier
     */
  protected isWebSocketConnected(connectionId: string): boolean {
    const wsService = getWebSocketClientService();
    return wsService.isConnected(connectionId);
  }

  /**
     * Dispatch token information to AgentPersona via WebSocket
     */
  private async dispatchTokenInfoToAgentPersona(state: BaseThreadState, reply: NormalizedResponse): Promise<void> {
    const wsChannel = state.metadata.wsChannel || DEFAULT_WS_CHANNEL;
    const sent = await this.dispatchToWebSocket(wsChannel, {
      type: 'token_info',
      data: {
        tokens_used:       reply.metadata.tokens_used,
        prompt_tokens:     reply.metadata.prompt_tokens,
        completion_tokens: reply.metadata.completion_tokens,
        time_spent:        reply.metadata.time_spent,
        threadId:          state.metadata.threadId,
        nodeId:            this.name,
      },
      timestamp: Date.now(),
    });

    if (!sent) {
      console.warn(`[BaseNode:${ this.name }] Failed to send token info via WebSocket`);
    }
  }

  protected replyReporting(_content: string): 'brief' | 'standard' | undefined { return undefined }

  /**
     * Sends a chat message to the frontend via WebSocket as an
     * 'assistant_message' event. Used for progress updates, streaming tokens,
     * thinking content, citation cards, and error messages.
     *
     * NEVER used for speak/TTS content — if `kind='speak'` leaks here, it is
     * redirected to `wsSpeakDispatch()` as a safety net (with a warning log).
     *
     * @param state   BaseThreadState containing the connection ID in metadata
     * @param content Message content to display
     * @param role    'assistant' | 'system' - defaults to 'assistant'
     * @param kind    Optional UI kind tag - defaults to 'progress'
     * @param extras  Optional structured payload merged into the WS event
     *                `data`. Used by CitationExtractor to attach the
     *                `citations` array; pass { citations: [...] } when
     *                emitting a citation card.
     * @returns true if message was sent via WebSocket
     */
  protected async wsChatMessage(
    state:    BaseThreadState,
    content:  string,
    role:     'assistant' | 'system' = 'assistant',
    kind = 'progress',
    extras?: Record<string, unknown>,
    // Wire type. Defaults to 'assistant_message' (the primary orchestration
    // path — flips graphRunning on the frontend). Subconscious agents
    // (memory-recall, V7 memory, etc.) pass 'subconscious_message' so
    // their emissions render in the chat bubble but don't affect run-state.
    messageType: 'assistant_message' | 'subconscious_message' | 'reply_attempt_superseded' = 'assistant_message',
  ): Promise<boolean> {
    // Post-turn subconscious writers are fire-and-forget observers. Their
    // graph runs after the primary graph has already emitted completion, so
    // ANY chat emission from them can reopen the finished run in the UI.
    // Keep this guard at the shared WebSocket boundary: provider streaming,
    // activity callbacks, tool rendering, and SubconsciousAgentNode narration
    // all eventually pass through here, while a guard in the subclass only
    // catches the last of those paths.
    if ((state.metadata as any).subconsciousSilent === true) {
      return true;
    }

    // Defence-in-depth: strip agent protocol XML before any user-visible output
    content = role === 'assistant' && (kind === 'text' || kind === 'streaming' || !kind)
      ? stripProtocolTagsForUi(content)
      : stripProtocolTags(content);
    // Segment-boundary sentinels (streaming_complete, thinking_complete)
    // and structured-payload kinds (citation) carry meaning in `kind`/
    // `extras` with intentionally empty content. Don't drop them here —
    // the renderer needs them to close bubbles or render cards.
    const isSentinelKind = kind === 'streaming_complete' || kind === 'thinking_complete' || kind === 'reply_attempt_superseded';
    const isStructuredKind = extras?.readinessWaitId !== undefined || kind === 'citation' || kind === 'chat_tool_activity' || kind === 'workflow_document' || kind === 'tool_approval' || kind === 'tool_question' || kind === 'file_patch' || kind === 'inline_file_reference' || (kind === 'status_report' && extras?.clearStatusReport === true);
    if (!content && !isSentinelKind && !isStructuredKind) {
      return false;
    }

    // Run liveness is renewed by real agent output, not by a live JS promise.
    // This marker is shared with dead-run detection (RunActivity) through the
    // live graph state and is intentionally updated before transport delivery.
    (state.metadata as any).lastAgentActivityAt = Date.now();
    RunActivity.touch(state.metadata);

    const threadId = state.metadata.threadId;

    // If the graph muted chat output (e.g. during internal planning like
    // SPAWN_COUNT negotiation), skip the WebSocket send entirely.  The
    // conversation logger still records the message for debugging.
    const muted = !!(state.metadata as any)._muteWsChat;

    // Log to conversation logger so the Live Monitor can see all messages.
    // Individual streaming/thinking chunks are excluded (too noisy — the
    // caller is responsible for logging the assembled final text once the
    // turn completes, even when it skips re-sending it over the WebSocket
    // because streaming already displayed it — see logConversationMessage).
    if (kind !== 'thinking' && kind !== 'streaming' && kind !== 'status_report' && content.trim()) {
      const producer = extras?.producer;
      this.logConversationMessage(state, role, content,
        producer && typeof producer === 'object' ? { producer: producer as ProducerIdentity } : undefined);
    }

    if (muted) {
      return true; // swallow the message — it's internal orchestrator chatter
    }

    // Get connection ID from state or use default
    const connectionId = (state.metadata.wsChannel) || DEFAULT_WS_CHANNEL;

    // Ensure WebSocket connection exists
    if (!this.isWebSocketConnected(connectionId)) {
      console.log(`[${ this.name }:BaseNode] Not Connected`);
      this.connectWebSocket(connectionId);
    }

    // Speak messages must use wsSpeakDispatch — not wsChatMessage.
    // If speak kind leaks here, redirect to the dedicated speak dispatch.
    if (kind === 'speak') {
      console.warn(`[BaseNode:wsChatMessage] speak kind redirected to wsSpeakDispatch`);
      this.voiceLog(state, 'WS', 'SPEAK_REDIRECT', { text: content.slice(0, 200) });
      return this.wsSpeakDispatch(state, content);
    }

    // Send via WebSocket. `extras` (e.g. `citations`) is merged into data
    // so structured fields ride alongside the usual content/role/kind.
    const followUp = state.metadata.reportingDecisionFollowUp;
    const sent = await this.dispatchToWebSocket(connectionId, {
      type: messageType,
      data: {
        content,
        role,
        kind,
        thread_id:   threadId,
        timestamp:   Date.now(),
        modelStatus: (state.metadata as any).resolvedModelStatus,
        ...(extras ?? {}),
        ...(messageType === 'assistant_message' && role === 'assistant' && followUp?.threadId === threadId &&
          (kind === 'streaming' || kind === 'streaming_complete' || kind === 'text' || !kind)
          ? { decisionFollowUpId: followUp.id } : {}),
      },
    });

    if (!sent) {
      console.warn(`[Agent:${ this.name }] Failed to send chat message via WebSocket (kind=${ kind })`);
    } else if (!extras?.readinessWaitId && kind !== 'status_report') {
      state.metadata.hadUserMessages = true;
    }
    // If this agent is running inside a workflow, also emit a node_thinking
    // event so the workflow canvas can display the conversation in a bubble.
    // Subconscious subagents set `workflowThinkingLabel` so the frontend
    // can show e.g. "memory-recall" / "v7-memory" as the badge instead
    // of attributing silently to the orchestrator node.
    const workflowNodeId = (state.metadata as any).workflowNodeId;
    const workflowParentChannel = (state.metadata as any).workflowParentChannel;
    const workflowThinkingLabel = (state.metadata as any).workflowThinkingLabel;
    if (workflowNodeId && workflowParentChannel && !extras?.readinessWaitId) {
      console.log(`[BaseNode:wsChatMessage] Emitting node_thinking → channel="${ workflowParentChannel }", nodeId="${ workflowNodeId }", content="${ content.trim().slice(0, 80) }"`);
      try {
        const ws = getWebSocketClientService();
        ws.send(workflowParentChannel, {
          type: 'workflow_execution_event',
          data: {
            modelStatus:   (state.metadata as any).resolvedModelStatus,
            type:          'node_thinking',
            nodeId:        workflowNodeId,
            content:       content.trim(),
            role,
            kind,
            thread_id:     threadId,
            thinkingLabel: workflowThinkingLabel || undefined,
            timestamp:     new Date().toISOString(),
          },
          timestamp: Date.now(),
        });
      } catch (e) { console.warn(`[BaseNode:wsChatMessage] node_thinking emit failed:`, e) }
    } else if ((state.metadata as any).isSubAgent && !(state.metadata as any).parentWsChannel) {
      console.warn(`[BaseNode:wsChatMessage] Sub-agent "${ this.name }" missing workflow metadata — workflowNodeId=${ workflowNodeId }, workflowParentChannel=${ workflowParentChannel }`);
    }

    return sent;
  }

  /**
   * Dispatches speak text for TTS playback via a dedicated 'speak_dispatch'
   * WebSocket event. This creates a message with kind='speak' in
   * AgentPersonaModel, which VoicePipeline detects and enqueues for
   * TTSPlayerService.
   *
   * IMPORTANT: This is the ONLY server-side path that should create TTS
   * content. All speak content must flow through here — never through
   * `wsChatMessage()`.
   */

  /**
   * Log one message (user/assistant/system) to the conversation logger.
   * Extracted out of wsChatMessage so callers can log the fully-assembled
   * text of a turn even when they deliberately skip re-sending it over the
   * WebSocket (e.g. AgentNode's `alreadyStreamed` dedup — the UI already
   * has the text from streaming chunks, but the log still needs it since
   * individual streaming chunks are excluded from logging as noise).
   */
  protected logConversationMessage(state: BaseThreadState, role: 'user' | 'assistant' | 'system', content: string, metadata?: Record<string, unknown>): void {
    if (!content.trim()) return;
    const convId = (state.metadata as any).conversationId;
    if (!convId) return;
    try {
      const { getConversationLogger } = require('../services/ConversationLogger');
      const logger = getConversationLogger() as unknown as {
        logMessage(conversationId: string, role: 'user' | 'assistant' | 'system', content: string, metadata?: Record<string, unknown>): void;
      };
      logger.logMessage(convId, role, content.trim(), metadata);
    } catch { /* best-effort */ }
  }

  /**
   * Log a completed tool_use/tool_result pair to the conversation logger.
   * Used for CLI-backed providers (ClaudeCodeService, CodexService) whose
   * tool execution happens inside their own subprocess and never touches
   * Sulla's ToolExecutor — see StreamCallbacks.onToolEvent.
   */
  protected logConversationToolCall(state: BaseThreadState, toolName: string, args: unknown, result?: unknown, toolCallId?: string): void {
    const convId = (state.metadata as any).conversationId;
    if (!convId) return;
    try {
      const { getConversationLogger } = require('../services/ConversationLogger');
      getConversationLogger().logToolCall(convId, toolName, args, result, toolCallId);
    } catch { /* best-effort */ }
  }

  /**
   * Log a voice pipeline event to ConversationLogger with a grep-friendly tag.
   * Uses the same VOICE:<COMPONENT>:<EVENT> format as the frontend VoiceLogger.
   * Search: grep "VOICE:LLM" or "VOICE:WS" in log files.
   */
  private voiceLog(state: BaseThreadState, component: string, event: string, data: Record<string, unknown> = {}): void {
    const convId = (state.metadata as any).conversationId;
    if (!convId) return;
    try {
      const { getConversationLogger } = require('../services/ConversationLogger');
      getConversationLogger().log(convId, {
        ts:   new Date().toISOString(),
        type: `VOICE:${ component }:${ event }`,
        ...data,
      });
    } catch { /* best-effort */ }
  }

  protected async wsSpeakDispatch(state: BaseThreadState, text: string): Promise<boolean> {
    const clean = text?.trim();
    if (!clean) return false;

    const connectionId = (state.metadata.wsChannel) || DEFAULT_WS_CHANNEL;
    const threadId = state.metadata.threadId;

    if (!this.isWebSocketConnected(connectionId)) {
      this.connectWebSocket(connectionId);
    }

    // Trace: log a stack snippet so we can identify which code path dispatched this
    const callerStack = new Error().stack?.split('\n').slice(1, 4).map(l => l.trim()).join(' < ') || '';
    console.log(`[BaseNode:wsSpeakDispatch] → text="${ clean.slice(0, 80) }" | caller: ${ callerStack }`);

    this.voiceLog(state, 'WS', 'SPEAK_DISPATCH', { text: clean.slice(0, 200), caller: callerStack });

    // Include pipelineSequence for turn correlation (voice barge-in filtering)
    const pipelineSequence = (state.metadata as any).pipelineSequence ?? null;

    const sent = await this.dispatchToWebSocket(connectionId, {
      type: 'speak_dispatch',
      data: {
        text:      clean,
        thread_id: threadId,
        timestamp: Date.now(),
        pipelineSequence,
      },
    });

    if (!sent) {
      console.warn(`[BaseNode:wsSpeakDispatch] Failed to send speak dispatch`);
    }

    return sent;
  }

  protected async emitToolCallEvent(
    state: BaseThreadState,
    toolRunId: string,
    toolName: string,
    args: unknown,
    kind?: string,
  ): Promise<boolean> {
    return this.toolExecutor.emitToolCallEvent(state, toolRunId, toolName, args, kind);
  }

  protected async emitToolResultEvent(
    state: BaseThreadState,
    toolRunId: string,
    success: boolean,
    error?: string,
    result?: any,
  ): Promise<boolean> {
    return this.toolExecutor.emitToolResultEvent(state, toolRunId, success, error, result);
  }

  protected async processPendingToolCalls(
    state: BaseThreadState,
    reply: { metadata: { tool_calls?: { name: string; id?: string; args: any }[] } },
  ): Promise<void> {
    return this.toolExecutor.processPendingToolCalls(state, reply);
  }

  // stableStringify, buildToolRunDedupeKey, persistStructuredToolRunRecord → ToolExecutor

  protected async executeToolCalls(
    state: BaseThreadState,
    toolCalls: { name: string; id?: string; args: any }[],
    allowedTools?: string[],
  ): Promise<{ toolName: string; success: boolean; result?: unknown; error?: string }[]> {
    return this.toolExecutor.executeToolCalls(state, toolCalls, allowedTools);
  }

  /**
   * Jaccard similarity between two strings (word-level).
   * Returns 0-1 where 1 means identical word sets.
   */
  protected static jaccardSimilarity(a: string, b: string): number {
    const tokenize = (s: string) => new Set(s.toLowerCase().split(/\s+/).filter(Boolean));
    const setA = tokenize(a);
    const setB = tokenize(b);
    let intersection = 0;
    for (const token of setA) {
      if (setB.has(token)) intersection++;
    }
    const union = setA.size + setB.size - intersection;
    return union === 0 ? 1 : intersection / union;
  }

  public async appendToolResultMessage(
    state: BaseThreadState,
    action: string,
    result: ToolResult,
  ): Promise<void> {
    return this.toolExecutor.appendToolResultMessage(state, action, result);
  }
}
