// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import type {
  RemoteChatTabSummary,
  RemoteChatTabsSnapshot,
  RemoteTabCommand,
  RemoteTabCommandResult,
  RemoteThreadActivityState,
} from '@pkg/shared/remoteAccess';

export interface RemoteTabWindowDispatcher {
  sendCommand(command: RemoteTabCommand): boolean;
}

interface PendingCommand {
  resolve: (result: RemoteTabCommandResult) => void;
  timer:   ReturnType<typeof setTimeout>;
}

interface LiveTabActivity {
  running: boolean;
  state:   RemoteThreadActivityState;
  label?:  string;
}

const COMMAND_TIMEOUT_MS = 8_000;

/**
 * Main-process mirror of open Desktop chat tabs. Receives sanitized snapshots
 * from renderer windows and dispatches tab actions (focus, open-chat, close,
 * rename) back over Electron IPC.
 */
export class RemoteTabRegistry {
  private readonly snapshotsByWindow = new Map<string, RemoteChatTabsSnapshot>();
  private readonly liveActivityByTab = new Map<string, LiveTabActivity>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly emitter = new EventEmitter();

  constructor(
    private readonly dispatcher: RemoteTabWindowDispatcher,
    private readonly commandTimeoutMs = COMMAND_TIMEOUT_MS,
  ) {}

  updateSnapshot(snapshot: RemoteChatTabsSnapshot): void {
    const windowKey = typeof snapshot.windowKey === 'string' && snapshot.windowKey.trim()
      ? snapshot.windowKey.trim()
      : 'main';
    const sanitized: RemoteChatTabsSnapshot = {
      windowKey,
      activeTabId: typeof snapshot.activeTabId === 'string' ? snapshot.activeTabId : null,
      updatedAt:   Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : Date.now(),
      tabs:        Array.isArray(snapshot.tabs)
        ? snapshot.tabs
          .filter(t => t && typeof t.tabId === 'string' && t.tabId.length > 0)
          .map(t => ({
            tabId:           String(t.tabId),
            title:           String(t.title || 'New chat').slice(0, 160),
            backendThreadId: typeof t.backendThreadId === 'string' ? t.backendThreadId : '',
            chatThreadId:    typeof t.chatThreadId === 'string' ? t.chatThreadId : '',
            active:          Boolean(t.active),
            pinned:          Boolean(t.pinned),
            agentId:         typeof t.agentId === 'string' && t.agentId ? t.agentId : 'sulla-desktop',
            running:         Boolean(t.running),
            lastAccessedAt:  Number.isFinite(t.lastAccessedAt) ? Number(t.lastAccessedAt) : Date.now(),
          }))
        : [],
    };

    this.snapshotsByWindow.set(windowKey, sanitized);
    this.emitter.emit('change', this.listTabs());
  }

  removeWindow(windowKey: string): void {
    if (!this.snapshotsByWindow.delete(windowKey)) return;
    this.emitter.emit('change', this.listTabs());
  }

  /** True once at least one Desktop window has reported its open chat tabs. */
  hasSnapshots(): boolean {
    return this.snapshotsByWindow.size > 0;
  }

  updateTabActivity(tabId: string, running: boolean, activity?: unknown): void {
    if (!tabId) return;
    const raw = (activity && typeof activity === 'object') ? (activity as { state?: unknown; detail?: unknown }) : null;
    const mappedState = this.mapDesktopActivityState(raw?.state, running);
    const label = typeof raw?.detail === 'string' && raw.detail.trim() ? raw.detail.trim() : undefined;
    const prev = this.liveActivityByTab.get(tabId);
    if (prev && prev.running === running && prev.state === mappedState && prev.label === label) return;
    this.liveActivityByTab.set(tabId, { running, state: mappedState, label });
    this.emitter.emit('change', this.listTabs());
  }

  private mapDesktopActivityState(rawState: unknown, running: boolean): RemoteThreadActivityState {
    switch (rawState) {
    case 'you':     return 'needs_you';
    case 'stalled': return 'stalled';
    case 'working': return 'working';
    case 'quiet':   return 'quiet';
    case 'waiting': return 'waiting';
    case 'monitoring': return 'waiting';
    case 'idle':    return running ? 'working' : 'idle';
    default:        return running ? 'working' : 'idle';
    }
  }

