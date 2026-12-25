// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * SubconsciousMiddleware — the work around the main agent's LLM call.
 *
 * PRE-TURN (awaited, no memory LLM calls):
 *   - multi-domain memory recall -> brainMemoryContext
 *   - team, installed-skill and subagent-directory hints (table reads)
 *   - background Conversational Summarizer / Tool-Result Digester, applied
 *     at the next turn boundary
 *
 * POST-TURN memory writing is not here: Graph.notifyTurnFinished queues the
 * finished turn for the eight domain writers (memory/writerInbox).
 */

import { isCliManagedLoop } from '../languagemodels/BaseLanguageModel';
import type { FilesCallerContext } from '../files/containerClient';
import { MEMORY_CHAR_BUDGET, measureInjectedMemoryBlocks } from '../memory/MemoryBudget';
import {
  FilesMemoryIndexService,
  type FilesMemoryIndexPort,
  type FilesMemoryIndexReadOptions,
} from '../memory/FilesMemoryIndexService';
import type { MultiDomainObservationRecallResult } from '../memory/multiDomainRecall/MultiDomainObservationRecall';
import { GraphRegistry, type DigestibleToolResult } from '../services/GraphRegistry';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import { AgentAwarenessPolicy } from '../services/AgentAwarenessPolicy';
import { latestUserText } from '../utils/latestUserText';
import { stripTurnContext } from '../prompts/turnContext';

import Logging from '@pkg/utils/logging';

import type { BaseThreadState } from '../nodes/Graph';
import { turnProviderResolver } from '../nodes/TurnProviderResolver';
import { QuotaWaitParkingPolicy } from '../services/QuotaWaitParkingPolicy';

// Dedicated perf-timing log (perf.log). The existing console.log lines below
// never surfaced in any log file — the agent's raw console output isn't
// captured — so all timing goes through the Logging facility instead.
const perf = Logging.perf;

// ============================================================================
// CONFIGURATION
// ============================================================================

/**
 * Message count threshold before the summarizer runs. Was 45 — by the time
 * it woke, threads carried 45-50 messages of un-summarized history through
 * every turn. 30 wakes it a full wave earlier while staying comfortably
 * above the summarizer's own protected-recent window.
 */
const TRIGGER_WINDOW_SIZE = 30;

/**
 * Compactable tool-result token mass that triggers the digester.
 *
 * Cache-aware batching: Anthropic prompt caching is strict-prefix — editing
 * any past message invalidates the cache from that point on. So the digester
 * compacts in ONE batch only once enough stale mass has accumulated (one
 * cache rebuild on the smaller history, then ride the cheap cached prefix).
 * It must never trickle edits turn by turn.
 */
const DIGEST_TRIGGER_TOKEN_MASS = 20_000;

/**
 * Never digest tool results inside the last N assistant turns — they are
 * tool-chain-critical (the model may still be acting on them) and sit in
 * the hot cache region.
 */
const DIGEST_PROTECTED_RECENT_TURNS = 4;

/**
 * Marker prefix stamped onto digested tool_result content. Doubles as the
 * "already digested" flag so a block is never re-digested.
 */
const DIGESTED_MARKER_PREFIX = '[digested tool result';

/** New messages required before another background maintenance pass. */
const BACKGROUND_RETRIGGER_GROWTH = 10;

interface BackgroundResult {
  kind:         'summarizer' | 'digester';
  snapshotLen:  number;
  fingerprints: string[];
  messages:     any[] | null;
}

interface BackgroundThreadState {
  inFlight:       Promise<void> | null;
  pending:        BackgroundResult | null;
  growthSinceRun: number;
  lastObservedLen: number;
  hasRun:         boolean;
}

const backgroundByThread = new Map<unknown, BackgroundThreadState>();

function backgroundStateFor(state: BaseThreadState): BackgroundThreadState {
  const meta = state.metadata as any;
  const key = meta.threadId || meta.conversationId || state;
  let background = backgroundByThread.get(key);
  if (!background) {
    background = { inFlight: null, pending: null, growthSinceRun: 0, lastObservedLen: state.messages.length, hasRun: false };
    backgroundByThread.set(key, background);
  }
  return background;
}

function messageFingerprint(message: any): string {
  try {
    const normalized = JSON.parse(JSON.stringify(message));
    if (typeof normalized?.content === 'string') {
      normalized.content = stripTurnContext(normalized.content);
    } else if (Array.isArray(normalized?.content)) {
      normalized.content = normalized.content.map((block: any) =>
        block?.type === 'text' ? { ...block, text: stripTurnContext(block.text) } : block);
    }
    return JSON.stringify(normalized);
  } catch {
    return String(message);
  }
}

function stableMessages(messages: any[]): any[] {
  return messages.filter(message => message?.metadata?.source !== 'subconscious_context');
}

