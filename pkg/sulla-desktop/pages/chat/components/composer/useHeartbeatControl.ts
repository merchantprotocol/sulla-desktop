// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref, type Ref } from 'vue';

import type { ChatController } from '../../controller/ChatController';
import { newMessageId } from '../../types/chat';
import {
  normalizeChatHeartbeatConfig,
  type ChatHeartbeatConfig,
  type ChatHeartbeatStatus,
} from '@pkg/shared/chatHeartbeat';

interface HeartbeatControlForm {
  presets: number[];
  choice: Ref<string>;
  customMinutes: Ref<number>;
  draftMessage: Ref<string>;
  lastMinutes: Ref<number>;
  status: Ref<ChatHeartbeatStatus>;
  error: Ref<string>;
}

type HeartbeatControlIpc = Pick<typeof import('@pkg/utils/ipcRenderer').ipcRenderer, 'invoke'>;

/** Owns the composer heartbeat's IPC-confirmed state transitions. */
export class HeartbeatControlState {
  readonly registeredThreadId = ref('');

  constructor(private readonly controller: ChatController, private readonly backendThreadId: () => string,
    private readonly ipc: HeartbeatControlIpc, private readonly form: HeartbeatControlForm) {}

  private syncForm(config: ChatHeartbeatConfig): void {
    const minutes = config.intervalMinutes ?? this.form.lastMinutes.value;
    if (config.intervalMinutes !== null) this.form.lastMinutes.value = config.intervalMinutes;
    this.form.choice.value = this.form.presets.includes(minutes) ? String(minutes) : 'custom';
    if (!this.form.presets.includes(minutes)) this.form.customMinutes.value = minutes;
    this.form.draftMessage.value = config.message;
  }

  private errorText(err: unknown): string {
    const text = err instanceof Error ? err.message : String(err ?? '');
    if (/no handler registered/i.test(text)) return 'Heartbeat service isn\'t loaded.';
    return text || 'Heartbeat service did not respond.';
  }

  private readonly viewId = newMessageId();
  private generation = 0;
  private request = 0;

  private accept(value: ChatHeartbeatStatus): void {
    if (value?.threadId !== this.backendThreadId() || value.threadId !== this.registeredThreadId.value) return;
    const previous = this.form.status.value;
    if (previous.threadId === value.threadId && (previous.revision ?? 0) >= (value.revision ?? 0)) return;
    if (!this.controller.confirmHeartbeat(value)) return;
    this.form.status.value = value;
    this.form.error.value = '';
    if (previous.threadId !== value.threadId || previous.changedAt !== value.changedAt
        || previous.intervalMinutes !== value.intervalMinutes || previous.message !== value.message) this.syncForm(value);
  }

  detach(): void {
    this.generation++;
    const threadId = this.registeredThreadId.value;
    this.registeredThreadId.value = '';
    if (threadId) void this.ipc.invoke('chat-heartbeat:unregister', { threadId, viewId: this.viewId }).catch(() => undefined);
  }

  async register(threadId: string): Promise<boolean> {
    if (threadId !== this.registeredThreadId.value) this.detach();
    if (!threadId) return false;
    const generation = this.generation;
    // Track interest before invoke so a broadcast during bootstrap isn't lost.
    this.registeredThreadId.value = threadId;
    try {
      const result = await this.ipc.invoke('chat-heartbeat:register', { threadId, viewId: this.viewId });
      if (generation !== this.generation || threadId !== this.backendThreadId()) return false;
      if (!result?.success) throw new Error(result?.error || 'register failed');
      this.accept(result.status);
      this.form.error.value = '';
      return true;
    } catch (error) {
      if (generation === this.generation) this.form.error.value = this.errorText(error);
      return false;
    }
  }

  async apply(config: ChatHeartbeatConfig): Promise<void> {
    const threadId = this.backendThreadId();
    if (!threadId) {
      this.form.error.value = 'This chat has no backend thread yet — send a message first.';
      return;
    }
    if (this.registeredThreadId.value !== threadId && !await this.register(threadId)) return;
    const generation = this.generation;
    const request = ++this.request;
    try {
      const result = await this.ipc.invoke('chat-heartbeat:set', { threadId, config: normalizeChatHeartbeatConfig(config) });
      if (generation !== this.generation || threadId !== this.backendThreadId()) return;
      if (!result?.success) throw new Error(result?.error || 'update failed');
      this.accept(result.status);
    } catch (error) {
      if (generation === this.generation && request === this.request) this.form.error.value = this.errorText(error);
    }
  }

  readonly onStatus = (_event: unknown, value: ChatHeartbeatStatus): void => this.accept(value);
}