  listTabs(runningThreadIds?: ReadonlySet<string>): RemoteChatTabSummary[] {
    const main = this.snapshotsByWindow.get('main');
    const orderedWindows = main
      ? [main, ...[...this.snapshotsByWindow.values()].filter(s => s.windowKey !== 'main')]
      : [...this.snapshotsByWindow.values()];

    const seen = new Set<string>();
    const tabs: RemoteChatTabSummary[] = [];
    for (const snap of orderedWindows) {
      for (const tab of snap.tabs) {
        if (seen.has(tab.tabId)) continue;
        seen.add(tab.tabId);
        const live = this.liveActivityByTab.get(tab.tabId);
        const liveRunning = Boolean(
          live?.running ||
          (runningThreadIds && (
            (tab.backendThreadId && runningThreadIds.has(tab.backendThreadId)) ||
            (tab.chatThreadId && runningThreadIds.has(tab.chatThreadId))
          )),
        );
        tabs.push({
          ...tab,
          running:       tab.running || liveRunning,
          activityState: live?.state ?? (tab.running || liveRunning ? 'working' : tab.activityState),
          activityLabel: live?.label ?? tab.activityLabel,
        });
      }
    }
    return tabs;
  }

  findByTabId(tabId: string): RemoteChatTabSummary | null {
    return this.listTabs().find(t => t.tabId === tabId) ?? null;
  }

  findByThreadId(threadId: string): RemoteChatTabSummary | null {
    if (!threadId) return null;
    return this.listTabs().find(t => t.backendThreadId === threadId || t.chatThreadId === threadId) ?? null;
  }

  getActiveTabId(): string | null {
    const main = this.snapshotsByWindow.get('main');
    if (main?.activeTabId) return main.activeTabId;
    const active = this.listTabs().find(t => t.active);
    return active?.tabId ?? null;
  }

  onChange(listener: (tabs: RemoteChatTabSummary[]) => void): () => void {
    this.emitter.on('change', listener);
    return () => { this.emitter.off('change', listener); };
  }

  handleCommandResult(result: RemoteTabCommandResult): void {
    if (!result?.commandId) return;
    const pending = this.pendingCommands.get(result.commandId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingCommands.delete(result.commandId);
    pending.resolve(result);
  }

  async focusTab(tabId: string): Promise<RemoteTabCommandResult> {
    return this.dispatch({ commandId: this.nextCommandId(), action: 'focus', tabId });
  }

  async closeTab(tabId: string): Promise<RemoteTabCommandResult> {
    return this.dispatch({ commandId: this.nextCommandId(), action: 'close', tabId });
  }

  async renameTab(tabId: string, title: string): Promise<RemoteTabCommandResult> {
    return this.dispatch({ commandId: this.nextCommandId(), action: 'rename', tabId, title: title.trim().slice(0, 120) });
  }

  async openChatTab(options: { threadId?: string; title?: string; agentId?: string } = {}): Promise<RemoteTabCommandResult> {
    const threadId = options.threadId?.trim() || `thread_${ Date.now() }_${ crypto.randomBytes(3).toString('hex') }`;
    return this.dispatch({
      commandId: this.nextCommandId(),
      action:    'open-chat',
      threadId,
      title:     options.title?.trim().slice(0, 120) || undefined,
      agentId:   options.agentId?.trim().slice(0, 100) || undefined,
    });
  }

  dispose(): void {
    for (const [id, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({ commandId: id, ok: false, error: 'RemoteTabRegistry disposed' });
    }
    this.pendingCommands.clear();
  }

  private dispatch(command: RemoteTabCommand): Promise<RemoteTabCommandResult> {
    const sent = this.dispatcher.sendCommand(command);
    if (!sent) {
      return Promise.resolve({
        commandId: command.commandId,
        ok:        false,
        ...(command.action === 'open-chat' ? { threadId: command.threadId } : {}),
        error:     'No active Sulla Desktop window is open to receive tab commands',
      });
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(command.commandId);
        resolve({
          commandId: command.commandId,
          ok:        false,
          ...(command.action === 'open-chat' ? { threadId: command.threadId } : {}),
          error:     'Timed out waiting for Desktop window to apply tab action',
        });
      }, this.commandTimeoutMs);
      timer.unref?.();
      this.pendingCommands.set(command.commandId, { resolve, timer });
    });
  }

  private nextCommandId(): string {
    return `rtcmd_${ Date.now() }_${ crypto.randomBytes(4).toString('hex') }`;
  }
}
