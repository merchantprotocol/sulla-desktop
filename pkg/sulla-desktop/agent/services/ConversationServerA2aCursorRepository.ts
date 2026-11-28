// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';

export interface ConversationServerA2aThreadParticipant {
  threadRootId: string;
  registrationId: string;
  localAgentId: string;
}

export interface ConversationServerA2aCursorState {
  lastProcessedSeq: number;
  processedCloudMessageIds: string[];
  localThreadParticipants: ConversationServerA2aThreadParticipant[];
}

export interface ConversationServerA2aCursorSettings {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
}

const SETTING_PREFIX = 'conversationServersA2aCursor';
const DEFAULT_MAX_PROCESSED_IDS = 2048;
const DEFAULT_MAX_LOCAL_THREADS = 512;

/** Stores one durable Cloud sequence cursor, dedupe window, and local thread participation ledger per channel. */
export class ConversationServerA2aCursorRepository {
  constructor(
    private readonly settings: ConversationServerA2aCursorSettings = SullaSettingsModel,
    private readonly maxProcessedIds = DEFAULT_MAX_PROCESSED_IDS,
    private readonly maxLocalThreads = DEFAULT_MAX_LOCAL_THREADS,
  ) {}

  async load(serverId: string, channelId: string): Promise<ConversationServerA2aCursorState | null> {
    const raw = await this.settings.get(this.key(serverId, channelId), null);
    if (raw === null || raw === undefined) return null;
    const value = this.parse(raw, serverId, channelId);
    return this.clone(value);
  }

  async initialize(serverId: string, channelId: string, latestSeq: number): Promise<ConversationServerA2aCursorState> {
    this.assertSeq(latestSeq);
    const current = await this.load(serverId, channelId);
    if (current) return current;
    const initial: ConversationServerA2aCursorState = {
      lastProcessedSeq: latestSeq,
      processedCloudMessageIds: [],
      localThreadParticipants: [],
    };
    await this.write(serverId, channelId, initial);
    return this.clone(initial);
  }

  async advance(
    serverId: string,
    channelId: string,
    seq: number,
    cloudMessageId?: string,
  ): Promise<ConversationServerA2aCursorState> {
    this.assertSeq(seq);
    const current = await this.requireCursor(serverId, channelId);
    const ids = current.processedCloudMessageIds.filter(id => id !== cloudMessageId);
    if (cloudMessageId) ids.push(cloudMessageId);
    const next: ConversationServerA2aCursorState = {
      ...current,
      lastProcessedSeq: Math.max(current.lastProcessedSeq, seq),
      processedCloudMessageIds: ids.slice(-this.idLimit()),
    };
    await this.write(serverId, channelId, next);
    return this.clone(next);
  }

  async rememberLocalThreadParticipant(
    serverId: string,
    channelId: string,
    participant: ConversationServerA2aThreadParticipant,
  ): Promise<void> {
    if (!participant.threadRootId || !participant.registrationId || !participant.localAgentId) {
      throw new Error('A2A thread participation requires a root, registration, and local agent id');
    }
    const current = await this.requireCursor(serverId, channelId);
    const participants = current.localThreadParticipants.filter(item =>
      item.threadRootId !== participant.threadRootId || item.registrationId !== participant.registrationId,
    );
    participants.push({ ...participant });
    await this.write(serverId, channelId, {
      ...current,
      localThreadParticipants: participants.slice(-this.threadLimit()),
    });
  }

  async localThreadParticipants(
    serverId: string,
    channelId: string,
    threadRootId: string,
  ): Promise<ConversationServerA2aThreadParticipant[]> {
    const current = await this.requireCursor(serverId, channelId);
    return current.localThreadParticipants
      .filter(item => item.threadRootId === threadRootId)
      .map(item => ({ ...item }));
  }

  private async requireCursor(serverId: string, channelId: string): Promise<ConversationServerA2aCursorState> {
    const current = await this.load(serverId, channelId);
    if (!current) throw new Error('A2A cursor must be initialized before it is advanced');
    return current;
  }

  private parse(raw: unknown, serverId: string, channelId: string): ConversationServerA2aCursorState {
    let value: unknown = raw;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        throw new Error('Invalid persisted A2A cursor for server ' + serverId + ' and channel ' + channelId);
      }
    }
    if (!value || typeof value !== 'object') {
      throw new Error('Invalid persisted A2A cursor for server ' + serverId + ' and channel ' + channelId);
    }
    const candidate = value as Record<string, unknown>;
    if (!Number.isSafeInteger(candidate.lastProcessedSeq) || Number(candidate.lastProcessedSeq) < 0) {
      throw new Error('Invalid persisted A2A sequence cursor for server ' + serverId + ' and channel ' + channelId);
    }
    if (!Array.isArray(candidate.processedCloudMessageIds) || !Array.isArray(candidate.localThreadParticipants)) {
      throw new Error('Invalid persisted A2A cursor ledgers for server ' + serverId + ' and channel ' + channelId);
    }
    const ids = candidate.processedCloudMessageIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
    const participants = candidate.localThreadParticipants.filter((item): item is ConversationServerA2aThreadParticipant => {
      if (!item || typeof item !== 'object') return false;
      const row = item as Record<string, unknown>;
      return typeof row.threadRootId === 'string' && !!row.threadRootId
        && typeof row.registrationId === 'string' && !!row.registrationId
        && typeof row.localAgentId === 'string' && !!row.localAgentId;
    }).map(item => ({ threadRootId: item.threadRootId, registrationId: item.registrationId, localAgentId: item.localAgentId }));
    return {
      lastProcessedSeq: Number(candidate.lastProcessedSeq),
      processedCloudMessageIds: ids.slice(-this.idLimit()),
      localThreadParticipants: participants.slice(-this.threadLimit()),
    };
  }

  private async write(serverId: string, channelId: string, state: ConversationServerA2aCursorState): Promise<void> {
    await this.settings.set(this.key(serverId, channelId), state, 'json');
  }

  private key(serverId: string, channelId: string): string {
    if (!serverId || !channelId) throw new Error('A2A cursor requires server and channel ids');
    return SETTING_PREFIX + ':' + encodeURIComponent(serverId) + ':' + encodeURIComponent(channelId);
  }

  private assertSeq(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid A2A sequence cursor');
  }

  private idLimit(): number {
    return Math.max(1, Math.floor(this.maxProcessedIds));
  }

  private threadLimit(): number {
    return Math.max(1, Math.floor(this.maxLocalThreads));
  }

  private clone(state: ConversationServerA2aCursorState): ConversationServerA2aCursorState {
    return {
      lastProcessedSeq: state.lastProcessedSeq,
      processedCloudMessageIds: [...state.processedCloudMessageIds],
      localThreadParticipants: state.localThreadParticipants.map(item => ({ ...item })),
    };
  }
}
