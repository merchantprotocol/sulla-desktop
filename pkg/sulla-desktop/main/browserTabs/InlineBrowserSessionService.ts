// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { GuestBridge } from './GuestBridge';
import { InlineBrowserOwnerWindowResolver } from './InlineBrowserOwnerWindowResolver';
import type { TabCaller } from './TabCaller';
import { tabRegistry } from './TabRegistry';
import { decisionService } from '@pkg/agent/services/DecisionService';
import type { DecisionService } from '@pkg/agent/services/DecisionService';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { InlineBrowserSessionSnapshot, InlineBrowserStatus } from '@pkg/shared/inlineBrowser';
import type { InlineBrowserHumanInputSink, InlineBrowserViewSource } from './InlineBrowserPorts';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { getWindow } from '@pkg/window';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

export const HUMAN_CLOSED_BROWSER_MESSAGE = 'The human closed the browser card.';

export interface InlineBrowserSessionRecord {
  snapshot: InlineBrowserSessionSnapshot;
  assetId: string;
}

export interface InlineBrowserSessionViewPort extends InlineBrowserViewSource {
  /** Resolve the window already hosting the root chat without activating it. */
  ownerWindowForThread(rootThreadId: string): Promise<BrowserWindow | null>;
  createView(sessionId: string, url: string, ownerWindow: BrowserWindow | null): WebContentsView;
  destroyView(sessionId: string): void;
  getWebContents(sessionId: string): WebContents | null;
  createBridge(sessionId: string): GuestBridge | null;
  ownerWindow(sessionId: string): BrowserWindow | null;
  currentOwnerWindowForThread?(rootThreadId: string): BrowserWindow | null;
  rehomeView?(sessionId: string, ownerWindow: BrowserWindow): boolean;
  setHumanControl?(sessionId: string, controlled: boolean): void;
  resetHumanInput?(sessionId: string): void;
}

export interface InlineBrowserDecisionPort {
  requestQuestion: DecisionService['requestQuestion'];
  dismiss?(id: string, conversationId: string): Promise<{ settled: boolean }>;
  subscribe?(listener: (record: DecisionRecord) => void): () => void;
}

export type InlineBrowserCloseReason = 'human' | 'agent' | 'window_closed' | 'renderer_gone' | 'run_ended';

export interface InlineBrowserJobLifecyclePort {
  subscribe(listener: (job: { jobId: string; status: string; tasks: Array<{ status?: string; finishedAt?: number; returnedAt?: number } | null> }) => void): () => void;
}

/** Lazily observes delegated-job settlement without coupling service startup to the agent provider graph. */
class AgentJobInlineBrowserLifecycle implements InlineBrowserJobLifecyclePort {
  subscribe(listener: (job: { jobId: string; status: string; tasks: Array<{ status?: string; finishedAt?: number; returnedAt?: number } | null> }) => void): () => void {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void import('@pkg/agent/app/Providers/AgentJobServiceProvider').then(({ agentJobProvider }) => {
      if (disposed) return;
      unsubscribe = agentJobProvider.states.onJobChange((_previous, next) => listener(next));
    }).catch(() => undefined);
    return () => { disposed = true; unsubscribe?.() };
  }
}

interface SessionState extends InlineBrowserSessionRecord {
  ownerKey: string;
  assetKey: string;
  channel: string;
  ownerWindowId: number | null;
  ownerWindowRef: BrowserWindow | null;
  closedMessageDelivered?: boolean;
  failedUrl?: string;
  openInTabId?: string;
  needsYouDecisionId?: string;
}

export interface InlineBrowserSessionUpdateListener {
  (snapshot: InlineBrowserSessionSnapshot): void;
}

