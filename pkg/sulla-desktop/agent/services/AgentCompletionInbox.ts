// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { agentCompletionProvider, COMPLETION_RESULT_LIMIT } from '../app/Providers/AgentCompletionServiceProvider';
import { AgentCompletionInboxService } from '../app/Services/AgentCompletionInboxService';
import { HeartbeatCompletionInbox } from '../app/Services/HeartbeatCompletionInbox';
import { CompletionFormatter } from '../app/Services/CompletionFormatter';
import { CompletionIdleDispatcher } from '../app/Services/CompletionIdleDispatcher';

export { COMPLETION_RESULT_LIMIT };
export type { AgentTerminalNotice, PendingCompletion } from '../app/Services/AgentCompletionInboxService';
export type { HeartbeatChannelMessageEntry, HeartbeatCompletionEntry, HeartbeatInboxEntry } from '../app/Services/HeartbeatCompletionInbox';
export { HeartbeatCompletionInbox };

/** Backwards-compatible constructable inbox with instance-owned state. */
export class CompletionInboxStore extends AgentCompletionInboxService {
  constructor() {
    super(new CompletionIdleDispatcher(), new CompletionFormatter(COMPLETION_RESULT_LIMIT));
  }
}

export { CompletionInboxStore as AgentCompletionInbox };
export const completionInboxStore = {
  enqueue: (...args: Parameters<AgentCompletionInboxService['enqueue']>) => agentCompletionProvider.inbox.enqueue(...args),
  registerStallValidator: (...args: Parameters<AgentCompletionInboxService['registerStallValidator']>) =>
    agentCompletionProvider.inbox.registerStallValidator(...args),
  currentEntries: (...args: Parameters<AgentCompletionInboxService['currentEntries']>) =>
    agentCompletionProvider.inbox.currentEntries(...args),
  hasPendingForThread: (...args: Parameters<AgentCompletionInboxService['hasPendingForThread']>) =>
    agentCompletionProvider.inbox.hasPendingForThread(...args),
  acknowledge: (...args: Parameters<AgentCompletionInboxService['acknowledge']>) => agentCompletionProvider.inbox.acknowledge(...args),
};

/** Stable leased inbox for a Heartbeat cycle; callers peek then ack after cycle completion. */
export const heartbeatCompletionInbox = agentCompletionProvider.heartbeatInbox;

export const registerCompletionIdleDispatcher = (...args: Parameters<typeof agentCompletionProvider.inbox.registerIdleDispatcher>) =>
  agentCompletionProvider.registerIdleDispatcher(...args);
export const enqueueAgentCompletion = (...args: Parameters<typeof agentCompletionProvider.inbox.enqueue>) =>
  agentCompletionProvider.inbox.enqueue(...args);
export const enqueueAgentCompletionQuietly = (...args: Parameters<typeof agentCompletionProvider.inbox.enqueueQuietly>) =>
  agentCompletionProvider.inbox.enqueueQuietly(...args);
export const notifyAgentCompletionsReady = (...args: Parameters<typeof agentCompletionProvider.inbox.notifyReady>) =>
  agentCompletionProvider.inbox.notifyReady(...args);
export const setCompletionInboxStopped = (...args: Parameters<typeof agentCompletionProvider.inbox.setStopped>) =>
  agentCompletionProvider.inbox.setStopped(...args);
export const requeueAgentCompletion = (...args: Parameters<typeof agentCompletionProvider.inbox.requeue>) =>
  agentCompletionProvider.inbox.requeue(...args);
export const requeueAgentCompletionAfterFailure = (...args: Parameters<typeof agentCompletionProvider.inbox.requeueAfterFailure>) =>
  agentCompletionProvider.inbox.requeueAfterFailure(...args);
export const requeueAgentCompletionQuietly = (...args: Parameters<typeof agentCompletionProvider.inbox.requeueQuietly>) =>
  agentCompletionProvider.inbox.requeueQuietly(...args);
export const releaseAgentCompletionClaim = (...args: Parameters<typeof agentCompletionProvider.inbox.releaseClaim>) =>
  agentCompletionProvider.inbox.releaseClaim(...args);
export const takeAgentCompletions = (...args: Parameters<typeof agentCompletionProvider.inbox.take>) =>
  agentCompletionProvider.inbox.take(...args);
export const hasQueuedAgentCompletions = (...args: Parameters<typeof agentCompletionProvider.inbox.hasQueued>) =>
  agentCompletionProvider.inbox.hasQueued(...args);
export const formatCompletionBatch = (...args: Parameters<typeof agentCompletionProvider.inbox.format>) =>
  agentCompletionProvider.inbox.format(...args);
export const clearCompletionInboxes = () => agentCompletionProvider.dispose();