/** Apply completed work only at a pre-turn boundary, never during a provider call. */
function applyPendingBackground(state: BaseThreadState, background: BackgroundThreadState): void {
  background.growthSinceRun += Math.max(0, state.messages.length - background.lastObservedLen);
  background.lastObservedLen = state.messages.length;
  const pending = background.pending;
  if (!pending) return;
  background.pending = null;

  const stableLive = stableMessages(state.messages);
  const prefixUnchanged = stableLive.length >= pending.snapshotLen &&
    pending.fingerprints.every((fingerprint, index) => messageFingerprint(stableLive[index]) === fingerprint);
  if (prefixUnchanged && pending.messages) {
    const liveTail = stableLive.slice(pending.snapshotLen);
    state.messages.splice(0, state.messages.length, ...pending.messages, ...liveTail);
    console.log(`[SubconsciousMiddleware:${ pending.kind }] Applied pending result at turn boundary | snapshot: ${ pending.snapshotLen }, live tail: ${ liveTail.length }, messages: ${ state.messages.length }`);
  } else if (!prefixUnchanged) {
    console.log(`[SubconsciousMiddleware:${ pending.kind }] Discarded pending result — snapshotted prefix changed`);
  }
  background.lastObservedLen = state.messages.length;
}

/**
 * Token estimation heuristic — matches BaseNode's pre-flight trim
 * (~4 chars per token).
 */
const estimateTokensFromChars = (chars: number) => Math.ceil(Math.max(0, chars) / 4);

// ============================================================================
// MIDDLEWARE
// ============================================================================

/**
 * Builds clean, trimmed `FilesCallerContext` + abort signal options for
 * `FilesMemoryIndexService` from thread metadata.
 */
class FilesMemoryIndexRequestBuilder {
  build(state: BaseThreadState): FilesMemoryIndexReadOptions {
    const meta = state.metadata as Record<string, unknown>;
    const callerContext: FilesCallerContext = {};

    const threadId = this.trimmedString(meta.threadId) ?? this.trimmedString(meta.conversationId);
    if (threadId) callerContext.thread_id = threadId;

    const agentId = this.trimmedString(meta.agentId) ?? this.trimmedString(resolveAgentIdentity(state.metadata));
    if (agentId) callerContext.agent_id = agentId;

    const jobId = this.trimmedString(meta.jobId);
    if (jobId) callerContext.job_id = jobId;

    return {
      callerContext,
      signal: this.resolveAbortSignal(meta),
    };
  }

  isSupportSession(state: BaseThreadState): boolean {
    const supportSessionId = (state.metadata as Record<string, unknown>).supportSessionId;
    return typeof supportSessionId === 'string'
      ? supportSessionId.trim().length > 0
      : Boolean(supportSessionId);
  }

  private resolveAbortSignal(meta: Record<string, unknown>): AbortSignal | undefined {
    const options = meta.options as { abort?: { signal?: AbortSignal; aborted?: boolean } } | undefined;
    const abort = options?.abort;
    return abort?.signal ?? (typeof abort?.aborted === 'boolean' ? (abort as unknown as AbortSignal) : undefined);
  }

  private trimmedString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
}

import type { UseCaseSuggestionQuery } from '../services/UseCaseSuggestionQueryClient';

export interface SubconsciousMiddlewareOptions {
  /** Whether memory and skill recall run (false for planning agents). */
  includeObservations: boolean;
  /** Optional caller-owned recall adapter; production lazily resolves the process provider. */
  multiDomainMemoryRecall?: MultiDomainMemoryRecallPort;
  /** Optional caller-owned Files-backed Memory/MEMORY.md index reader; production uses FilesMemoryIndexService. */
  filesMemoryIndex?: FilesMemoryIndexPort;
  /** Optional caller-owned Use Case suggestion query; production resolves IPC in renderer or direct watcher query in main. */
  useCaseSuggestionQuery?: UseCaseSuggestionQuery;
  /**
   * Live progress sink. The awaited subconscious phase blocks the primary
   * agent (recall is never time-limited by design), so without a signal the
   * UI — especially the mobile relay, whose only live indicator is the
   * activity line — shows a dead "Thinking…" for the whole wait. The caller
   * wires this to a thinking-kind chat emit; each launch/completion gets one
   * short line ("Recalling memories…", "Memory recall done (12.4s)").
   */
  onProgress?:         (message: string) => void;
}

export interface MultiDomainMemoryRecallPort {
  retrieve(query: string, renderedBudget: number, signal?: AbortSignal): Promise<MultiDomainObservationRecallResult>;
}

/**
 * Run the subconscious middleware pipeline.
 * Launches applicable agents in parallel, then merges their results into state.
 */
/**
 * True when the state carries at least one real user text message — the
 * thing the recall agents exist to analyze. Tool-result-only
 * user turns and messages injected by the subconscious itself don't count.
 */
