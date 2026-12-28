// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentForegroundTabLease, ForegroundLeaseClock } from '@pkg/agent/services/AgentForegroundTabLease';
import { SystemForegroundLeaseClock } from '@pkg/agent/services/AgentForegroundTabLease';
import type { DesktopTabActionReply, DesktopTabListReply, DesktopTabSnapshot } from '@pkg/shared/DesktopTabCommands';

import { DesktopTabAccessPolicy } from './DesktopTabAccessPolicy';
import { DesktopTabAuditLog } from './DesktopTabAuditLog';
import type { DesktopTabContentReader, DesktopTabReadResult } from './DesktopTabContentReader';
import { DesktopTabFocusMemory, type DesktopTabFocusRecord } from './DesktopTabFocusMemory';

export interface DesktopTabStripPort {
  list(): Promise<DesktopTabListReply>;
  focus(tabId: string): Promise<DesktopTabActionReply>;
  close(tabId: string): Promise<DesktopTabActionReply>;
}

/** Closes an agent browser tab at its source of truth (main's TabRegistry). */
export interface DesktopAgentBrowserTabCloser {
  close(assetId: string): boolean;
}

export interface DesktopTabListResult {
  tabs:                DesktopTabSnapshot[];
  activeTabId:         string | null;
  /** The human's tab remembered before the first agent focus; null when no agent has focused a tab. */
  previousActiveTabId: string | null;
  /** The tab an agent currently holds the foreground lease for, if any. */
  agentForeground:     { tabId: string; holderId: string; reason: string } | null;
}

export type DesktopTabOutcome<T = Record<string, unknown>> =
  | ({ ok: true; message: string } & T)
  | { ok: false; refusal?: string; message: string };

/**
 * The desktop tab tools' logic: list, focus (through the fleet-wide
 * foreground lease), restore the human's tab, close agent tabs, and read a
 * tab without switching to it. The renderer owns the tab strip; this service
 * decides what an agent may do and asks the renderer to do it.
 */
export class DesktopTabService {
  /** Matches AgentForegroundTabLease's minimum reason length. */
  private static readonly MIN_FOCUS_REASON_LENGTH = 8;

  constructor(
    private readonly strip: DesktopTabStripPort,
    private readonly lease: Pick<AgentForegroundTabLease, 'request' | 'release' | 'releaseHolder' | 'active'>,
    private readonly reader: Pick<DesktopTabContentReader, 'read'>,
    private readonly browserCloser: DesktopAgentBrowserTabCloser,
    private readonly memory: DesktopTabFocusMemory = new DesktopTabFocusMemory(),
    private readonly policy: DesktopTabAccessPolicy = new DesktopTabAccessPolicy(),
    private readonly audit: DesktopTabAuditLog = new DesktopTabAuditLog(),
    private readonly clock: ForegroundLeaseClock = new SystemForegroundLeaseClock(),
  ) {}

  async list(callerId: string): Promise<DesktopTabListResult> {
    const { tabs, activeTabId } = await this.strip.list();
    const held = this.lease.active();
    this.audit.record({ action: 'list', callerId, outcome: 'ok', detail: { count: tabs.length } });
    return {
      tabs,
      activeTabId,
      previousActiveTabId: this.memory.current()?.humanTabId ?? null,
      agentForeground:     held ? { tabId: held.tabId, holderId: held.holderId, reason: held.reason } : null,
    };
  }

  async focus(callerId: string, tabId: string, reason: string): Promise<DesktopTabOutcome<{ previousActiveTabId: string | null }>> {
    const { tabs, activeTabId } = await this.strip.list();
    const tab = tabs.find(candidate => candidate.id === tabId);
    if (!tab) return this.refuse('focus', callerId, tabId, reason, 'not_found', `Tab ${ tabId } is not open. Call list_tabs for current ids.`);

    // Validate before touching any state: a bad reason must never cost the caller its current slot.
    if (String(reason ?? '').trim().length < DesktopTabService.MIN_FOCUS_REASON_LENGTH) {
      return this.refuse('focus', callerId, tabId, reason, 'reason_required', `Focusing a tab needs an explicit reason (at least ${ DesktopTabService.MIN_FOCUS_REASON_LENGTH } characters). The tab was not focused.`);
    }

    // A holder moving the front to another of its tabs gives up its previous slot first.
    const held = this.lease.active();
    const switched = held && held.holderId === callerId && held.tabId !== tabId ? held : null;
    if (switched) this.lease.release(switched.tabId);
    const decision = this.lease.request({ holderId: callerId, tabId, reason });
    if (!decision.granted) {
      this.restoreSwitchedLease(switched);
      return this.refuse('focus', callerId, tabId, reason, decision.refusal, decision.message.replace('The tab opens in the background instead.', 'The tab was not focused.'));
    }

    let reply: DesktopTabActionReply;
    try {
      reply = await this.strip.focus(tabId);
    } catch (error) {
      reply = { ok: false, error: `Sulla Desktop could not focus the tab: ${ error instanceof Error ? error.message : String(error) }` };
    }
    if (!reply.ok) {
      // Roll back: free the new slot, give back the old one, and leave focus memory untouched.
      this.lease.release(tabId);
      this.restoreSwitchedLease(switched);
      return this.refuse('focus', callerId, tabId, reason, 'renderer', reply.error || 'Sulla Desktop could not focus the tab.');
    }

    // Only a focus that really happened is remembered.
    // The human switched tabs since the last agent focus: their new tab is the one to restore.
    const prior = this.memory.current();
    if (prior && activeTabId !== prior.agentTabId) this.memory.clear();
    const record = this.memory.noteAgentFocus(activeTabId, callerId, tabId, this.clock.now());
    this.audit.record({ action: 'focus', callerId, tabId, reason, outcome: 'focused', detail: { previousActiveTabId: record.humanTabId } });
    return {
      ok:                  true,
      previousActiveTabId: record.humanTabId,
      message:             `Focused "${ tab.title || tab.id }". Call restore_active_tab when you are done so the human gets their tab (${ record.humanTabId ?? 'none' }) back.`,
    };
  }