/** Public contract consumed by browser tools, placement IPC and session IPC. */
export interface InlineBrowserSessionServicePort extends InlineBrowserViewSource, InlineBrowserHumanInputSink {
  onUpdated(listener: InlineBrowserSessionUpdateListener): () => void;
  snapshot(sessionId: string): InlineBrowserSessionSnapshot | null;
  openOrNavigate(input: { caller: TabCaller; assetId: string; url: string; title?: string }): Promise<InlineBrowserSessionRecord>;
  findForCaller(caller: TabCaller, assetId?: string): InlineBrowserSessionRecord | null;
  listForCaller(caller: TabCaller): Promise<InlineBrowserSessionRecord[]>;
  listForThread(rootThreadId: string): InlineBrowserSessionSnapshot[];
  bridgeForCaller(caller: TabCaller, assetId?: string): Promise<{ bridge: GuestBridge; sessionId: string; assetId: string } | { error: string }>;
  getWebContents(sessionId: string): WebContents | null;
  closeForCaller(caller: TabCaller, assetId?: string): Promise<{ closed: boolean; response: string }>;
  close(sessionId: string, reason?: boolean | InlineBrowserCloseReason): boolean;
  takeControl(sessionId: string): boolean;
  handBack(sessionId: string): boolean;
  needsHuman(caller: TabCaller, reason: string, assetId?: string): Promise<{ success: boolean; message: string }>;
  openInTab(sessionId: string): Promise<{ tabId: string } | null>;
  setPlacement(sessionId: string, placement: 'chat' | 'pane'): boolean;
  runAction<T>(sessionId: string, description: string, operation: () => Promise<T>): Promise<T>;
  waitForAgent(sessionId: string): Promise<boolean>;
}

/** Owns the agent's browser sessions, their lifecycle and the human/agent hand-off. */
export class InlineBrowserSessionService implements InlineBrowserSessionServicePort {
  private readonly sessions = new Map<string, SessionState>();
  private readonly sessionByOwnerAndAsset = new Map<string, string>();
  private readonly handBackWaiters = new Map<string, Set<(open: boolean) => void>>();
  private readonly ownerRefreshInFlight = new Set<string>();
  private readonly rehomingSessions = new Set<string>();
  private readonly emitter = new EventEmitter();
  private readonly stopDecisionListener: () => void;
  private readonly stopJobListener: () => void;

  constructor(
    private readonly views: InlineBrowserSessionViewPort,
    private readonly decisions: InlineBrowserDecisionPort = decisionService,
    private readonly now: () => number = Date.now,
    private readonly createId: () => string = randomUUID,
    lifecycle: InlineBrowserJobLifecyclePort = new AgentJobInlineBrowserLifecycle(),
  ) {
    this.stopDecisionListener = decisions.subscribe?.(decision => this.onDecisionChanged(decision)) ?? (() => undefined);
    this.stopJobListener = lifecycle.subscribe(job => this.closeFinishedJobSessions(job));
  }

  dispose(): void {
    this.stopDecisionListener();
    this.stopJobListener();
  }

  /** The placement layer reads a session's native surface through this port. */
  getView(sessionId: string): WebContentsView | null {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return null;
    return this.views.getView(sessionId);
  }

  ownerWindowId(sessionId: string): number | null {
    this.refreshOwnerWindow(sessionId);
    return this.sessions.get(sessionId)?.ownerWindowId ?? null;
  }

  ownerWindow(sessionId: string): BrowserWindow | null {
    this.refreshOwnerWindow(sessionId);
    return this.sessions.get(sessionId)?.ownerWindowRef ?? null;
  }

  snapshot(sessionId: string): InlineBrowserSessionSnapshot | null {
    const record = this.sessions.get(sessionId);
    return record ? { ...record.snapshot } : null;
  }

  onUpdated(listener: InlineBrowserSessionUpdateListener): () => void {
    this.emitter.on('updated', listener);
    return () => this.emitter.off('updated', listener);
  }

