// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref } from 'vue';

import type {
  PluginInstallPayload, PluginInstallPreview, PluginInstallPreviewPayload, PluginInstallResult,
} from '@pkg/shared/plugins/PluginHostIpc';

export type PluginInstallPhase = 'idle' | 'previewing' | 'consent' | 'installing' | 'installed' | 'error';

/** Renderer sends the listing id for preview and only its one-use ticket to install. */
export interface PluginMarketplaceInstallIpc {
  invoke(channel: 'plugins:install-preview', input: PluginInstallPreviewPayload): Promise<PluginInstallPreview>;
  invoke(channel: 'plugins:install', input: PluginInstallPayload): Promise<PluginInstallResult>;
}

export interface PluginMarketplaceNetwork {
  isOnline(): boolean;
}

export class PluginMarketplaceInstallFlow {
  readonly phase = ref<PluginInstallPhase>('idle');
  readonly preview = ref<PluginInstallPreview | null>(null);
  readonly error = ref('');

  constructor(
    private readonly ipc: PluginMarketplaceInstallIpc,
    private readonly network: PluginMarketplaceNetwork = { isOnline: () => typeof navigator === 'undefined' || navigator.onLine },
  ) {}

  async open(templateId: string): Promise<PluginInstallPreview | null> {
    this.error.value = '';
    this.preview.value = null;
    if (!templateId.trim()) return this.fail('This marketplace listing has no template id.');
    if (!this.network.isOnline()) return this.fail('You’re offline. Connect to the internet to verify and install this plugin.');
    this.phase.value = 'previewing';
    try {
      const preview = await this.ipc.invoke('plugins:install-preview', { templateId });
      if (!preview?.ticketId || !preview.manifest || !preview.permHash || !Array.isArray(preview.permissions)) {
        throw new Error('Marketplace preview did not return a verified plugin manifest.');
      }
      this.preview.value = preview;
      this.phase.value = 'consent';
      return preview;
    } catch (error) {
      return this.fail(this.errorMessage(error));
    }
  }

  async approve(templateId: string): Promise<PluginInstallResult | null> {
    const shown = this.preview.value;
    if (!shown?.ticketId || this.phase.value !== 'consent') return null;
    if (!this.network.isOnline()) return this.fail('You’re offline. Connect to the internet to verify and install this plugin.');
    this.phase.value = 'installing';
    this.error.value = '';
    try {
      const result = await this.ipc.invoke('plugins:install', { ticketId: shown.ticketId });
      this.phase.value = 'installed';
      return result;
    } catch (error) {
      if (!this.isConsentMismatch(error)) return this.fail(this.errorMessage(error));
      const refreshed = await this.open(templateId);
      if (refreshed) this.error.value = 'The permissions changed while you reviewed this plugin. Review the updated list and approve again.';
      return null;
    }
  }

  dismiss(): void {
    if (this.phase.value === 'installing') return;
    this.phase.value = 'idle';
    this.preview.value = null;
    this.error.value = '';
  }

  private fail(message: string): null {
    this.phase.value = 'error';
    this.error.value = message;
    return null;
  }

  private isConsentMismatch(error: unknown): boolean {
    const value = error as { code?: unknown; message?: unknown } | null;
    return value?.code === 'consent_mismatch' || /permissions consented to do not match|consent(ed)? permissions.*do not match|consent_mismatch/i.test(String(value?.message ?? error));
  }

  private errorMessage(error: unknown): string {
    const reason = error instanceof Error ? error.message : String(error);
    if (/network|offline|fetch|internet|connection|ECONN|ENOTFOUND|ERR_INTERNET/i.test(reason)) {
      return 'Can’t reach the marketplace. Check your connection and try again.';
    }
    return reason || 'The marketplace could not verify this plugin.';
  }
}
