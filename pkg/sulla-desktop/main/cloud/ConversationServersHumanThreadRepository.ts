// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '../../agent/database/models/SullaSettingsModel';
import type { ConversationServerA2aCursorSettings } from '../../agent/services/ConversationServerA2aCursorRepository';

/** One thread a local agent was handed a human message in; the only kind of thread it may answer a human in. */
export interface ConversationServersHumanReplyGrant {
  threadRootId: string;
  localAgentId: string;
  registrationId: string;
}

interface HumanThreadState {
  grants: ConversationServersHumanReplyGrant[];
  /** Thread roots a registration authored (rootId → registrationId), so a human reply there reaches that agent. */
  agentRoots: Array<{ threadRootId: string; registrationId: string }>;
  /** Thread roots a person authored; agent rows in them are display-only. */
  humanRoots: string[];
  /** Roots whose author is neither a person nor a dispatchable agent; every reply stays display-only. */
  nonDispatchingRoots: string[];
}

const PREFIX = 'conversationServersHumanThreads';
const DEFAULT_MAX_ENTRIES = 512;

/**
 * Persists, per Cloud channel or agent DM, what the human-message path must remember across restarts:
 * reply grants (agent may answer only in a thread it was delivered), agent-authored roots,
 * human-authored roots, and non-dispatching roots. Each list is a bounded most-recent window.
 */
export class ConversationServersHumanThreadRepository {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly settings: ConversationServerA2aCursorSettings = SullaSettingsModel,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
  ) {}

  async grant(serverId: string, channelId: string, grant: ConversationServersHumanReplyGrant): Promise<void> {
    await this.update(serverId, channelId, state => {
      state.grants = [
        ...state.grants.filter(item => !(item.threadRootId === grant.threadRootId && item.localAgentId === grant.localAgentId)),
        { ...grant },
      ];
    });
  }

  /** The registration the agent was granted for this thread, or null when it was never delivered there. */
  async grantFor(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<ConversationServersHumanReplyGrant | null> {
    const state = await this.load(serverId, channelId);
    return state.grants.find(item => item.threadRootId === threadRootId && item.localAgentId === localAgentId) ?? null;
  }

  async rememberAgentRoot(serverId: string, channelId: string, threadRootId: string, registrationId: string): Promise<void> {
    if ((await this.agentRootAuthor(serverId, channelId, threadRootId)) === registrationId) return;
    await this.update(serverId, channelId, state => {
      state.agentRoots = [...state.agentRoots.filter(item => item.threadRootId !== threadRootId), { threadRootId, registrationId }];
    });
  }

  async agentRootAuthor(serverId: string, channelId: string, threadRootId: string): Promise<string | null> {
    const state = await this.load(serverId, channelId);
    return state.agentRoots.find(item => item.threadRootId === threadRootId)?.registrationId ?? null;
  }

  async rememberHumanRoot(serverId: string, channelId: string, threadRootId: string): Promise<void> {
    if (await this.isHumanRoot(serverId, channelId, threadRootId)) return;
    await this.update(serverId, channelId, state => {
      state.humanRoots = [...state.humanRoots.filter(item => item !== threadRootId), threadRootId];
    });
  }

  async isHumanRoot(serverId: string, channelId: string, threadRootId: string): Promise<boolean> {
    return (await this.load(serverId, channelId)).humanRoots.includes(threadRootId);
  }

  /** Remember a root as display-only, returning true only when it was newly recorded. */
  async rememberNonDispatchingRoot(serverId: string, channelId: string, threadRootId: string): Promise<boolean> {
    return this.update(serverId, channelId, state => {
      if (state.nonDispatchingRoots.includes(threadRootId)) return false;
      state.nonDispatchingRoots = [...state.nonDispatchingRoots, threadRootId];
      return true;
    });
  }

  async isNonDispatchingRoot(serverId: string, channelId: string, threadRootId: string): Promise<boolean> {
    return (await this.load(serverId, channelId)).nonDispatchingRoots.includes(threadRootId);
  }

  private async update<T>(serverId: string, channelId: string, change: (state: HumanThreadState) => T): Promise<T> {
    const key = this.key(serverId, channelId);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.then(async() => {
      const state = await this.load(serverId, channelId);
      const result = change(state);
      const limit = Math.max(1, Math.floor(this.maxEntries));
      await this.settings.set(key, {
        grants: state.grants.slice(-limit),
        agentRoots: state.agentRoots.slice(-limit),
        humanRoots: state.humanRoots.slice(-limit),
        nonDispatchingRoots: state.nonDispatchingRoots.slice(-limit),
      }, 'json');
      return result;
    });
    const settled = next.catch(() => undefined);
    this.locks.set(key, settled);
    try { return await next } finally {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    }
  }

  private async load(serverId: string, channelId: string): Promise<HumanThreadState> {
    let raw = await this.settings.get(this.key(serverId, channelId), null);
    if (raw === null || raw === undefined) return { grants: [], agentRoots: [], humanRoots: [], nonDispatchingRoots: [] };
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw) } catch { throw new Error('Invalid persisted human thread state') }
    }
    const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const text = (item: unknown): item is string => typeof item === 'string' && item.length > 0 && item.length <= 256;
    const grants = Array.isArray(value.grants) ? value.grants.filter((item): item is ConversationServersHumanReplyGrant => {
      const grant = item as Record<string, unknown> | null;
      return !!grant && text(grant.threadRootId) && text(grant.localAgentId) && text(grant.registrationId);
    }) : [];
    const agentRoots = Array.isArray(value.agentRoots) ? value.agentRoots.filter((item): item is { threadRootId: string; registrationId: string } => {
      const root = item as Record<string, unknown> | null;
      return !!root && text(root.threadRootId) && text(root.registrationId);
    }) : [];
    const humanRoots = Array.isArray(value.humanRoots) ? value.humanRoots.filter(text) : [];
    const nonDispatchingRoots = Array.isArray(value.nonDispatchingRoots) ? value.nonDispatchingRoots.filter(text) : [];
    return { grants, agentRoots, humanRoots, nonDispatchingRoots };
  }

  private key(serverId: string, channelId: string): string {
    if (!serverId || !channelId) throw new Error('Human thread state requires server and channel ids');
    return `${ PREFIX }:${ encodeURIComponent(serverId) }:${ encodeURIComponent(channelId) }`;
  }
}