  /** Open a separate inline session for each owner+asset; closed sessions get a new id on reopen. */
  async openOrNavigate(input: {
    caller: TabCaller;
    assetId: string;
    url: string;
    title?: string;
  }): Promise<InlineBrowserSessionRecord> {
    const key = this.assetKey(input.caller, input.assetId);
    const previousId = this.sessionByOwnerAndAsset.get(key);
    const previous = previousId ? this.sessions.get(previousId) : undefined;
    if (previous && previous.snapshot.status !== 'closed') {
      this.refreshOwnerWindow(previous.snapshot.sessionId);
      if (!await this.waitForAgent(previous.snapshot.sessionId)) throw new Error(this.closedSessionMessage(previous));
      if (this.isClosed(previous)) throw new Error(this.closedSessionMessage(previous));
      const changed = previous.snapshot.url !== input.url;
      previous.snapshot.url = input.url;
      previous.snapshot.title = input.title ?? previous.snapshot.title;
      previous.snapshot.lastAction = `Opened ${ this.siteName(input.url) }`;
      previous.snapshot.lastActionAt = this.now();
      previous.snapshot.status = changed ? 'loading' : 'acting';
      previous.snapshot.errorMessage = undefined;
      previous.snapshot.needsYouReason = undefined;
      previous.failedUrl = undefined;
      previous.needsYouDecisionId = undefined;
      this.publish(previous);
      try {
        this.views.createView(previous.snapshot.sessionId, input.url, previous.ownerWindowRef);
      } catch (error) {
        this.setError(previous, (error as Error).message);
        throw error;
      }
      if (!changed) this.setStatus(previous, 'idle');
      return this.publicRecord(previous);
    }

    const sessionId = `inline-${ this.createId() }`;
    const now = this.now();
    const snapshot: InlineBrowserSessionSnapshot = {
      sessionId,
      rootThreadId: input.caller.rootThreadId,
      executionThreadId: input.caller.executionThreadId,
      agentId: input.caller.agentId,
      ...(input.caller.jobId ? { jobId: input.caller.jobId } : {}),
      ...(input.caller.taskIndex !== undefined ? { taskIndex: input.caller.taskIndex } : {}),
      url: input.url,
      title: input.title ?? input.url,
      lastAction: `Opened ${ this.siteName(input.url) }`,
      lastActionAt: now,
      status: 'loading',
      placement: 'chat',
      createdAt: now,
    };
    const record: SessionState = {
      snapshot,
      assetId: input.assetId,
      ownerKey: this.ownerKey(input.caller),
      assetKey: key,
      channel: input.caller.channel || 'sulla-desktop',
      ownerWindowId: null,
      ownerWindowRef: null,
    };
    this.sessions.set(sessionId, record);
    this.sessionByOwnerAndAsset.set(key, sessionId);
    try {
      const ownerWindow = await this.views.ownerWindowForThread(input.caller.rootThreadId);
      const view = this.views.createView(sessionId, input.url, ownerWindow);
      record.ownerWindowId = this.views.ownerWindowId(sessionId);
      record.ownerWindowRef = this.views.ownerWindow(sessionId);
      this.attachPageListeners(record, view.webContents);
    } catch (error) {
      this.setError(record, (error as Error).message);
      throw error;
    }
    this.publish(record);
    return this.publicRecord(record);
  }

  /** Find the caller's session by the public asset id, native session id, URL, or title. */
  findForCaller(caller: TabCaller, assetId?: string): InlineBrowserSessionRecord | null {
    const ownerKey = this.ownerKey(caller);
    const accessible = [...this.sessions.values()]
      .filter(record => record.ownerKey === ownerKey && !(record.snapshot.status === 'closed' && record.closedMessageDelivered))
      .sort((left, right) => right.snapshot.createdAt - left.snapshot.createdAt ||
        Number(this.sessionByOwnerAndAsset.get(right.assetKey) === right.snapshot.sessionId) -
        Number(this.sessionByOwnerAndAsset.get(left.assetKey) === left.snapshot.sessionId));
    if (!assetId?.trim()) return accessible[0] ? this.publicRecord(accessible[0]) : null;
    const query = assetId.trim().toLowerCase();
    const exact = accessible.find(record => record.snapshot.sessionId.toLowerCase() === query || record.assetId.toLowerCase() === query);
    if (exact) return this.publicRecord(exact);
    const fuzzy = accessible.find(record => record.snapshot.url.toLowerCase().includes(query) || record.snapshot.title.toLowerCase().includes(query));
    return fuzzy ? this.publicRecord(fuzzy) : null;
  }

  /** List only the sessions owned by this exact agent execution. */
  async listForCaller(caller: TabCaller): Promise<InlineBrowserSessionRecord[]> {
    const records = [...this.sessions.values()].filter(record => record.ownerKey === this.ownerKey(caller))
      .sort((left, right) => left.snapshot.createdAt - right.snapshot.createdAt);
    const openRecords = records.filter(record => record.snapshot.status !== 'closed');
    const ready = await Promise.all(openRecords.map(record => this.waitForAgent(record.snapshot.sessionId)));
    if (ready.some(open => !open) || openRecords.some(record => record.snapshot.status === 'closed')) {
      const closed = openRecords.find(record => record.snapshot.status === 'closed');
      throw new Error(this.closedSessionMessage(closed));
    }
    return records.map(record => this.publicRecord(record));
  }