function hasAnalyzableUserMessage(state: BaseThreadState): boolean {
  return state.messages.some((m: any) => {
    if (m?.role !== 'user') return false;
    if (m?.metadata?.source === 'subconscious') return false;
    const c = m?.content;

    if (typeof c === 'string') return c.trim().length > 0;
    if (Array.isArray(c)) {
      return c.some((b: any) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0);
    }

    return false;
  });
}

/**
 * Same provider resolution as BaseNode.resolveLoopProvider. A failed lookup
 * counts as not CLI-managed, which keeps Sulla's own context management on.
 */
async function isCliManagedThread(state: BaseThreadState): Promise<boolean> {
  try {
    const startedAt = Date.now();
    const meta = state.metadata as any;
    const { provider } = await turnProviderResolver.resolve(state);
    perf.log(`[PreModelSubTiming] threadId=${ meta.threadId } isCliManagedThread=${ Date.now() - startedAt }ms`);
    return isCliManagedLoop(provider);
  } catch {
    perf.log(`[PreModelSubTiming] threadId=${ (state.metadata as any).threadId } isCliManagedThread=failed`);
    return false;
  }
}

export async function runSubconsciousMiddleware(
  state: BaseThreadState,
  options: SubconsciousMiddlewareOptions,
): Promise<void> {
  // Workflow-bound agents skip the entire subconscious pipeline. A
  // running routine already has deterministic inputs (the workflow
  // definition + node prompts) and doesn't need memory recall or
  // summarization on every turn — those only slow the
  // run down and muddy the live event stream.
  //
  // Three signals all mean "inside a routine":
  //   - workflowNodeId        — set by PlaybookController per step
  //   - activeWorkflow        — set by activateWorkflowOnState the moment
  //                             a routine is primed, BEFORE the first
  //                             graph.execute returns. Critical for the
  //                             direct-launch path in executeRoutine,
  //                             which calls graph.execute before
  //                             PlaybookController has stamped a nodeId.
  //   - scopedWorkflowId      — set by executeRoutine as a belt-and-suspenders
  //                             marker in case activeWorkflow hasn't
  //                             landed yet.
  const meta = state.metadata as any;
  const inputSource = String(meta.inputSource || '');
  const voiceTurn = inputSource === 'microphone' || inputSource === 'voice';
  if (meta.workflowNodeId || meta.activeWorkflow || meta.scopedWorkflowId) {
    meta.fileMemoryIndexContext = '';
    console.log('[SubconsciousMiddleware] Skipped — running inside a workflow');
    return;
  }

  // Memory and recall calls are secondary model work. Never fan them out on a
  // provider/account that has already asked the primary agent to wait.
  const quotaWaitPolicy = new QuotaWaitParkingPolicy();
  if (quotaWaitPolicy.hasProviderStateForRoute(state)) {
    if (await quotaWaitPolicy.check(state)) {
      meta.fileMemoryIndexContext = '';
      console.log('[SubconsciousMiddleware] Skipped — provider quota wait is active');
      return;
    }
  }

  const canSeeOtherAgents = await new AgentAwarenessPolicy({ findBySlug: async slug => (await import('../services/AgentDefinitionService')).agentDefinitionService.findBySlug(slug) }).refreshAgentAwareness(meta, resolveAgentIdentity(state.metadata));
  const conversationalistVoice = String(meta.agentId || meta.wsChannel || '') === 'conversationalist'
    && (inputSource === 'microphone' || inputSource === 'voice');
  // Conversationalist voice keeps memory recall. It skips only
  // team, skill-catalog and subagent-roster hints; this is an explicit,
  // reversible latency trade-off for Jonathon to veto.
  const startTime = Date.now();
  meta.teamDirectoryContext = '';
  meta.skillRecallContext = '';
  meta.subagentDirectoryContext = '';
  meta.brainMemoryContext = '';
  meta.fileMemoryIndexContext = '';
  meta.brainMemoryStats = undefined;
  meta.multiDomainMemoryStats = undefined;

  const launched: string[] = [];
  const skipped: string[] = [];
  const awaitedTasks: Promise<void>[] = [];
  const background = backgroundStateFor(state);
  applyPendingBackground(state, background);

  const progress = (message: string) => {
    try { options.onProgress?.(message) } catch { /* progress must never break the pipeline */ }
  };

  // Per-sub-agent timing — records how long each awaited subconscious task
  // takes so we can see WHICH one (recall, obs-recall, summarizer, digester)
  // dominates the blocking prelude. Settles even on rejection.
  const timings: Record<string, number> = {};
  let softFailures = 0;
  const timed = (name: string, label: string, p: Promise<void | boolean>): Promise<void> => {
    const t0 = Date.now();
    progress(`${ label }…`);
    return p.then(ok => {
      if (ok === false) softFailures++;
    }).finally(() => {
      timings[name] = Date.now() - t0;
      perf.log(`[SubconsciousTaskTiming] threadId=${ meta.threadId } task=${ name } durationMs=${ timings[name] }`);
      progress(`${ label } done (${ ((Date.now() - t0) / 1000).toFixed(1) }s)`);
    });
  };
  // Recall workers share a private snapshot; merge only after the complete
  // parallel fan-out finishes so none can race with the model hand-off.
  const recallState = { ...state, messages: [...state.messages], metadata: { ...meta } } as BaseThreadState;
  const recallMeta = recallState.metadata as any;

  // 1. Conversation maintenance is deliberately off the critical path. A
  // single per-thread worker snapshots the prefix, and its result is applied
  // at the next pre-turn boundary. Ten newly appended messages are required
  // before another run, preventing threshold-hovering threads from re-firing.
  // CLI-managed loops (Claude Code, Codex, other CLIs) own their session and
  // context window, so Sulla never summarizes or digests their history.
  const cliManagedLoop = await isCliManagedThread(state);
  const shouldSummarize = !cliManagedLoop && state.messages.length > TRIGGER_WINDOW_SIZE;

  // 1b. Tool-Result Digester — triggered by compactable TOKEN MASS, not
  //     message count (background: produces a pending batch). Only stale tool results
  //     outside the last DIGEST_PROTECTED_RECENT_TURNS assistant turns and
  //     not already digested count toward the trigger. See
  //     DIGEST_TRIGGER_TOKEN_MASS for why this fires in batches.
  const digestPlan = collectDigestibleToolResults(state);
  const backgroundKind = shouldSummarize ? 'summarizer' :
    !cliManagedLoop && digestPlan.estTokens >= DIGEST_TRIGGER_TOKEN_MASS ? 'digester' : null;
  const canLaunchBackground = !background.inFlight &&
    (!background.hasRun || background.growthSinceRun >= BACKGROUND_RETRIGGER_GROWTH);
  if (backgroundKind && canLaunchBackground) {
    launched.push(`${ backgroundKind }-background`);
    const snapshotMessages = stableMessages(state.messages);
    const snapshotLen = snapshotMessages.length;
    const fingerprints = snapshotMessages.map(messageFingerprint);
    const snapshotState = {
      ...state,
      messages: JSON.parse(JSON.stringify(snapshotMessages)),
      metadata: { ...(state.metadata as any) },
    } as BaseThreadState;
    background.hasRun = true;
    background.growthSinceRun = 0;
    const bgStart = Date.now();
    const task = (async() => {
      const messages = backgroundKind === 'summarizer'
        ? await runSummarizer(snapshotState)
        : await runToolResultDigester(snapshotState, collectDigestibleToolResults(snapshotState).eligible);
      background.pending = { kind: backgroundKind, snapshotLen, fingerprints, messages };
    })().catch(error => {
      console.error(`[SubconsciousMiddleware:${ backgroundKind }] Background task failed:`, error instanceof Error ? error.message : error);
    }).finally(() => {
      perf.log(`[SubconsciousBackground] threadId=${ (state.metadata as any).threadId } task=${ backgroundKind } durationMs=${ Date.now() - bgStart } snapshotMsgs=${ snapshotLen }`);
      background.inFlight = null;
    });
    background.inFlight = task;
  }

  // The recall agents analyze the conversation's user messages.
  // When a cycle carries none (channel-join pings, system-triggered turns),
  // dispatching them sends only the bare instruction text — the agent
  // correctly returns nothing, but a whole subconscious LLM round-trip is
  // burned per agent, per occurrence. Heartbeat recall is exempt: its prompt
  // loads active projects and doesn't depend on a latest user message.
  const analyzable = hasAnalyzableUserMessage(state);

  // Recall is NEVER time-limited — the primary agent waits as long as recall
  // needs, because starting a turn without the right context is worse than
  // starting it late (Jonathon, 2026-07-06).
  //
  // PRE-TURN = RECALLS ONLY. The domain writers run POST-TURN (queued by
  // Graph.notifyTurnFinished), so they observe the COMPLETED exchange and
  // never compete with the reply for the model.

  // Multi-domain recall is the only memory reader. Its task starts directly
  // and runs in parallel with the other recalls.
  if (options.includeObservations && analyzable) {
    const threadId = String(meta.threadId || meta.conversationId || 'unknown');
    launched.push('multi-domain-memory');
    // recallMeta is the thread's persistent metadata: clear last turn's block
    // first so a failed, empty or over-budget recall never re-injects it.
    recallMeta.brainMemoryContext = '';
    recallMeta.brainMemoryStats = undefined;
    const multiDomainTask: Promise<void> = (async(): Promise<void> => {
      const wrapperPrefix = '<multi_domain_memory>\n';
      const wrapperSuffix = '\n</multi_domain_memory>';
      const wrapperCharacters = wrapperPrefix.length + wrapperSuffix.length;
      const brainWrapperCharacters = measureInjectedMemoryBlocks('x') - 1;
      const renderedBudget = MEMORY_CHAR_BUDGET - brainWrapperCharacters - wrapperCharacters;
      if (renderedBudget < 512) {
        recallMeta.multiDomainMemoryStats = { status: 'budget-exhausted', renderedBudget: 0, windowedDomains: [] };
        perf.log(`[MultiDomainMemoryRecall] threadId=${ threadId } status=budget-exhausted`);
        return;
      }

      try {
        const recall = options.multiDomainMemoryRecall ??
          (await import('../app/Providers/MultiDomainObservationRecallProvider')).multiDomainObservationRecallProvider;
        const abort = (meta.options as any)?.abort;
        const signal: AbortSignal | undefined = abort?.signal ?? (typeof abort?.aborted === 'boolean' ? abort : undefined);
        const query = recentUserTexts(recallState, 3).reverse().join('\n');
        const result = await recall.retrieve(query, renderedBudget, signal);
        recallMeta.multiDomainMemoryStats = {
          status: result.status,
          evidenceCount: result.memoryEvidence.length,
          renderedCharacters: result.renderedCharacters,
          renderedBudget: result.renderedBudget,
          windowedDomains: result.windowedDomains,
        };
        if (result.status !== 'ready' || !result.rendered.trim()) return;

        const combined = `${ wrapperPrefix }${ result.rendered }${ wrapperSuffix }`;
        if (measureInjectedMemoryBlocks(combined) > MEMORY_CHAR_BUDGET) {
          console.warn(`[SubconsciousMiddleware] multi-domain recall exceeded the remaining brain budget for thread ${ threadId }`);
          return;
        }
        recallMeta.brainMemoryContext = combined;
        recallMeta.brainMemoryStats = {
          ...(recallMeta.brainMemoryStats || {}),
          multiDomainCharacters: result.rendered.length,
          combinedBrainCharacters: combined.length,
        };
        perf.log(`[MultiDomainMemoryRecall] threadId=${ threadId } status=ready evidence=${ result.memoryEvidence.length } renderedChars=${ result.renderedCharacters } budget=${ result.renderedBudget } windowedDomains=${ result.windowedDomains.join(',') || 'none' }`);
      } catch (error) {
        recallMeta.multiDomainMemoryStats = { status: 'unavailable', renderedBudget, windowedDomains: [] };
        console.warn('[SubconsciousMiddleware] multi-domain memory recall failed:', error instanceof Error ? error.message : String(error));
      }
    })();
    awaitedTasks.push(timed('multi-domain-memory', 'Recalling multi-domain memory', multiDomainTask));

    // Read Files-backed Memory/MEMORY.md index in parallel without progress() chatter.
    // Remote support sessions never inject <file_memory_index> (filtered in BaseNode), so skip the read.
    recallMeta.fileMemoryIndexContext = '';
    const indexRequestBuilder = new FilesMemoryIndexRequestBuilder();
    if (indexRequestBuilder.isSupportSession(state)) {
      skipped.push('file-memory-index');
    } else {
      launched.push('file-memory-index');
      const filesMemoryIndex = options.filesMemoryIndex ?? new FilesMemoryIndexService();
      const indexReadOptions = indexRequestBuilder.build(state);
      const indexTask: Promise<void> = (async(): Promise<void> => {
        const indexStartedAt = Date.now();
        try {
          const indexContent = await filesMemoryIndex.readIndex(indexReadOptions);
          if (typeof indexContent === 'string' && indexContent.trim()) {
            recallMeta.fileMemoryIndexContext = indexContent;
          }
        } catch (error) {
          console.warn('[SubconsciousMiddleware] file memory index read failed:', error instanceof Error ? error.message : String(error));
        } finally {
          timings['file-memory-index'] = Date.now() - indexStartedAt;
          perf.log(`[SubconsciousTaskTiming] threadId=${ meta.threadId } task=file-memory-index durationMs=${ timings['file-memory-index'] }`);
        }
      })();
      awaitedTasks.push(indexTask);
    }
  }
  // R10. Team recall — lead agents (non-empty can_call) get a Team directory
  // ranked by the current situation (plus the shared "Calling your team"
  // section when their prompt lacks it), injected as <team_directory>.
  // Keyword ranking over one table read: no LLM call, bounded size. It
  // suggests; the lead agent decides.
  const teamAgentSlug = resolveAgentIdentity(state.metadata);
  if (teamAgentSlug && (!canSeeOtherAgents || conversationalistVoice)) skipped.push('team-recall');
  if (teamAgentSlug && canSeeOtherAgents && !conversationalistVoice) {
    launched.push('team-recall');
    awaitedTasks.push(timed('team-recall', 'Recalling team', runTeamRecall(recallState, teamAgentSlug, options.useCaseSuggestionQuery)));
  }

  // R12. Skill recall — installed skills (skill_definitions) whose title,
  // triggers, tags or description match the current turn, injected as
  // <installed_skills>. Keyword ranking over one table read: no LLM call.
  // It suggests; the agent decides whether to load one.
  if (options.includeObservations && analyzable && conversationalistVoice) skipped.push('skill-recall');
  if (options.includeObservations && analyzable && !conversationalistVoice) {
    launched.push('skill-recall');
    awaitedTasks.push(timed('skill-recall', 'Recalling skills', runSkillRecall(recallState, options.useCaseSuggestionQuery)));
  }

  // R11. Subagent directory — any agent with children on this thread sees each
  // child (hidden or tab), its last check-in, stalls and unprocessed results,
  // injected as <subagent_directory>. Job-table read only: no LLM call.
  if (typeof meta.threadId === 'string' && meta.threadId && (!canSeeOtherAgents || conversationalistVoice)) skipped.push('subagent-directory');
  if (typeof meta.threadId === 'string' && meta.threadId && canSeeOtherAgents && !conversationalistVoice) {
    launched.push('subagent-directory');
    awaitedTasks.push(timed('subagent-directory', 'Checking subagents', runSubagentDirectory(recallState)));
  }

  // Open question cards — single table read so the agent can spot answered or
  // outdated cards on the current turn with zero extra LLM calls.
  if (typeof meta.threadId === 'string' && meta.threadId && conversationalistVoice) skipped.push('open-questions');
  if (typeof meta.threadId === 'string' && meta.threadId && !conversationalistVoice) {
    launched.push('open-questions');
    awaitedTasks.push(timed('open-questions', 'Checking open questions', runOpenQuestions(recallState)));
  }

  console.log(`[SubconsciousMiddleware] Launched (pre-turn recalls): ${ launched.join(', ') } | messages: ${ state.messages.length }`);

  // Recall is intentionally unbounded per Jonathon's standing rule. Wait for
  // every requested recall to finish; independent tasks still run in parallel.
  const settledResults = await Promise.allSettled(awaitedTasks);
  const contextKeys = ['brainMemoryContext', 'brainMemoryStats', 'multiDomainMemoryStats', 'teamDirectoryContext', 'skillRecallContext', 'subagentDirectoryContext', 'openQuestionsContext', 'fileMemoryIndexContext'];
  for (const key of contextKeys) meta[key] = recallMeta[key];
  const failures = settledResults.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  const elapsed = Date.now() - startTime;

  if (failures.length > 0) {
    for (const f of failures) {
      console.error('[SubconsciousMiddleware] Agent failed:', (f).reason?.message || (f).reason);
    }
  }

  const failedCount = failures.length + softFailures;
  const brainRecallLen = ((state.metadata as any).brainMemoryContext || '').length;
  const fileMemoryIndexChars = ((state.metadata as any).fileMemoryIndexContext || '').length;
  console.log(`[SubconsciousMiddleware] Complete in ${ elapsed }ms | ${ settledResults.length - failedCount }/${ settledResults.length } succeeded | brainMemoryContext: ${ brainRecallLen } chars | fileMemoryIndexContext: ${ fileMemoryIndexChars } chars`);

  // Perf: total blocking prelude + per-sub-agent breakdown (which one dominates).
  const breakdown = Object.entries(timings).map(([n, ms]) => `${ n }=${ ms }ms`).join(', ');
  perf.log(`[SubconsciousTiming] threadId=${ (state.metadata as any).threadId } totalMs=${ elapsed } launched=[${ launched.join(', ') }] skipped=[${ skipped.join(', ') }] timings=[${ breakdown }] brainChars=${ brainRecallLen } fileMemoryIndexChars=${ fileMemoryIndexChars }`);
}

