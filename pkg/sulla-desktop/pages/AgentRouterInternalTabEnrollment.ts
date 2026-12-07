// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { nextTick, watch, type WatchStopHandle } from 'vue';

export interface RoutedInternalTab { id: string; mode?: string }

type InternalTabDescriptorUpdate = (tabId: string, descriptor: unknown) => void;

/** Accept a host update only for the tab whose production ID is on the descriptor. */
export function applyInternalTabUpdate(tabId: string, descriptor: unknown, updateTab: InternalTabDescriptorUpdate): void {
  if (descriptor && typeof descriptor === 'object' && (descriptor as { id?: unknown }).id === tabId) {
    updateTab(tabId, descriptor);
  }
}

interface InternalTabModeWatcherOptions {
  processPerTab: boolean;
  routePath: () => string;
  tabs: () => readonly RoutedInternalTab[];
  activate: (tabId: string) => void;
}

/** Re-enroll only after the mode of the currently routed tab changes into a decision surface. */
export function watchRoutedInternalTabMode(options: InternalTabModeWatcherOptions): WatchStopHandle {
  if (!options.processPerTab) return () => undefined;

  const routedTab = () => {
    const id = /^\/Browser\/(.+)$/.exec(options.routePath())?.[1];
    return { id, mode: options.tabs().find(tab => tab.id === id)?.mode };
  };
  const decisionModes = new Set(['chat', 'conversations', 'secretary', 'decide']);

  return watch(routedTab, (next, previous) => {
    if (!next.id || next.id !== previous.id || next.mode === previous.mode || !decisionModes.has(next.mode ?? '')) return;
    void nextTick(() => {
      const current = routedTab();
      if (current.id === next.id && current.mode === next.mode) options.activate(next.id!);
    });
  });
}