  /** List the chat's sessions for the owning renderer. IPC applies the window custody check. */
  listForThread(rootThreadId: string): InlineBrowserSessionSnapshot[] {
    return [...this.sessions.values()]
      .filter(record => record.snapshot.rootThreadId === rootThreadId)
      .sort((left, right) => left.snapshot.createdAt - right.snapshot.createdAt)
      .map(record => ({ ...record.snapshot }));
  }

  async bridgeForCaller(caller: TabCaller, assetId?: string): Promise<{
    bridge: GuestBridge;
    sessionId: string;
    assetId: string;
  } | { error: string }> {
    const found = this.findForCaller(caller, assetId);
    if (!found) return { error: 'No inline browser session is available to this caller. Open one with browser/tab.' };
    if (!await this.waitForAgent(found.snapshot.sessionId)) return { error: this.closedSessionMessage(this.sessions.get(found.snapshot.sessionId)) };
    const record = this.sessions.get(found.snapshot.sessionId);
    if (!record || record.snapshot.status === 'closed') return { error: this.closedSessionMessage(record) };
    const bridge = this.views.createBridge(found.snapshot.sessionId);
    if (!bridge) return { error: 'The inline browser view is unavailable. Reopen it if needed.' };
    return { bridge, sessionId: found.snapshot.sessionId, assetId: found.assetId };
  }

  getWebContents(sessionId: string): WebContents | null {
    const record = this.sessions.get(sessionId);
    return !record || record.snapshot.status === 'closed' ? null : this.views.getWebContents(sessionId);
  }

  async closeForCaller(caller: TabCaller, assetId?: string): Promise<{ closed: boolean; response: string }> {
    const found = this.findForCaller(caller, assetId);
    if (!found) return { closed: false, response: assetId ? `Browser session "${ assetId }" not found.` : 'No inline browser session is available.' };
    if (!await this.waitForAgent(found.snapshot.sessionId)) return { closed: false, response: this.closedSessionMessage(this.sessions.get(found.snapshot.sessionId)) };
    if (!this.close(found.snapshot.sessionId, false)) return { closed: false, response: this.closedSessionMessage(this.sessions.get(found.snapshot.sessionId)) };
    return { closed: true, response: `Closed browser session "${ found.assetId }".` };
  }

  /** Close button path: close the native view and wake any agent parked on human control. */
  close(sessionId: string, reason: boolean | InlineBrowserCloseReason = 'human'): boolean {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return false;
    const closeReason = typeof reason === 'boolean' ? (reason ? 'human' : 'agent') : reason;
    record.snapshot.status = 'closed';
    record.snapshot.lastAction = closeReason === 'human' ? 'Closed by you'
      : closeReason === 'agent' ? 'Closed by agent'
        : closeReason === 'window_closed' ? 'Window closed'
          : closeReason === 'renderer_gone' ? 'Renderer closed' : 'Run ended';
    record.snapshot.lastActionAt = this.now();
    record.snapshot.needsYouReason = undefined;
    record.snapshot.errorMessage = undefined;
    this.dismissNeedsYouDecision(record);
    this.views.setHumanControl?.(sessionId, false);
    this.publish(record);
    this.releaseWaiters(sessionId, false);
    this.views.destroyView(sessionId);
    return true;
  }

  takeControl(sessionId: string): boolean {
    const changed = this.setStatusById(sessionId, 'human_control');
    if (changed) this.views.setHumanControl?.(sessionId, true);
    return changed;
  }

  handBack(sessionId: string): boolean {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return false;
    record.snapshot.needsYouReason = undefined;
    this.dismissNeedsYouDecision(record);
    record.snapshot.errorMessage = undefined;
    record.snapshot.status = 'idle';
    this.publish(record);
    this.views.setHumanControl?.(sessionId, false);
    this.views.resetHumanInput?.(sessionId);
    this.releaseWaiters(sessionId, true);
    return true;
  }

  /** Human click/key input pauses the next agent tool call until hand-back. */
  onHumanInput(sessionId: string): void {
    this.takeControl(sessionId);
  }

