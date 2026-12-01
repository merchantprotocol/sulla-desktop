/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { computed, ref, watch, type ComputedRef, type Ref, type WatchStopHandle } from 'vue';

export type ChatDrawerTab = 'sulla' | 'results' | 'for-you' | 'files' | 'artifacts';
export type ChatDrawerMode = 'docked' | 'overlay';

export const CHAT_DRAWER_DEFAULT_WIDTH = 420;
export const CHAT_DRAWER_MIN_WIDTH = 180;
export const CHAT_DRAWER_MAX_WIDTH = 640;
export const CHAT_DRAWER_MIN_CHAT_WIDTH = 520;

/** Per-chat drawer state. The setting gates both visibility and every state transition. */
export class ChatDrawerState {
  readonly open = ref(false);
  readonly tab = ref<ChatDrawerTab>('sulla');
  readonly mode = ref<ChatDrawerMode>('docked');
  readonly width = ref(CHAT_DRAWER_DEFAULT_WIDTH);
  readonly preferredWidth = ref(CHAT_DRAWER_DEFAULT_WIDTH);
  readonly visible: ComputedRef<boolean>;
  private readonly stopSettingWatch: WatchStopHandle;

  constructor(private readonly enabled: Readonly<Ref<boolean>>) {
    this.visible = computed(() => this.enabled.value && this.open.value);
    this.stopSettingWatch = watch(this.enabled, isEnabled => {
      if (!isEnabled) this.close();
    }, { flush: 'sync' });
  }

  toggle(): void {
    if (!this.enabled.value) return;
    if (this.open.value) this.close();
    else this.openAt('sulla');
  }

  openAt(tab: ChatDrawerTab): void {
    if (!this.enabled.value) return;
    this.tab.value = tab;
    this.open.value = true;
  }

  selectTab(tab: ChatDrawerTab): void {
    if (this.enabled.value) this.tab.value = tab;
  }

  toggleFiles(): boolean {
    if (!this.enabled.value) return false;
    if (this.open.value && this.tab.value === 'files') {
      this.close();
      return false;
    }
    this.openAt('files');
    return true;
  }

  close(): void {
    this.open.value = false;
  }

  resize(width: number, availableWidth: number): boolean {
    if (!Number.isFinite(availableWidth) || availableWidth <= 0) return false;
    if (!Number.isFinite(width)) return this.fitAvailableWidth(availableWidth);
    this.preferredWidth.value = Math.min(CHAT_DRAWER_MAX_WIDTH, Math.max(CHAT_DRAWER_MIN_WIDTH, width));
    return this.fitAvailableWidth(availableWidth);
  }

  fitAvailableWidth(availableWidth: number): boolean {
    // A hidden tab/chat reports width 0. Preserve the last useful layout until
    // ResizeObserver reports its real size after the tab becomes visible.
    if (!Number.isFinite(availableWidth) || availableWidth <= 0) return false;
    const maximum = Math.min(CHAT_DRAWER_MAX_WIDTH, availableWidth - CHAT_DRAWER_MIN_CHAT_WIDTH);
    if (maximum < CHAT_DRAWER_MIN_WIDTH) {
      this.mode.value = 'overlay';
      this.width.value = Math.min(availableWidth, this.preferredWidth.value);
      return true;
    }
    this.mode.value = 'docked';
    this.width.value = Math.min(maximum, Math.max(CHAT_DRAWER_MIN_WIDTH, this.preferredWidth.value));
    return true;
  }

  dispose(): void {
    this.stopSettingWatch();
  }
}