// ============================================================================
// SUMMARIZER
// ============================================================================

async function runSummarizer(state: BaseThreadState): Promise<any[] | null> {
  const startTime = Date.now();
  const messagesBefore = state.messages.length;

  try {
    const { graph, state: subState, threadId } = await GraphRegistry.createSummarizer(state);
    console.log(`[SubconsciousMiddleware:Summarizer] Started | threadId: ${ threadId } | messages: ${ messagesBefore }`);

    await graph.execute(subState, 'subconscious', { maxIterations: 1 });

    // Apply compressed messages if the summarizer produced them
    const compressedMessages = (subState.metadata as any).compressedMessages;
    if (compressedMessages && Array.isArray(compressedMessages)) {
      const deletedCount = (subState.metadata as any).deletedCount || 0;
      const summarizedCount = (subState.metadata as any).summarizedCount || 0;

      console.log(`[SubconsciousMiddleware:Summarizer] Produced result in ${ Date.now() - startTime }ms | deleted: ${ deletedCount }, summarized: ${ summarizedCount }, messages: ${ messagesBefore } → ${ compressedMessages.length }`);
      return compressedMessages;
    } else {
      console.log(`[SubconsciousMiddleware:Summarizer] No changes in ${ Date.now() - startTime }ms`);
    }
  } catch (error) {
    console.error(`[SubconsciousMiddleware:Summarizer] Failed in ${ Date.now() - startTime }ms:`, error instanceof Error ? error.message : error);
  }
  return null;
}