  async needsHuman(caller: TabCaller, reason: string, assetId?: string): Promise<{ success: boolean; message: string }> {
    const found = this.findForCaller(caller, assetId);
    if (!found) return { success: false, message: 'No inline browser session is available to this caller.' };
    const record = this.sessions.get(found.snapshot.sessionId)!;
    if (record.snapshot.status === 'closed') return { success: false, message: this.closedSessionMessage(record) };
    const normalizedReason = reason.trim().slice(0, 800);
    if (!normalizedReason) return { success: false, message: 'A reason is required when asking the human to take over the browser.' };
    if (record.snapshot.status === 'needs_you' && record.snapshot.needsYouReason === normalizedReason && record.needsYouDecisionId) {
      return { success: true, message: `The human task is already waiting (request ${ record.needsYouDecisionId }).` };
    }
    if (!await this.waitForAgent(record.snapshot.sessionId)) return { success: false, message: this.closedSessionMessage(record) };
    if (this.isClosed(record)) return { success: false, message: this.closedSessionMessage(record) };
    record.snapshot.status = 'needs_you';
    record.snapshot.needsYouReason = normalizedReason;
    record.snapshot.lastAction = 'Needs your help';
    record.snapshot.lastActionAt = this.now();
    record.needsYouDecisionId = undefined;
    this.publish(record);
    try {
      const { record: decision } = await this.decisions.requestQuestion({
        title: 'Browser needs you',
        conversationId: record.snapshot.rootThreadId,
        channel: record.channel,
        questions: [{ question: normalizedReason, header: 'Browser login', task: true, options: [{ label: 'Done' }] }],
        payload: { inlineBrowserSessionId: record.snapshot.sessionId, inlineBrowserReason: normalizedReason },
      }, undefined, { reuseOpenQuestion: false, parkAsker: false });
      if (record.snapshot.status === 'needs_you') record.needsYouDecisionId = decision.id;
      else if (this.decisions.dismiss) void this.decisions.dismiss(decision.id, record.snapshot.rootThreadId).catch(() => undefined);
      return { success: true, message: `The human task is saved for this chat (request ${ decision.id }). The browser card is waiting for hand-back.` };
    } catch (error) {
      record.snapshot.status = 'error';
      record.snapshot.needsYouReason = undefined;
      record.snapshot.errorMessage = `Could not create the human task: ${ (error as Error).message }`;
      this.publish(record);
      return { success: false, message: record.snapshot.errorMessage };
    }
  }

  async openInTab(sessionId: string): Promise<{ tabId: string } | null> {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return null;
    if (record.openInTabId && tabRegistry.get(record.openInTabId)) return { tabId: record.openInTabId };
    const tabId = `inline_tab_${ this.createId() }`;
    const ownerWindow = this.views.ownerWindow(sessionId);
    tabRegistry.open({
      assetId: tabId,
      url: record.snapshot.url,
      title: record.snapshot.title,
      origin: 'user',
      ownerWindow: ownerWindow ?? undefined,
      active: false,
    });
    record.openInTabId = tabId;
    record.snapshot.placement = 'tab';
    this.publish(record);
    return { tabId };
  }

  setPlacement(sessionId: string, placement: 'chat' | 'pane'): boolean {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return false;
    record.snapshot.placement = placement;
    this.publish(record);
    return true;
  }

  async runAction<T>(sessionId: string, description: string, operation: () => Promise<T>): Promise<T> {
    if (!await this.waitForAgent(sessionId)) throw new Error(this.closedSessionMessage(this.sessions.get(sessionId)));
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') throw new Error(this.closedSessionMessage(record));
    const previousStatus = record.snapshot.status;
    record.snapshot.lastAction = description;
    record.snapshot.lastActionAt = this.now();
    record.snapshot.status = 'acting';
    this.publish(record);
    try {
      const result = await operation();
      if (record.snapshot.status === 'acting') {
        record.snapshot.errorMessage = undefined;
        this.setStatus(record, previousStatus === 'error' ? 'idle' : previousStatus);
      }
      return result;
    } catch (error) {
      if (record.snapshot.status === 'acting') this.setStatus(record, previousStatus);
      throw error;
    }
  }

