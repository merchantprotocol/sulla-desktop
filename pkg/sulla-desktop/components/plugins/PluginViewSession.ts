// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref } from 'vue';

import type { PluginBindViewPayload, PluginUnbindViewPayload, PluginViewStatusEvent } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginSlot } from '@pkg/shared/plugins/PluginManifest';

/** What the host shows over a plugin view. */
export type PluginViewDisplayState = 'loading' | 'ok' | 'unresponsive' | 'crashed' | 'disabled';

/**
 * Contract Amendment 2: bind-view carries the guest's webContentsId.
 * TODO(contract Amendment 2): PR3 adds `webContentsId` to PluginBindViewPayload in
 * shared/plugins/PluginHostIpc.ts; drop this local extension once that lands.
 */
export type PluginBindViewRequest = PluginBindViewPayload & { webContentsId: number };

export interface PluginViewIpc {
  invoke(channel: 'plugins:bind-view', payload: PluginBindViewRequest): Promise<unknown>;
  invoke(channel: 'plugins:unbind-view', payload: PluginUnbindViewPayload): Promise<unknown>;
  on(channel: 'plugins:view-status', listener: (event: unknown, payload: PluginViewStatusEvent) => void): unknown;
  removeListener(channel: 'plugins:view-status', listener: (event: unknown, payload: PluginViewStatusEvent) => void): unknown;
}

export interface PluginViewIdentity {
  pluginId: string;
  slot:     PluginSlot;
  /** The chat's backend thread, or '' for views outside a chat (sidebar, settings). */
  threadId: string;
}

/**
 * One mounted plugin view's lifecycle: a fresh view id per load, bind on guest ready,
 * unbind on reload/unmount, and a display state driven only by status events for this
 * view id (or by the guest's own crash/hang events).
 */
export class PluginViewSession {
  readonly state = ref<PluginViewDisplayState>('loading');
  /** Bumps on every reload so the host remounts the guest from scratch. */
  readonly generation = ref(0);
  viewId: string;
  private bound = false;
  private listening = false;

  constructor(
    private readonly ipc: PluginViewIpc,
    private readonly identity: () => PluginViewIdentity,
    private readonly newId: () => string,
    private readonly onDisabled: () => void = () => undefined,
  ) {
    this.viewId = this.newId();
  }

  start(): void {
    if (this.listening) return;
    this.listening = true;
    this.ipc.on('plugins:view-status', this.onStatus);
  }

  /** Guest attached/ready: bind it to this plugin, slot and thread. Binds once per load. */
  async bind(webContentsId: number): Promise<boolean> {
    if (this.bound || this.state.value === 'disabled') return false;
    if (!Number.isInteger(webContentsId) || webContentsId <= 0) return false;
    const { pluginId, slot, threadId } = this.identity();
    this.bound = true;
    try {
      await this.ipc.invoke('plugins:bind-view', { viewId: this.viewId, pluginId, slot, threadId, webContentsId });
      if (this.state.value === 'loading') this.state.value = 'ok';
      return true;
    } catch {
      // Main refused the binding: the guest gets no data, so show it as failed.
      this.bound = false;
      this.state.value = 'crashed';
      return false;
    }
  }

  guestCrashed(): void {
    if (this.state.value !== 'disabled') this.state.value = 'crashed';
  }

  guestUnresponsive(): void {
    if (this.state.value === 'ok' || this.state.value === 'loading') this.state.value = 'unresponsive';
  }

  guestResponsive(): void {
    if (this.state.value === 'unresponsive') this.state.value = 'ok';
  }

  /** Tear down the current guest and load a new one under a new view id. */
  reload(): void {
    if (this.state.value === 'disabled') return;
    this.unbind();
    this.viewId = this.newId();
    this.state.value = 'loading';
    this.generation.value++;
  }

  stop(): void {
    this.unbind();
    if (!this.listening) return;
    this.listening = false;
    this.ipc.removeListener('plugins:view-status', this.onStatus);
  }

  private unbind(): void {
    if (!this.bound) return;
    this.bound = false;
    Promise.resolve(this.ipc.invoke('plugins:unbind-view', { viewId: this.viewId })).catch(() => undefined);
  }

  private readonly onStatus = (_event: unknown, payload: PluginViewStatusEvent): void => {
    if (!payload || payload.viewId !== this.viewId || payload.pluginId !== this.identity().pluginId) return;
    switch (payload.status) {
      case 'ok': this.state.value = 'ok'; break;
      case 'unresponsive': this.state.value = 'unresponsive'; break;
      case 'crashed':
      case 'flooded': this.state.value = 'crashed'; break;
      case 'disabled':
        this.state.value = 'disabled';
        this.unbind();
        this.onDisabled();
        break;
    }
  };
}
