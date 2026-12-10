// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface HiddenChatTabActivity {
  pageMounted: boolean;
  turnActive: boolean;
  microphoneActive: boolean;
  /** Composer holds unsent text, staged files, a reply target or a use-case intent. */
  draftDirty: boolean;
}

/** Shared per-window chat-page state used by the shell and its isolated tab renderer. */
export class HiddenChatTabPageState {
  static readonly ACTIVITY_EVENT = 'sulla:hidden-chat-page-activity';
  private static readonly STORAGE_PREFIX = '__sulla_hidden_chat_page__:';

  constructor(
    private readonly storage: Storage,
    private readonly events: EventTarget,
    private readonly createObserver: (callback: () => void) => MutationObserver = callback => new MutationObserver(callback),
  ) {}

  private activityStoragePrefix(windowKey: string): string {
    return `${ HiddenChatTabPageState.STORAGE_PREFIX }${ encodeURIComponent(windowKey) }:`;
  }

  activityStorageKey(windowKey: string, tabId: string): string {
    return `${ this.baseStorageKey(windowKey, tabId) }:activity`;
  }

  readActivity(windowKey: string, tabId: string): HiddenChatTabActivity | null {
    try {
      const raw = this.storage.getItem(this.activityStorageKey(windowKey, tabId));
      if (!raw) return null;
      const value = JSON.parse(raw) as Partial<HiddenChatTabActivity>;
      if (!HiddenChatTabPageState.isActivity(value)) return null;
      return { pageMounted: value.pageMounted, turnActive: value.turnActive, microphoneActive: value.microphoneActive, draftDirty: value.draftDirty };
    } catch { return null }
  }

  /** A complete activity record; anything partial (e.g. from an older build) is rejected so release stays conservative. */
  static isActivity(value: unknown): value is HiddenChatTabActivity {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<HiddenChatTabActivity>;
    return typeof candidate.pageMounted === 'boolean' && typeof candidate.turnActive === 'boolean'
      && typeof candidate.microphoneActive === 'boolean' && typeof candidate.draftDirty === 'boolean';
  }

  /** Observe only the Composer's run/mic/draft state; transcript streaming does not get scanned. */
  observe(
    windowKey: string,
    tabId: string,
    chatPageRoot: HTMLElement,
    onActivity?: (activity: HiddenChatTabActivity) => void,
  ): () => void {
    let runTarget: HTMLElement | null = null;
    let microphoneTarget: HTMLElement | null = null;
    let runObserver: MutationObserver | undefined;
    let microphoneObserver: MutationObserver | undefined;
    let previous: HiddenChatTabActivity | null = null;

    const publish = (): void => {
      const next: HiddenChatTabActivity = {
        pageMounted: chatPageRoot.isConnected,
        turnActive: !!chatPageRoot.querySelector('.composer-capsule.is-running'),
        microphoneActive: !!chatPageRoot.querySelector('.composer.recording, .composer[data-sulla-active-mic="true"]'),
        draftDirty:       !!chatPageRoot.querySelector('.composer[data-sulla-draft-dirty="true"]'),
      };
      if (previous && previous.pageMounted === next.pageMounted && previous.turnActive === next.turnActive
        && previous.microphoneActive === next.microphoneActive && previous.draftDirty === next.draftDirty) return;
      previous = next;
      try { this.storage.setItem(this.activityStorageKey(windowKey, tabId), JSON.stringify(next)) } catch { /* inability to publish activity keeps release conservative */ }
      onActivity?.(next);
      this.events.dispatchEvent(new CustomEvent(HiddenChatTabPageState.ACTIVITY_EVENT, { detail: { windowKey, tabId, ...next } }));
    };

    const bindComposerSignals = (): void => {
      const nextRunTarget = chatPageRoot.querySelector<HTMLElement>('.composer-capsule');
      const nextMicrophoneTarget = chatPageRoot.querySelector<HTMLElement>('.composer');
      if (runTarget !== nextRunTarget) {
        runObserver?.disconnect();
        runTarget = nextRunTarget;
        if (runTarget) {
          runObserver = this.createObserver(publish);
          runObserver.observe(runTarget, { attributes: true, attributeFilter: ['class'] });
        }
      }
      if (microphoneTarget !== nextMicrophoneTarget) {
        microphoneObserver?.disconnect();
        microphoneTarget = nextMicrophoneTarget;
        if (microphoneTarget) {
          microphoneObserver = this.createObserver(publish);
          microphoneObserver.observe(microphoneTarget, { attributes: true, attributeFilter: ['class', 'data-sulla-active-mic', 'data-sulla-draft-dirty'] });
        }
      }
    };

    bindComposerSignals();
    publish();
    return () => {
      const unmounted: HiddenChatTabActivity = { pageMounted: false, turnActive: false, microphoneActive: false, draftDirty: false };
      runObserver?.disconnect();
      microphoneObserver?.disconnect();
      try { this.storage.setItem(this.activityStorageKey(windowKey, tabId), JSON.stringify(unmounted)) } catch { /* teardown must remain safe */ }
      onActivity?.(unmounted);
      this.events.dispatchEvent(new CustomEvent(HiddenChatTabPageState.ACTIVITY_EVENT, { detail: { windowKey, tabId, ...unmounted } }));
    };
  }

  clear(windowKey: string, tabId: string): void {
    try {
      this.storage.removeItem(this.activityStorageKey(windowKey, tabId));
    } catch { /* stale transient keys are harmless */ }
  }

  private baseStorageKey(windowKey: string, tabId: string): string {
    return `${ this.activityStoragePrefix(windowKey) }${ encodeURIComponent(tabId) }`;
  }
}
