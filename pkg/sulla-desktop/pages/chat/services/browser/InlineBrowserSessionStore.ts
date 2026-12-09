// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { shallowRef, type InjectionKey } from 'vue';

import { InlineBrowserChannels, type InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { ipcRenderer, type IpcRendererListener } from '@pkg/utils/ipcRenderer';

/** A deliberately narrow wrapper: browser sessions never receive route/tab activation APIs. */
export interface InlineBrowserSessionIpc {
  invoke(channel: typeof InlineBrowserChannels.list, rootThreadId: string): Promise<InlineBrowserSessionSnapshot[]>;
  invoke(channel: typeof InlineBrowserChannels.takeControl, sessionId: string): Promise<void>;
  invoke(channel: typeof InlineBrowserChannels.handBack, sessionId: string): Promise<void>;
  invoke(channel: typeof InlineBrowserChannels.close, sessionId: string): Promise<void>;
  invoke(channel: typeof InlineBrowserChannels.openInTab, sessionId: string): Promise<{ tabId: string }>;
  invoke(channel: typeof InlineBrowserChannels.setPlacement, sessionId: string, placement: 'chat' | 'pane'): Promise<void>;
  on(channel: typeof InlineBrowserChannels.sessionUpdated, listener: IpcRendererListener<typeof InlineBrowserChannels.sessionUpdated>): unknown;
  removeListener(channel: typeof InlineBrowserChannels.sessionUpdated, listener: IpcRendererListener<typeof InlineBrowserChannels.sessionUpdated>): unknown;
}

/** Keeps the renderer's authoritative browser snapshots partitioned by root chat. */
export class InlineBrowserSessionStore {
  readonly snapshotsByThread = shallowRef<ReadonlyMap<string, readonly InlineBrowserSessionSnapshot[]>>(new Map());

  private activeRootThreadId: string | null = null;
  private readonly listRevisions = new Map<string, number>();
  private readonly broadcastRevisions = new Map<string, number>();
  private readonly sessionBroadcastRevisions = new Map<string, Map<string, number>>();
  private readonly onSessionUpdated: IpcRendererListener<typeof InlineBrowserChannels.sessionUpdated>;

  constructor(private readonly ipc: InlineBrowserSessionIpc) {
    this.onSessionUpdated = (_event, snapshot) => this.applySnapshot(snapshot);
    this.ipc.on(InlineBrowserChannels.sessionUpdated, this.onSessionUpdated);
  }

  /** Load one chat's sessions; newer broadcasts always win over a slow list response. */
  async load(rootThreadId: string): Promise<void> {
    this.activeRootThreadId = rootThreadId;
    const revision = (this.listRevisions.get(rootThreadId) ?? 0) + 1;
    this.listRevisions.set(rootThreadId, revision);
    const broadcastRevisionAtStart = this.broadcastRevisions.get(rootThreadId) ?? 0;
    this.sessionBroadcastRevisions.set(rootThreadId, new Map());

    try {
      const snapshots = await this.ipc.invoke(InlineBrowserChannels.list, rootThreadId);
      if (this.activeRootThreadId !== rootThreadId || revision !== (this.listRevisions.get(rootThreadId) ?? 0)) return;
      const merged = new Map(snapshots.map(snapshot => [snapshot.sessionId, snapshot]));
      const currentById = new Map(this.forThread(rootThreadId).map(snapshot => [snapshot.sessionId, snapshot]));
      for (const [sessionId, lastBroadcast] of this.sessionBroadcastRevisions.get(rootThreadId) ?? []) {
        if (lastBroadcast <= broadcastRevisionAtStart) continue;
        const broadcast = currentById.get(sessionId);
        if (broadcast) merged.set(sessionId, broadcast);
      }
      this.replaceThreadSnapshots(rootThreadId, [...merged.values()]);
    } catch {
      // Keep the last broadcast/list view visible if a transient refresh fails.
    } finally {
      if (revision === (this.listRevisions.get(rootThreadId) ?? 0)) this.sessionBroadcastRevisions.delete(rootThreadId);
    }
  }

  forThread(rootThreadId: string): readonly InlineBrowserSessionSnapshot[] {
    return this.snapshotsByThread.value.get(rootThreadId) ?? [];
  }

  takeControl(sessionId: string): Promise<void> {
    return this.ipc.invoke(InlineBrowserChannels.takeControl, sessionId);
  }

  handBack(sessionId: string): Promise<void> {
    return this.ipc.invoke(InlineBrowserChannels.handBack, sessionId);
  }

  close(sessionId: string): Promise<void> {
    return this.ipc.invoke(InlineBrowserChannels.close, sessionId);
  }

  openInTab(sessionId: string): Promise<{ tabId: string }> {
    // This call intentionally does not receive or invoke a router/tab activator.
    return this.ipc.invoke(InlineBrowserChannels.openInTab, sessionId);
  }

  setPlacement(sessionId: string, placement: 'chat' | 'pane'): Promise<void> {
    return this.ipc.invoke(InlineBrowserChannels.setPlacement, sessionId, placement);
  }

  dispose(): void {
    this.activeRootThreadId = null;
    this.ipc.removeListener(InlineBrowserChannels.sessionUpdated, this.onSessionUpdated);
  }

  private applySnapshot(snapshot: InlineBrowserSessionSnapshot): void {
    if (!snapshot.rootThreadId || !snapshot.sessionId) return;
    const revision = (this.broadcastRevisions.get(snapshot.rootThreadId) ?? 0) + 1;
    this.broadcastRevisions.set(snapshot.rootThreadId, revision);
    this.sessionBroadcastRevisions.get(snapshot.rootThreadId)?.set(snapshot.sessionId, revision);
    const current = this.snapshotsByThread.value.get(snapshot.rootThreadId) ?? [];
    const next = current.filter(session => session.sessionId !== snapshot.sessionId);
    next.push(snapshot);
    this.replaceThreadSnapshots(snapshot.rootThreadId, next);
  }

  private replaceThreadSnapshots(rootThreadId: string, snapshots: readonly InlineBrowserSessionSnapshot[]): void {
    const next = new Map(this.snapshotsByThread.value);
    next.set(rootThreadId, [...snapshots].filter(snapshot => snapshot.rootThreadId === rootThreadId)
      .sort((left, right) => left.createdAt - right.createdAt || left.sessionId.localeCompare(right.sessionId)));
    this.snapshotsByThread.value = next;
  }
}

/** Transcript descendants can share the chat's one store instance. */
export const INLINE_BROWSER_SESSION_STORE_KEY: InjectionKey<InlineBrowserSessionStore> = Symbol('inline-browser-session-store');

/** Use the shared, typed renderer IPC wrapper for this view's only side effects. */
export function createInlineBrowserSessionStore(): InlineBrowserSessionStore {
  return new InlineBrowserSessionStore(ipcRenderer);
}
