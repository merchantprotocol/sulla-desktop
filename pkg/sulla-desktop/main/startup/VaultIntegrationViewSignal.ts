// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { IntegrationService, IntegrationVaultViewChange } from '@pkg/agent/services/IntegrationService';

/** Tracks integration-scoped Vault view lifecycle without exposing credential values. */
export class VaultIntegrationViewSignal {
  private readonly activeViews = new Map<string, Omit<IntegrationVaultViewChange, 'action' | 'viewId'>>();

  constructor(private readonly integrations: Pick<IntegrationService, 'notifyVaultViewChange'>) {}

  async opened(viewId: string, integrationId: string, accountId?: string): Promise<void> {
    const view = { integrationId, ...(accountId ? { accountId } : {}) };
    this.activeViews.set(viewId, view);
    await this.publish({ ...view, viewId, action: 'opened' });
  }

  async hidden(viewId: string): Promise<void> {
    const view = this.activeViews.get(viewId);
    this.activeViews.delete(viewId);
    if (view) await this.publish({ ...view, viewId, action: 'hidden' });
  }

  async hiddenAll(): Promise<void> {
    const views = [...this.activeViews].map(([viewId, view]) => ({ ...view, viewId, action: 'hidden' as const }));
    this.activeViews.clear();
    await Promise.all(views.map(view => this.publish(view)));
  }

  private async publish(change: IntegrationVaultViewChange): Promise<void> {
    this.integrations.notifyVaultViewChange(change);
  }
}