  /** Wait indefinitely during human-control or needs-you; close resolves rather than crashing a worker. */
  waitForAgent(sessionId: string): Promise<boolean> {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return Promise.resolve(false);
    if (!this.isHumanWaiting(record.snapshot.status)) return Promise.resolve(true);
    return new Promise(resolve => {
      const waiters = this.handBackWaiters.get(sessionId) ?? new Set<(open: boolean) => void>();
      waiters.add(resolve);
      this.handBackWaiters.set(sessionId, waiters);
    });
  }

  private attachPageListeners(record: SessionState, wc: WebContents): void {
    const updatePage = (): void => {
      if (record.snapshot.status === 'closed') return;
      const url = wc.getURL();
      const title = wc.getTitle();
      if (url) record.snapshot.url = url;
      if (title) record.snapshot.title = title;
      this.publish(record);
    };
    wc.on('did-start-loading', () => {
      const loadingErrorPage = !!record.failedUrl && wc.getURL() !== record.failedUrl;
      if (!loadingErrorPage && !this.isHumanWaiting(record.snapshot.status) && record.snapshot.status !== 'closed') {
        this.setStatus(record, 'loading');
      }
      updatePage();
    });
    wc.on('did-finish-load', () => {
      updatePage();
      if (record.failedUrl && wc.getURL() !== record.failedUrl) return;
      if (!this.isHumanWaiting(record.snapshot.status) && record.snapshot.status !== 'closed') {
        record.failedUrl = undefined;
        record.snapshot.errorMessage = undefined;
        this.setStatus(record, 'idle');
      }
    });
    wc.on('did-stop-loading', () => {
      updatePage();
      if (!this.isHumanWaiting(record.snapshot.status) && record.snapshot.status === 'loading') this.setStatus(record, 'idle');
    });
    wc.on('did-navigate', updatePage);
    wc.on('did-navigate-in-page', updatePage);
    wc.on('page-title-updated', updatePage);
    wc.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || record.snapshot.status === 'closed') return;
      record.failedUrl = _validatedURL;
      this.setError(record, `${ errorDescription || 'Page load failed' } (${ errorCode })`);
    });
    wc.on('render-process-gone', (_event, details) => {
      if (record.snapshot.status !== 'closed') this.setError(record, `Page renderer stopped: ${ details?.reason || 'unknown reason' }`);
    });
    wc.once('destroyed', () => {
      if (record.snapshot.status !== 'closed') {
        this.close(record.snapshot.sessionId, record.ownerWindowRef?.isDestroyed() ? 'window_closed' : 'renderer_gone');
      }
    });
  }

  private setStatusById(sessionId: string, status: InlineBrowserStatus): boolean {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return false;
    this.setStatus(record, status);
    return true;
  }

  private setStatus(record: SessionState, status: InlineBrowserStatus): void {
    if (record.snapshot.status === 'closed') return;
    record.snapshot.status = status;
    this.publish(record);
  }

  private setError(record: SessionState, message: string): void {
    if (record.snapshot.status === 'closed') return;
    record.snapshot.status = 'error';
    record.snapshot.errorMessage = message;
    this.publish(record);
  }

  private publish(record: SessionState): void {
    this.emitter.emit('updated', { ...record.snapshot });
  }

  private onDecisionChanged(decision: DecisionRecord): void {
    if (decision.status !== 'answered') return;
    const sessionId = decision.payload?.inlineBrowserSessionId;
    if (typeof sessionId === 'string') this.handBack(sessionId);
  }

  private dismissNeedsYouDecision(record: SessionState): void {
    const decisionId = record.needsYouDecisionId;
    record.needsYouDecisionId = undefined;
    if (!decisionId || !this.decisions.dismiss) return;
    void this.decisions.dismiss(decisionId, record.snapshot.rootThreadId).catch(() => undefined);
  }

  private refreshOwnerWindow(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record || record.snapshot.status === 'closed') return;
    const current = this.views.currentOwnerWindowForThread?.(record.snapshot.rootThreadId);
    if (current && !current.isDestroyed()) {
      this.rehomeToWindow(record, current);
      return;
    }
    // A session can be created before its chat tab is mounted, in which case
    // the initial resolver selects the main-agent fallback. Re-run the
    // history-backed lookup on later owner reads so that late-mounted chats
    // can claim their inline view without a renderer restart.
    if (this.ownerRefreshInFlight.has(sessionId)) return;
    this.ownerRefreshInFlight.add(sessionId);
    void this.views.ownerWindowForThread(record.snapshot.rootThreadId)
      .then(owner => { if (owner) this.rehomeToWindow(record, owner) })
      .catch(() => undefined)
      .finally(() => this.ownerRefreshInFlight.delete(sessionId));
  }

  private rehomeToWindow(record: SessionState, owner: BrowserWindow): void {
    const sessionId = record.snapshot.sessionId;
    if (this.sessions.get(sessionId) !== record || record.snapshot.status === 'closed' ||
        owner.isDestroyed() || owner.id === record.ownerWindowId || this.rehomingSessions.has(sessionId)) return;

    this.rehomingSessions.add(sessionId);
    const previousOwnerWindowRef = record.ownerWindowRef;
    const previousOwnerWindowId = record.ownerWindowId;
    // InlineSurfaceManager.setBounds reads ownerWindowId through this service.
    // Record the destination before moving so its detach path cannot re-enter
    // with the stale owner, and roll the optimistic assignment back on failure.
    record.ownerWindowRef = owner;
    record.ownerWindowId = owner.id;
    try {
      if (!this.views.rehomeView?.(sessionId, owner)) {
        record.ownerWindowRef = previousOwnerWindowRef;
        record.ownerWindowId = previousOwnerWindowId;
      }
    } catch (error) {
      record.ownerWindowRef = previousOwnerWindowRef;
      record.ownerWindowId = previousOwnerWindowId;
      throw error;
    } finally {
      this.rehomingSessions.delete(sessionId);
    }
  }

  private closeFinishedJobSessions(job: { jobId: string; status: string; tasks: Array<{ status?: string; finishedAt?: number; returnedAt?: number } | null> }): void {
    const jobEnded = ['completed', 'failed', 'stopped'].includes(job.status);
    const terminalTasks = new Set(['completed', 'error', 'failed', 'stopped', 'lost', 'cancelled']);
    for (const record of [...this.sessions.values()]) {
      if (record.snapshot.jobId !== job.jobId) continue;
      const task = record.snapshot.taskIndex === undefined ? undefined : job.tasks[record.snapshot.taskIndex];
      // A blocked task can still be waiting on its human. It is terminal only
      // after the runner returned or the task has a finish timestamp.
      const taskEnded = !!task && (terminalTasks.has(task.status ?? '') ||
        (task.status === 'blocked' && (task.returnedAt !== undefined || task.finishedAt !== undefined)));
      if (jobEnded || taskEnded) {
        this.close(record.snapshot.sessionId, 'run_ended');
        this.removeClosedRecord(record);
      }
    }
  }

  private removeClosedRecord(record: SessionState): void {
    this.sessions.delete(record.snapshot.sessionId);
    if (this.sessionByOwnerAndAsset.get(record.assetKey) === record.snapshot.sessionId) this.sessionByOwnerAndAsset.delete(record.assetKey);
  }

  private closedSessionMessage(record: SessionState | undefined): string {
    if (record?.snapshot.status === 'closed' && !record.closedMessageDelivered) {
      record.closedMessageDelivered = true;
      return HUMAN_CLOSED_BROWSER_MESSAGE;
    }
    return 'No inline browser session is available to this caller. Open one with browser/tab.';
  }

  private releaseWaiters(sessionId: string, open: boolean): void {
    const waiters = this.handBackWaiters.get(sessionId);
    if (!waiters) return;
    this.handBackWaiters.delete(sessionId);
    for (const resolve of waiters) resolve(open);
  }

  private isClosed(record: { snapshot: InlineBrowserSessionSnapshot }): boolean {
    return record.snapshot.status === 'closed';
  }

  private isHumanWaiting(status: InlineBrowserStatus): boolean {
    return status === 'human_control' || status === 'needs_you';
  }

  private ownerKey(caller: TabCaller): string {
    const graphOwner = caller.owner ? `${ caller.owner.kind}:${ caller.owner.sessionId }` : 'thread';
    const anonymousCall = caller.anonymous ? caller.key : '';
    return [caller.rootThreadId, caller.executionThreadId, caller.agentId, caller.jobId ?? '', caller.taskIndex ?? '', graphOwner, anonymousCall].join('|');
  }

  private assetKey(caller: TabCaller, assetId: string): string {
    return `${ this.ownerKey(caller) }|${ assetId }`;
  }

  private siteName(url: string): string {
    try { return new URL(url).hostname.replace(/^www\./, '') || 'page' } catch { return 'page' }
  }

  private publicRecord(record: SessionState): InlineBrowserSessionRecord {
    return { snapshot: { ...record.snapshot }, assetId: record.assetId };
  }
}

