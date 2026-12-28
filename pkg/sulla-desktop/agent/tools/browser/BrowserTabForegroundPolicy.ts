// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// BrowserTabForegroundPolicy.ts — Background-by-default for agent browser tabs, opt-in foreground.

import {
  AgentForegroundTabLeaseRegistry,
  type AgentForegroundTabLease,
} from '@pkg/agent/services/AgentForegroundTabLease';
import {
  BrowserTabIdleReaperRegistry,
  type BrowserTabIdleReaper,
} from '@pkg/agent/services/BrowserTabIdleReaper';
import type { TabCaller } from '@pkg/main/browserTabs/TabCaller';

/** Opens a session as a real, focused Desktop browser tab. */
export interface BrowserTabForegroundOpener {
  openInTab(sessionId: string): Promise<{ tabId: string } | null>;
}

export type BrowserTabForegroundOutcome =
  | { kind: 'background' }
  | { kind: 'granted'; tabId: string | null; renewed: boolean; message: string }
  | { kind: 'refused'; message: string };

/**
 * Decides where an agent `browser/tab` upsert lands.
 *
 * - Default: the inline browser card in the caller's chat. It never activates
 *   a Desktop tab. A direct chat's card is what the human is looking at, so it
 *   is never idle-closed; a sub-agent job's card is invisible to the human and
 *   is handed to the idle reaper.
 * - `foreground: { reason }` (or `foregroundReason`) asks the fleet-wide lease
 *   for the one agent foreground tab. On grant the session also opens as a
 *   focused Desktop tab. On refusal the call still succeeds in the background
 *   and the response says why.
 * - `active: true` with no reason is a foreground request with no reason:
 *   refused, background, explained.
 */
export class BrowserTabForegroundPolicy {
  constructor(
    private readonly opener: BrowserTabForegroundOpener,
    private readonly leases: () => AgentForegroundTabLease = () => AgentForegroundTabLeaseRegistry.get(),
    private readonly reaper: () => BrowserTabIdleReaper = () => BrowserTabIdleReaperRegistry.get(),
  ) {}

  /** The lease holder for a caller: its delegated job, else its execution thread. */
  holderId(caller: TabCaller): string {
    return caller.jobId || caller.executionThreadId || caller.key;
  }

  /** The reason the model gave, or null when it did not ask for foreground at all. */
  requestedReason(input: Record<string, unknown>): string | null {
    const foreground = input.foreground;
    if (foreground && typeof foreground === 'object') {
      return String((foreground as { reason?: unknown }).reason ?? '');
    }
    if (typeof foreground === 'string') return foreground;
    if (typeof input.foregroundReason === 'string') return input.foregroundReason;
    if (input.active === true || input.foreground === true) return '';
    return null;
  }

  /** Apply the policy after the inline session is open. Never throws for a refusal. */
  async apply(input: Record<string, unknown>, caller: TabCaller, assetId: string, sessionId: string): Promise<BrowserTabForegroundOutcome> {
    const reason = this.requestedReason(input);
    if (reason === null) {
      this.trackBackground(caller, sessionId);
      return { kind: 'background' };
    }

    const holderId = this.holderId(caller);
    const leases = this.leases();
    const held = leases.active();
    const renewed = !!held && held.holderId === holderId && held.tabId === assetId;
    const decision = leases.request({ holderId, tabId: assetId, reason });
    if (!decision.granted) {
      this.trackBackground(caller, sessionId);
      return { kind: 'refused', message: decision.message };
    }

    // The human is watching a foreground tab: it is theirs now, never idle-closed.
    this.reaper().untrack(sessionId);
    if (renewed) {
      return { kind: 'granted', tabId: null, renewed: true, message: 'Foreground lease renewed; the Desktop tab is already open.' };
    }
    const opened = await this.opener.openInTab(sessionId);
    if (!opened) {
      leases.release(assetId);
      this.trackBackground(caller, sessionId);
      return { kind: 'refused', message: 'Foreground was granted but the Desktop tab could not be opened. The session stays in the background.' };
    }
    return { kind: 'granted', tabId: opened.tabId, renewed: false, message: `Foreground granted (reason logged: ${ decision.lease.reason }). Opened as the active Desktop tab. Release it with action=remove when done.` };
  }

  /** The agent removed the tab: free the foreground slot and stop its idle clock. */
  released(assetId: string, sessionId?: string): void {
    this.leases().release(assetId);
    if (sessionId) this.reaper().untrack(sessionId);
  }

  /** Only sub-agent jobs' sessions are invisible to the human; a direct chat's card stays. */
  private trackBackground(caller: TabCaller, sessionId: string): void {
    if (caller.jobId) this.reaper().track(sessionId, true, 'inline');
    else this.reaper().touch(sessionId);
  }
}