// ============================================================================
// TOOL-RESULT DIGESTER
// ============================================================================

interface DigestPlan {
  eligible:  DigestibleToolResult[];
  estTokens: number;
}

/**
 * Render a tool_result block's content as plain text for the digester.
 * Image blocks are omitted (the digester is pure text analysis) but noted,
 * so digesting a stale screenshot result reclaims its base64 payload too.
 */
function renderToolResultText(content: any): { text: string; charCount: number } {
  if (typeof content === 'string') {
    return { text: content, charCount: content.length };
  }
  if (Array.isArray(content)) {
    const charCount = JSON.stringify(content).length;
    const parts: string[] = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else if (block?.type === 'image') {
        parts.push(`[screenshot image omitted — ~${ block?.source?.data?.length ?? 0 } chars base64]`);
      } else {
        parts.push(JSON.stringify(block));
      }
    }
    return { text: parts.join('\n'), charCount };
  }
  const serialized = JSON.stringify(content) ?? '';
  return { text: serialized, charCount: serialized.length };
}

/**
 * Collect tool_result blocks that are BOTH older than the last
 * DIGEST_PROTECTED_RECENT_TURNS assistant turns AND not already digested,
 * along with their estimated token mass (the trigger signal).
 */
function collectDigestibleToolResults(state: BaseThreadState): DigestPlan {
  const messages = state.messages as any[];

  // Protection boundary: the index of the Nth-from-last assistant message.
  // Everything at or after it is "recent" and never touched.
  let assistantSeen = 0;
  let boundary = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      assistantSeen++;
      if (assistantSeen >= DIGEST_PROTECTED_RECENT_TURNS) {
        boundary = i;
        break;
      }
    }
  }
  if (boundary <= 0) {
    // Fewer than DIGEST_PROTECTED_RECENT_TURNS turns — everything is recent.
    return { eligible: [], estTokens: 0 };
  }

  const eligible: DigestibleToolResult[] = [];
  let estChars = 0;

  for (let i = 0; i < boundary; i++) {
    const msg = messages[i];
    if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;

    for (const block of msg.content) {
      if (block?.type !== 'tool_result' || !block.tool_use_id) continue;
      // Already digested — never re-digest
      if (typeof block.content === 'string' && block.content.startsWith(DIGESTED_MARKER_PREFIX)) continue;

      const { text, charCount } = renderToolResultText(block.content);
      eligible.push({
        toolUseId: block.tool_use_id,
        toolName:  msg.metadata?.toolName || 'unknown',
        charCount,
        text,
      });
      estChars += charCount;
    }
  }

  return { eligible, estTokens: estimateTokensFromChars(estChars) };
}

