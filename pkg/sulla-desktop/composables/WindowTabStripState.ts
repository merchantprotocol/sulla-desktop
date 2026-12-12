// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { reactive, type InjectionKey } from 'vue';

import { isChatTabActivitySnapshot, type ChatTabActivitySnapshot } from '@pkg/shared/ChatTabActivity';
import type { IpcRendererSubscriber } from '@pkg/utils/ipcRenderer';

interface Request {
  id:       string;
  select:   (action: string) => void;
  onClosed: () => void;
}

type HoverRenameHandler = (tabId: string, title: string) => void;

const MAX_HOVER_RENAME_ENTRIES = 8;

type ReactiveActivityState = Omit<ChatTabActivitySnapshot, 'detail'>;

/** Owns tab activity and menu/hover reply routing for the life of one window shell. */
export class WindowTabStripState {
  private readonly snapshots = reactive(new Map<string, ReactiveActivityState>());
  private readonly running = reactive(new Set<string>());
  /** Non-reactive store for volatile streaming statusLine detail so streaming ticks never re-layout tabs. */
  private readonly details = new Map<string, string>();
  private readonly hoverRenames = new Map<string, HoverRenameHandler>();
  private current?: Request;
  private connected = false;

  constructor(
    private readonly events: EventTarget,
    private readonly ipc: IpcRendererSubscriber,
  ) {}

  connect(): void {
    if (this.connected) return;
    this.connected = true;
    this.events.addEventListener('sulla:chat-running', this.onLocalRunning);
    this.ipc.on('internal-tab-view:chat-running', this.onHostedActivity);
    this.ipc.on('tab-context-menu:selected', this.onSelected);
    this.ipc.on('tab-context-menu:closed', this.onClosed);
    this.ipc.on('tab-hover:renamed', this.onHoverRenamed);
    this.ipc.on('tab-hover:closed', this.onHoverClosed);
  }

  dispose(): void {
    if (!this.connected) return;
    this.connected = false;
    this.events.removeEventListener('sulla:chat-running', this.onLocalRunning);
    this.ipc.removeListener('internal-tab-view:chat-running', this.onHostedActivity);
    this.ipc.removeListener('tab-context-menu:selected', this.onSelected);
    this.ipc.removeListener('tab-context-menu:closed', this.onClosed);
    this.ipc.removeListener('tab-hover:renamed', this.onHoverRenamed);
    this.ipc.removeListener('tab-hover:closed', this.onHoverClosed);
    if (this.current) this.close(this.current.id);
    this.clear();
  }

  clear(): void {
    this.hoverRenames.clear();
    this.snapshots.clear();
    this.running.clear();
    this.details.clear();
  }

  readActivity(tabId: string): {
    snapshot:        ChatTabActivitySnapshot | undefined;
    working:         boolean;
    browserActivity: ChatTabActivitySnapshot['browserActivity'];
  } {
    const base = this.snapshots.get(tabId);
    // Reading the plain non-reactive `details` Map creates zero Vue reactive dependency, so
    // streaming detail ticks never re-trigger tab layout while preserving ChatTabActivitySnapshot.
    const detail = base ? this.details.get(tabId) : undefined;
    const snapshot: ChatTabActivitySnapshot | undefined = base
      ? (detail !== undefined ? { ...base, detail } : { ...base })
      : undefined;

    return { snapshot, working: this.running.has(tabId) || base?.state === 'working', browserActivity: base?.browserActivity };
  }

  /** Read volatile streaming status detail on demand without creating a Vue reactive dependency. */
  readStatusDetail(tabId: string): string {
    return this.details.get(tabId) ?? '';
  }

  setSnapshot(tabId: string, activity: ChatTabActivitySnapshot): void {
    if (activity.detail) this.details.set(tabId, activity.detail);
    else this.details.delete(tabId);
    const previous = this.snapshots.get(tabId);

    if (previous?.state !== activity.state || previous?.browserActivity !== activity.browserActivity) {
      this.snapshots.set(tabId, {
        state:           activity.state,
        browserActivity: activity.browserActivity,
      });
    }
  }

  clearSnapshot(tabId: string): void {
    this.snapshots.delete(tabId);
    this.details.delete(tabId);
  }

  open(request: Request): void {
    if (this.current) this.close(this.current.id);
    this.current = request;
  }

  openForTab<T>(id: string, getTab: () => T | undefined, select: (action: string, tab: T) => void, onClosed: () => void): void {
    this.open({
      id,
      select: action => {
        const tab = getTab();

        if (tab !== undefined) select(action, tab);
      },
      onClosed,
    });
  }

  close(id: string): void {
    this.take(id);
  }

  registerHoverRename(id: string, rename: HoverRenameHandler): void {
    if (!id) return;
    this.hoverRenames.delete(id);
    this.hoverRenames.set(id, rename);
    while (this.hoverRenames.size > MAX_HOVER_RENAME_ENTRIES) {
      const oldest = this.hoverRenames.keys().next().value;

      if (oldest === undefined) break;
      this.hoverRenames.delete(oldest);
    }
  }

  unregisterHoverRename(id: string): void {
    this.hoverRenames.delete(id);
  }

  clearHoverRename(id: string): void {
    this.unregisterHoverRename(id);
  }

  consumeHoverRename(id: string, tabId: string, title: string): boolean {
    const rename = this.hoverRenames.get(id);

    if (!rename) return false;
    this.hoverRenames.delete(id);
    rename(tabId, title);
    return true;
  }

  private readonly onLocalRunning = (event: Event): void => {
    const { tabId, running, activity } = (event as CustomEvent<{ tabId?: string; running?: boolean; activity?: ChatTabActivitySnapshot }>).detail ?? {};

    if (tabId && typeof running === 'boolean') this.onHostedActivity(undefined, tabId, running, activity);
  };

  private readonly onHostedActivity = (_event: unknown, tabId: string, running: boolean, activity?: ChatTabActivitySnapshot): void => {
    if (running) this.running.add(tabId);
    else this.running.delete(tabId);
    if (isChatTabActivitySnapshot(activity)) this.setSnapshot(tabId, activity);
  };

  private readonly onSelected = (_event: unknown, id: string, action: string): void => {
    this.take(id)?.select(action);
  };

  private readonly onClosed = (_event: unknown, id: string): void => {
    this.close(id);
  };

  private readonly onHoverRenamed = (_event: unknown, id: string, tabId: string, title: string): void => {
    if (typeof id !== 'string' || typeof tabId !== 'string' || typeof title !== 'string') return;
    this.consumeHoverRename(id, tabId, title);
  };

  private readonly onHoverClosed = (_event: unknown, payload: { id?: string } | string): void => {
    const id = typeof payload === 'string' ? payload : payload?.id;

    if (typeof id === 'string' && id) this.unregisterHoverRename(id);
  };

  private take(id: string): Request | undefined {
    const request = this.current;

    if (request?.id !== id) return undefined;
    this.current = undefined;
    request.onClosed();
    return request;
  }
}

export const windowTabStripKey: InjectionKey<WindowTabStripState> = Symbol('window-tab-strip');