type BrowserTabManagerPort = {
  createView(tabId: string, url: string, bounds: Electron.Rectangle, ownerWindow?: BrowserWindow | null): void;
  getView(tabId: string): WebContentsView | null;
  destroyView(tabId: string): void;
  moveViewToWindow(tabId: string, ownerWindow: BrowserWindow, options?: { focus?: boolean }): boolean;
  setInlineSurfaceBounds(sessionId: string, rect: import('@pkg/shared/inlineBrowser').InlineBrowserRect, visible: boolean): boolean;
  setInlineSessionHumanControl(sessionId: string, controlled: boolean): void;
  getWebContents(tabId: string): WebContents | null;
  getOwnerWindow(tabId: string): BrowserWindow | null;
  agentScreenshots: import('./AgentScreenshotCapture').AgentScreenshotCapture;
  beginTabCapture(tabId: string, wc: WebContents, once?: import('./AgentViewportPolicy').AgentViewport): import('./AgentScreenshotCapture').CapturePlacement;
  resetInlineSurfaceHumanInput(sessionId: string): void;
};

/** Adapter keeps view creation and capture attached to the existing browser manager's shared session. */
class BrowserTabInlineSessionViewPort implements InlineBrowserSessionViewPort {
  private readonly owners = new InlineBrowserOwnerWindowResolver(
    { chatTabHosts: () => InternalTabViewManager.getInstance().chatTabHosts() },
    { getByIds: ids => ConversationHistoryModel.getByIds(ids) },
    contents => InternalTabViewManager.getInstance().resolveOwner(contents),
    () => getWindow('main-agent'),
  );