/**
 * Run the digester and apply its digests to the live state in ONE batch.
 *
 * Runs against a private snapshot. The completed batch is applied at the next
 * pre-turn boundary so it can never rewrite the prompt under a provider call.
 *
 * Replacements are looked up by tool_use_id over the private snapshot (not
 * via references captured at collection time), then the entire batch becomes
 * one pending prefix replacement.
 *
 * NOTE (claude-code provider): when the primary agent runs through the
 * claude-code provider with --resume, conversation history lives inside the
 * Claude Code session, not in state.messages — there, this compaction only
 * takes effect when a session is re-seeded/rehydrated (intentionally NOT
 * implemented here). It still benefits the anthropic provider path
 * immediately and shrinks the BaseNode pre-flight token budget on every
 * provider.
 */
async function runToolResultDigester(state: BaseThreadState, eligible: DigestibleToolResult[]): Promise<any[] | null> {
  const startTime = Date.now();

  try {
    const { graph, state: subState, threadId } = await GraphRegistry.createToolResultDigester(state, eligible);
    console.log(`[SubconsciousMiddleware:Digester] Started | threadId: ${ threadId } | eligible: ${ eligible.length } tool results`);

    await graph.execute(subState, 'subconscious', { maxIterations: 1 });

    const digests = (subState.metadata as any).toolResultDigests as Map<string, string> | undefined;
    if (!digests || digests.size === 0) {
      console.log(`[SubconsciousMiddleware:Digester] No digests produced in ${ Date.now() - startTime }ms`);
      return null;
    }

    // Apply in ONE batch — every digested block rewritten in the same turn
    // so the prompt cache is invalidated once, not repeatedly.
    const charCounts = new Map(eligible.map(e => [e.toolUseId, e.charCount]));
    let applied = 0;
    let savedChars = 0;

    for (const msg of state.messages as any[]) {
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;

      for (const block of msg.content) {
        if (block?.type !== 'tool_result') continue;
        const digest = digests.get(block.tool_use_id);
        if (!digest) continue;
        if (typeof block.content === 'string' && block.content.startsWith(DIGESTED_MARKER_PREFIX)) continue;

        const originalChars = charCounts.get(block.tool_use_id) ??
          (typeof block.content === 'string' ? block.content.length : JSON.stringify(block.content).length);

        // Only the tool_result content shrinks — ids/roles/structure preserved.
        block.content = `${ DIGESTED_MARKER_PREFIX } — original ~${ originalChars } chars] ${ digest }`;
        msg.metadata = { ...(msg.metadata || {}), _digestedToolResults: true };

        applied++;
        savedChars += Math.max(0, originalChars - block.content.length);
      }
    }

    console.log(`[SubconsciousMiddleware:Digester] Applied in ${ Date.now() - startTime }ms | digested: ${ applied }/${ eligible.length }, ~${ estimateTokensFromChars(savedChars) } tokens reclaimed`);
    return state.messages;
  } catch (error) {
    console.error(`[SubconsciousMiddleware:Digester] Failed in ${ Date.now() - startTime }ms:`, error instanceof Error ? error.message : error);
  }
  return null;
}