  async restore(callerId: string): Promise<DesktopTabOutcome<{ restoredTabId: string | null }>> {
    const record = this.memory.current();
    const held = this.lease.active();
    if (!record) {
      this.lease.releaseHolder(callerId);
      this.audit.record({ action: 'restore', callerId, outcome: 'nothing_to_restore' });
      return { ok: true, restoredTabId: null, message: 'No agent has focused a tab, so there is nothing to restore. Your foreground lease (if any) is released.' };
    }
    if (record.holderId !== callerId && held && held.holderId !== callerId) {
      return this.refuse('restore', callerId, undefined, undefined, 'not_holder', `Another agent (${ held.holderId }) holds the foreground tab; only it can restore the human's tab.`);
    }
    return this.restoreRecord(callerId, record);
  }

  async close(callerId: string, tabId: string): Promise<DesktopTabOutcome> {
    const { tabs } = await this.strip.list();
    const tab = tabs.find(candidate => candidate.id === tabId);
    if (!tab) return this.refuse('close', callerId, tabId, undefined, 'not_found', `Tab ${ tabId } is not open.`);
    const allowed = this.policy.canClose(tab);
    if (!allowed.value) return this.refuse('close', callerId, tabId, undefined, 'human_tab', allowed.reason ?? 'Refused.');

    const closed = tab.kind === 'browser'
      ? this.browserCloser.close(tabId)
      : (await this.strip.close(tabId)).ok;
    if (!closed) return this.refuse('close', callerId, tabId, undefined, 'renderer', `"${ tab.title || tab.id }" stayed open.`);
    this.lease.release(tabId);
    // S1 chat-tab foreground leases are keyed by contractId (jobId or jobId#taskIndex), not renderer tabId.
    // Exact match only: closing job-1#0 must never free sibling task job-1#1's slot.
    const leaseKey = tab.agentContractId || tab.agentJobId;
    if (leaseKey) this.lease.release(leaseKey);
    this.memory.forgetTab(tabId);
    this.audit.record({ action: 'close', callerId, tabId, outcome: 'closed', detail: { kind: tab.kind, agentJobId: tab.agentJobId } });
    return { ok: true, message: `Closed "${ tab.title || tab.id }".` };
  }

  async read(callerId: string, tabId: string, screenshot: boolean): Promise<DesktopTabOutcome<{ tab: DesktopTabSnapshot; activeTabId: string | null; read: DesktopTabReadResult }>> {
    const { tabs, activeTabId } = await this.strip.list();
    const tab = tabs.find(candidate => candidate.id === tabId);
    if (!tab) return this.refuse('read', callerId, tabId, undefined, 'not_found', `Tab ${ tabId } is not open. Call list_tabs for current ids.`);
    const scope = this.policy.readScope(tab);
    const read = await this.reader.read(tab, scope.value, screenshot, scope.reason);
    this.audit.record({ action: 'read', callerId, tabId, outcome: read.textStatus, detail: { scope: scope.value, capture: read.capture, kind: tab.kind, active: tab.active } });
    return { ok: true, tab, activeTabId, read, message: `Read "${ tab.title || tab.id }" without switching tabs.` };
  }

  private async restoreRecord(callerId: string, record: DesktopTabFocusRecord): Promise<DesktopTabOutcome<{ restoredTabId: string | null }>> {
    const { tabs, activeTabId } = await this.strip.list();
    this.memory.clear();
    this.lease.release(record.agentTabId);
    this.lease.releaseHolder(callerId);
    const humanTab = record.humanTabId ? tabs.find(tab => tab.id === record.humanTabId) : undefined;
    if (!humanTab) {
      this.audit.record({ action: 'restore', callerId, tabId: record.humanTabId ?? undefined, outcome: 'human_tab_gone' });
      return { ok: true, restoredTabId: null, message: 'The human\'s earlier tab is no longer open, so nothing was switched. The foreground lease is released.' };
    }
    if (activeTabId !== record.agentTabId) {
      // The human moved on by themselves; never yank their screen back.
      this.audit.record({ action: 'restore', callerId, tabId: humanTab.id, outcome: 'human_moved_on', detail: { activeTabId } });
      return { ok: true, restoredTabId: null, message: 'The human already switched tabs themselves, so their screen was left alone. The foreground lease is released.' };
    }
    const reply = await this.strip.focus(humanTab.id);
    this.audit.record({ action: 'restore', callerId, tabId: humanTab.id, outcome: reply.ok ? 'restored' : 'failed' });
    if (!reply.ok) return { ok: false, refusal: 'renderer', message: reply.error || 'Sulla Desktop could not switch back to the human\'s tab.' };
    return { ok: true, restoredTabId: humanTab.id, message: `Restored the human's tab "${ humanTab.title || humanTab.id }". The foreground lease is released.` };
  }

  /** Give a switching holder back the slot it released when the switch failed. */
  private restoreSwitchedLease(switched: { holderId: string; tabId: string; reason: string } | null): void {
    if (switched) this.lease.request({ holderId: switched.holderId, tabId: switched.tabId, reason: switched.reason });
  }

  private refuse(action: 'focus' | 'restore' | 'close' | 'read', callerId: string, tabId: string | undefined, reason: string | undefined, refusal: string, message: string): { ok: false; refusal: string; message: string } {
    this.audit.record({ action, callerId, tabId, reason, outcome: `refused:${ refusal }` });
    return { ok: false, refusal, message };
  }
}