  private manager(): BrowserTabManagerPort {
    return BrowserTabViewManager.getInstance() as unknown as BrowserTabManagerPort;
  }

  ownerWindowForThread(rootThreadId: string): Promise<BrowserWindow | null> {
    return this.owners.resolve(rootThreadId);
  }

  currentOwnerWindowForThread(rootThreadId: string): BrowserWindow | null {
    return this.owners.currentWindow(rootThreadId);
  }

  createView(sessionId: string, url: string, ownerWindow: BrowserWindow | null): WebContentsView {
    const manager = this.manager();
    manager.createView(sessionId, url, { x: 0, y: 0, width: 0, height: 0 }, ownerWindow);
    const view = manager.getView(sessionId);
    if (!view) throw new Error('The browser view manager did not create the inline session view.');
    return view;
  }

  destroyView(sessionId: string): void { this.manager().destroyView(sessionId); }
  getView(sessionId: string): WebContentsView | null { return this.manager().getView(sessionId); }
  getWebContents(sessionId: string): WebContents | null { return this.manager().getWebContents(sessionId); }
  ownerWindow(sessionId: string): BrowserWindow | null { return this.manager().getOwnerWindow(sessionId); }
  ownerWindowId(sessionId: string): number | null { return this.ownerWindow(sessionId)?.id ?? null; }
  rehomeView(sessionId: string, ownerWindow: BrowserWindow): boolean {
    const manager = this.manager();
    manager.setInlineSurfaceBounds(sessionId, { x: 0, y: 0, width: 0, height: 0 }, false);
    return manager.moveViewToWindow(sessionId, ownerWindow);
  }
  setHumanControl(sessionId: string, controlled: boolean): void { this.manager().setInlineSessionHumanControl(sessionId, controlled); }
  resetHumanInput(sessionId: string): void { this.manager().resetInlineSurfaceHumanInput(sessionId); }

  createBridge(sessionId: string): GuestBridge | null {
    const manager = this.manager();
    const wc = manager.getWebContents(sessionId);
    if (!wc) return null;
    return new GuestBridge(wc, sessionId, manager.agentScreenshots,
      once => manager.beginTabCapture(sessionId, wc, once));
  }
}

export const inlineBrowserSessionService: InlineBrowserSessionServicePort = new InlineBrowserSessionService(new BrowserTabInlineSessionViewPort());