/**
 * Recent real user texts, newest first (subconscious-injected turns skipped).
 * Recall terms come from these so a short follow-up ("continue", "do it")
 * still inherits the topic of the turns before it.
 */
function recentUserTexts(state: BaseThreadState, count: number): string[] {
  const out: string[] = [];

  for (let i = state.messages.length - 1; i >= 0 && out.length < count; i--) {
    const m: any = state.messages[i];

    if (m?.role !== 'user' || m?.metadata?.source === 'subconscious') continue;
    const c = m.content;
    const text = typeof c === 'string'
      ? c
      : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n') : '';

    if (text.trim()) out.push(text.trim());
  }

  return out;
}

/** Best effort: a query failure just means no team block this turn. */
async function runTeamRecall(state: BaseThreadState, agentSlug: string, queryOverride?: UseCaseSuggestionQuery): Promise<boolean> {
  try {
    const [{ buildTeamRecallContext }, { UseCaseSuggestionQueryResolver }] = await Promise.all([
      import('../services/AgentTeamRecall'), import('../services/UseCaseSuggestionQueryClient'),
    ]);
    const { resolveAgentDepth } = await import('../tools/agents/jobRegistry');
    const query = queryOverride ?? await new UseCaseSuggestionQueryResolver().resolve();
    const meta = state.metadata as any;
    (state.metadata as any).teamDirectoryContext = await buildTeamRecallContext({
      agentSlug,
      text:  latestUserText(state.messages),
      depth: await resolveAgentDepth(meta.subAgentDepth, meta.threadId),
    }, query);
    return true;
  } catch (err) {
    console.warn('[SubconsciousMiddleware] team recall failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

/** Best effort: a suggestion query failure just means no installed-skills block this turn. */
async function runSkillRecall(state: BaseThreadState, queryOverride?: UseCaseSuggestionQuery): Promise<boolean> {
  try {
    const [{ SkillRecallService }, { UseCaseSuggestionQueryResolver }] = await Promise.all([
      import('../services/SkillRecall'), import('../services/UseCaseSuggestionQueryClient'),
    ]);
    const query = queryOverride ?? await new UseCaseSuggestionQueryResolver().resolve();
    (state.metadata as any).skillRecallContext = await new SkillRecallService(query)
      .buildContext(recentUserTexts(state, 2).join('\n'));
    return true;
  } catch (err) {
    console.warn('[SubconsciousMiddleware] skill recall failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

/** Best effort: a job read failure just means no subagent block this turn. */
async function runSubagentDirectory(state: BaseThreadState): Promise<void> {
  try {
    const { buildSubagentDirectoryContext } = await import('../services/SubagentDirectory');
    (state.metadata as any).subagentDirectoryContext = await buildSubagentDirectoryContext((state.metadata as any).threadId);
  } catch (err) {
    console.warn('[SubconsciousMiddleware] subagent directory failed:', err instanceof Error ? err.message : err);
  }
}

/** Best effort: a decision read failure just means no open-questions block this turn. */
async function runOpenQuestions(state: BaseThreadState): Promise<void> {
  try {
    const { buildOpenQuestionsContext } = await import('../services/OpenQuestionsContextBuilder');
    (state.metadata as any).openQuestionsContext = await buildOpenQuestionsContext((state.metadata as any).threadId);
  } catch (err) {
    console.warn('[SubconsciousMiddleware] open questions check failed:', err instanceof Error ? err.message : err);
  }
}
