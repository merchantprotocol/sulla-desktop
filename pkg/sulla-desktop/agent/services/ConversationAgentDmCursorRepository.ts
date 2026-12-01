// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { A2A_DM_LEDGER_SERVER_ID } from '../../shared/conversationServerA2a';
import { ConversationServerA2aCursorRepository, type ConversationServerA2aCursorSettings } from './ConversationServerA2aCursorRepository';

const BASELINE_KEY = 'conversationAgentDmCursorBaseline';
const GONE_PREFIX = 'conversationAgentDmGone';

/**
 * Per-DM sequence cursors (`conversationServersA2aCursor:agent-dm:<dmId>`).
 *
 * A channel listener starts an unseen channel at its latest sequence (no history replay).
 * A DM is different: it is created by its first message, so starting a new DM at its latest
 * sequence would drop that message. The first DM listing on this device records every existing
 * DM at its latest sequence (the baseline); any DM first seen after that starts at 0.
 */
export class ConversationAgentDmCursorRepository {
  private readonly cursors: ConversationServerA2aCursorRepository;

  constructor(private readonly settings: ConversationServerA2aCursorSettings = SullaSettingsModel) {
    this.cursors = new ConversationServerA2aCursorRepository(settings);
  }

  /** Records the baseline once; idempotent and safe to call on every listing. */
  async primeBaseline(dms: ReadonlyArray<{ dmId: string; latestSeq: number }>): Promise<void> {
    if (await this.hasBaseline()) return;
    for (const dm of dms) await this.cursors.initialize(A2A_DM_LEDGER_SERVER_ID, dm.dmId, dm.latestSeq);
    await this.settings.set(BASELINE_KEY, true, 'boolean');
  }

  async load(serverId: string, dmId: string): Promise<number | null> {
    this.assertScope(serverId);
    const cursor = await this.cursors.load(serverId, dmId);
    if (cursor !== null) return cursor;
    return await this.hasBaseline() ? 0 : null;
  }

  async initialize(serverId: string, dmId: string, latestSeq: number): Promise<number> {
    this.assertScope(serverId);
    return this.cursors.initialize(serverId, dmId, latestSeq);
  }

  /** Called only after the message at `seq` was durably enqueued, deduped or recorded as skipped. */
  async advance(serverId: string, dmId: string, seq: number): Promise<number> {
    this.assertScope(serverId);
    if (await this.cursors.load(serverId, dmId) === null) await this.cursors.initialize(serverId, dmId, 0);
    return this.cursors.advance(serverId, dmId, seq);
  }

  /** Tombstones a DM Cloud answered 404 for (an owner left its org/server): it is never caught up again. */
  async markGone(dmId: string): Promise<void> {
    await this.settings.set(this.goneKey(dmId), true, 'boolean');
  }

  async isGone(dmId: string): Promise<boolean> {
    const value = await this.settings.get(this.goneKey(dmId), false);
    return value === true || value === 'true';
  }

  private goneKey(dmId: string): string {
    if (!dmId) throw new Error('Agent DM tombstone requires a DM id');
    return `${ GONE_PREFIX }:${ encodeURIComponent(dmId) }`;
  }

  private async hasBaseline(): Promise<boolean> {
    const value = await this.settings.get(BASELINE_KEY, false);
    return value === true || value === 'true';
  }

  private assertScope(serverId: string): void {
    if (serverId !== A2A_DM_LEDGER_SERVER_ID) throw new Error('Agent DM cursors only accept the agent DM scope');
  }
}
