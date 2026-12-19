// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Artifact } from './Artifact';
import type { Attachment } from './Attachment';
import type { PopoverState } from './Command';
import type { Message } from './Message';
import type { QueuedMessage } from './QueuedMessage';
import type { RunState } from './RunState';
import type { VoiceState } from './VoiceState';
import type { ThreadId, ArtifactId } from '../types/chat';
import type { ChatHeartbeatConfig } from '@pkg/shared/chatHeartbeat';
import type { ThreadSettingsPatch } from './LiveThreadEdits';

export interface ModelDescriptor {
  id:   string;
  name: string;
  tier: 'hosted' | 'local';
  ctx:  string;     // "1M ctx" | "200K ctx"
}

export type ConnectionState = 'online' | 'degraded' | 'offline';

export interface ModalState {
  which: 'model' | 'shortcuts' | 'search' | 'tokens' | null;
}

/**
 * Aggregate token and cost metrics for the current thread/session.
 * Mirrored from the backend's AgentPersonaService state via the adapter.
 */
export interface TokenUsage {
  totalTokens:      number;
  promptTokens:     number;
  completionTokens: number;
  inputCost:        number;   // USD
  outputCost:       number;   // USD
  totalCost:        number;   // USD
  responseCount:    number;
  avgResponseMs:    number;
  tokensPerSecond:  number;
}

export const emptyTokenUsage = (): TokenUsage => ({
  totalTokens:      0,
  promptTokens:     0,
  completionTokens: 0,
  inputCost:        0,
  outputCost:       0,
  totalCost:        0,
  responseCount:    0,
  avgResponseMs:    0,
  tokensPerSecond:  0,
});

export interface SidebarState {
  historyOpen: boolean;
}

/**
 * A full, serializable snapshot of a single chat thread.
 *
 * The controller's state is a reactive wrapper around this; calling
 * `controller.serialize()` returns a ThreadState; `ChatController.hydrate(state)`
 * constructs a fresh controller bound to that state.
 *
 * Persistence happens at this granularity. Live mutations happen through the
 * controller so the reactive view layer can respond.
 */
export interface RemoteThreadBinding {
  accountId: string;
  workspaceId: string;
  threadId: string;
  deviceId: string;
  name: string;
  cursor?: string;
  removedFromCache?: string[];
  /** Committed on the host but not yet observed in the Cloud cursor. */
  unconfirmedMessageIds?: string[];
  pending?: { id: string; text: string };
}

export interface RemoteDiscoveredThread {
  binding: RemoteThreadBinding;
  updatedAt: number;
}

export interface Thread {
  id:               ThreadId;
  title:            string;
  createdAt:        number;
  updatedAt:        number;
  messages:         Message[];
  /** Metadata about the backend conversation/thread (for resumption) */
  backendThreadId?: string;
  /** Chat-local inference selection. Never written to global model settings. */
  agentId?:         string | null;
  providerId?:      string | null;
  effort?:          string | null;
  runLocation?: 'vm' | 'container';
  remote?: RemoteThreadBinding;
  /** Latest non-prose AGENT_CONTINUE STATUS_REPORT shown in the pinned live status strip. */
  statusReport?: string | null;
}

/** The full saveable state of a live chat session. */
export interface ThreadState {
  thread:           Thread;
  runState:         RunState;
  queue:            QueuedMessage[];
  staged:           Attachment[];
  voice:            VoiceState;
  artifacts:        Artifact[];
  activeArtifactId: ArtifactId | null;
  popover:          PopoverState;
  modals:           ModalState;
  sidebar:          SidebarState;
  connection:       ConnectionState;
  model:            ModelDescriptor;
  /** Legacy browser input only; never used as scheduling authority. */
  heartbeat?:       ChatHeartbeatConfig;
  /**
   * Write provenance only: this snapshot came from a tail-only browser-cache view, so it does
   * not know the full history. The store must not delete, renumber or overwrite rows from it.
   */
  partialHistory?:  boolean;
  /**
   * Write provenance only: the chat has not read this thread's stored copy yet, so its settings
   * are placeholders. The store keeps its stored state, writes over it only the fields the live
   * chat deliberately set meanwhile, and merges collections by id (see LiveThreadStateMerge).
   */
  settingsPatch?:   ThreadSettingsPatch;
}
