// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface BrowserTabViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserTabViewCreationFailure = 'create' | 'bounds' | 'navigate';

export interface BrowserTabViewCreationPorts {
  tabId: string;
  generation: string;
  agentControlled?: boolean;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  nextTick: () => Promise<unknown>;
  getBounds: () => BrowserTabViewBounds;
  onContainerReady: () => void;
  onCreated: () => void;
  onError: (stage: BrowserTabViewCreationFailure, error: unknown) => void;
}

/** Serializes the first native view creation with latest-URL and layout updates. */
export class BrowserTabViewCreation {
  private requestedUrl: string | null = null;
  private creation: Promise<void> | null = null;
  private created = false;
  private disposed = false;
  private createRequested = false;

  constructor(private readonly ports: BrowserTabViewCreationPorts) {}

  ensure(url: string): Promise<void> | undefined {
    if (!url || this.created || this.disposed) return;
    this.requestedUrl = url;
    if (this.creation) return this.creation;

    const operation = this.createView();
    this.creation = operation;
    return operation;
  }

  dispose(): void {
    this.disposed = true;
    if (!this.created) return;
    this.created = false;
    void this.ports.invoke('browser-tab-view:destroy', this.ports.tabId, this.ports.generation).catch(() => undefined);
  }

  private async createView(): Promise<void> {
    this.createRequested = false;

    try {
      let url = '';
      try {
        await this.ports.nextTick();
        if (this.disposed) return;

        url = this.requestedUrl ?? '';
        if (!url) return;
        this.ports.onContainerReady();
        this.createRequested = true;
        await this.ports.invoke('browser-tab-view:create', this.ports.tabId, url, this.ports.getBounds(), this.ports.generation, this.ports.agentControlled === true);
        if (this.disposed) return;
      } catch (error) {
        if (!this.disposed) this.ports.onError('create', error);
        return;
      }

      // Layout can change while create is in flight. ResizeObserver updates sent
      // before the main process owns the tab are intentionally dropped, so replay
      // the current rectangle once creation has established ownership.
      try {
        await this.ports.invoke('browser-tab-view:set-bounds', this.ports.tabId, this.ports.getBounds());
      } catch (error) {
        if (!this.disposed) this.ports.onError('bounds', error);
      }
      if (this.disposed) return;

      while (this.requestedUrl && this.requestedUrl !== url) {
        const latestUrl = this.requestedUrl;
        try {
          await this.ports.invoke('browser-tab-view:navigate', this.ports.tabId, latestUrl);
          url = latestUrl;
        } catch (error) {
          if (!this.disposed) this.ports.onError('navigate', error);
          break;
        }
        if (this.disposed) return;
      }

      if (this.disposed) return;
      this.created = true;
      this.createRequested = false;
      this.ports.onCreated();
    } finally {
      this.creation = null;
      if (this.disposed && this.createRequested) {
        this.createRequested = false;
        await this.ports.invoke('browser-tab-view:destroy', this.ports.tabId, this.ports.generation).catch(() => undefined);
      } else {
        this.createRequested = false;
      }
    }
  }
}
