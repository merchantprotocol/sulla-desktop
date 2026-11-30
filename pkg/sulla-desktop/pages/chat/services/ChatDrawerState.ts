// SPDX-License-Identifier: GPL-2.0-or-later
import { computed, ref, watch, type ComputedRef, type Ref, type WatchStopHandle } from 'vue';

export type ChatDrawerTab = 'sulla' | 'results' | 'for-you' | 'files' | 'artifacts';

export const CHAT_DRAWER_DEFAULT_WIDTH = 420;
export const CHAT_DRAWER_MIN_WIDTH = 180;
export const CHAT_DRAWER_MAX_WIDTH = 640;
export const CHAT_DRAWER_MIN_CHAT_WIDTH = 520;

/** Per-chat drawer state. The setting gates both visibility and every state transition. */
export class ChatDrawerState {
  readonly open = ref(false);
  readonly tab = ref<ChatDrawerTab>('sulla');
  readonly width = ref(CHAT_DRAWER_DEFAULT_WIDTH);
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

  resize(width: number, availableWidth: number): number {
    if (!Number.isFinite(width) || !Number.isFinite(availableWidth)) return this.width.value;
    const maximum = Math.max(CHAT_DRAWER_MIN_WIDTH, Math.min(CHAT_DRAWER_MAX_WIDTH, availableWidth - CHAT_DRAWER_MIN_CHAT_WIDTH));
    this.width.value = Math.min(maximum, Math.max(CHAT_DRAWER_MIN_WIDTH, width));
    return this.width.value;
  }

  dispose(): void {
    this.stopSettingWatch();
  }
}
