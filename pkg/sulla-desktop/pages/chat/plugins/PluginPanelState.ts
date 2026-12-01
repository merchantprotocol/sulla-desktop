// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, inject, onBeforeUnmount, provide, ref, type ComputedRef, type InjectionKey } from 'vue';

import { ChatDrawerState } from '../services/ChatDrawerState';

const KEY: InjectionKey<PluginPanelState> = Symbol('PluginPanelState');
/** Provided by ChatPage: this chat's backend thread id, the only thread a plugin view in it may bind to. */
export const PLUGIN_THREAD_ID_KEY = 'chat:plugin-thread-id';

/**
 * Which plugin side panel is open in one chat, and its width/overlay layout. At most one
 * plugin panel is open at a time. Width and docked/overlay mode reuse ChatDrawerState's
 * rules through a separate instance, so the built-in drawer's own state is never touched.
 */
export class PluginPanelState {
  readonly openPluginId = ref<string | null>(null);
  readonly layout: ChatDrawerState;
  readonly docked: ComputedRef<boolean>;
  private readonly hasOpenPlugin = computed(() => this.openPluginId.value !== null);

  constructor() {
    this.layout = new ChatDrawerState(this.hasOpenPlugin);
    this.layout.open.value = true;
    this.docked = computed(() => this.openPluginId.value !== null && this.layout.mode.value === 'docked');
  }

  /** Creates this chat's state, shares it with the header and the panel, and disposes it with the chat. */
  static provide(): PluginPanelState {
    const state = new PluginPanelState();
    provide(KEY, state);
    onBeforeUnmount(() => state.dispose());
    return state;
  }

  static use(): PluginPanelState | null {
    return inject(KEY, null);
  }

  isOpen(pluginId: string): boolean {
    return this.openPluginId.value === pluginId;
  }

  /** Opens this plugin's panel (closing any other plugin's), or closes it when it is already open. */
  toggle(pluginId: string, defaultWidth?: number): void {
    if (this.isOpen(pluginId)) {
      this.close();
      return;
    }
    this.openPluginId.value = pluginId;
    if (typeof defaultWidth === 'number' && Number.isFinite(defaultWidth)) {
      this.layout.preferredWidth.value = defaultWidth;
    }
  }

  close(): void {
    this.openPluginId.value = null;
  }

  /** Closes the open panel when its plugin is no longer active (disabled, uninstalled, or failed integrity). */
  closeUnless(isActive: (pluginId: string) => boolean): void {
    const id = this.openPluginId.value;
    if (id !== null && !isActive(id)) this.close();
  }

  dispose(): void {
    this.layout.dispose();
  }
}
