// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface VaultPullObserver {
  onRecordsApplied(appliedCount: number): Promise<void> | void;
}

export interface DesktopVaultPullRefreshModelProvider {
  isInitialized(): boolean;
  notifyProviderConnectionChanged(): Promise<void>;
  reconcilePrimaryProvider(preferPriority?: boolean): Promise<unknown>;
}

export interface DesktopVaultPullRefreshLifecycleListeners {
  onServiceReady(name: string): void;
  onVaultState(unlocked: boolean): void;
}

export interface DesktopVaultPullRefreshPorts {
  getIntegrationService(): { invalidateCachesAfterVaultPull(): Promise<void> } | Promise<{ invalidateCachesAfterVaultPull(): Promise<void> }>;
  invalidateAiConnectionStatus(): void;
  getModelProviderService(): DesktopVaultPullRefreshModelProvider | Promise<DesktopVaultPullRefreshModelProvider>;
  subscribeLifecycleEvents(listeners: DesktopVaultPullRefreshLifecycleListeners): void | Promise<void>;
  logger: { warn(message: string, error?: unknown): void };
}

/** Serializes post-pull invalidation and model reconciliation without owning model-provider startup. */
export class DesktopVaultPullRefreshCoordinator implements VaultPullObserver {
  private inFlight: Promise<void> | null = null;
  private pullRefreshNeeded = false;
  private pendingModelRefresh = false;
  private pendingModelDrainNeeded = false;
  private lifecycleSubscriptionsInstalled = false;

  static createDefault(
    invalidateAiConnectionStatus: () => void,
    logger: { warn(message: string, error?: unknown): void },
  ): DesktopVaultPullRefreshCoordinator {
    return new DesktopVaultPullRefreshCoordinator({
      getIntegrationService: async() => (await import('@pkg/agent/services/IntegrationService')).getIntegrationService(),
      invalidateAiConnectionStatus,
      getModelProviderService: async() => (await import('@pkg/agent/services/ModelProviderService')).getModelProviderService(),
      subscribeLifecycleEvents: async listeners => {
        const { getServiceLifecycleManager } = await import('@pkg/agent/services/ServiceLifecycleManager');
        const lifecycle = getServiceLifecycleManager();
        lifecycle.on('service:ready', listeners.onServiceReady);
        lifecycle.on('vault:state', listeners.onVaultState);
      },
      logger,
    });
  }

  constructor(private readonly ports: DesktopVaultPullRefreshPorts) {}

  onRecordsApplied(appliedCount: number): Promise<void> {
    if (appliedCount <= 0) return Promise.resolve();
    this.pullRefreshNeeded = true;
    return this.ensureWorkLoop();
  }

  private ensureWorkLoop(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    let wrapped!: Promise<void>;
    wrapped = (async() => {
      try {
        while (this.pullRefreshNeeded || (this.pendingModelDrainNeeded && this.pendingModelRefresh)) {
          if (this.pullRefreshNeeded) {
            this.pullRefreshNeeded = false;
            this.pendingModelDrainNeeded = false;
            await this.refreshAfterPull();
          } else {
            this.pendingModelDrainNeeded = false;
            await this.runPendingModelRefresh();
          }
        }
      } finally {
        if (this.inFlight === wrapped) this.inFlight = null;
      }
    })();
    this.inFlight = wrapped;
    return wrapped;
  }

  private async refreshAfterPull(): Promise<void> {
    try {
      await (await this.ports.getIntegrationService()).invalidateCachesAfterVaultPull();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncV3] Integration caches could not be invalidated after pull:', error);
    }
    this.invalidateAiStatus();

    let modelProvider: DesktopVaultPullRefreshModelProvider;
    try {
      modelProvider = await this.ports.getModelProviderService();
    } catch (error) {
      this.pendingModelRefresh = true;
      this.ports.logger.warn('[VaultSyncV3] Model provider could not be obtained after pull:', error);
      await this.ensureLifecycleSubscriptions();
      return;
    }
    if (!modelProvider.isInitialized()) {
      this.pendingModelRefresh = true;
      await this.ensureLifecycleSubscriptions();
      return;
    }
    await this.refreshInitializedModelProvider(modelProvider);
  }

  private async refreshInitializedModelProvider(modelProvider: DesktopVaultPullRefreshModelProvider): Promise<void> {
    this.pendingModelRefresh = true;
    let complete = true;
    try {
      await modelProvider.notifyProviderConnectionChanged();
    } catch (error) {
      complete = false;
      this.ports.logger.warn('[VaultSyncV3] Provider connection status could not be refreshed after pull:', error);
    }
    try {
      await modelProvider.reconcilePrimaryProvider(false);
    } catch (error) {
      complete = false;
      this.ports.logger.warn('[VaultSyncV3] Primary provider could not be reconciled after pull:', error);
    }
    this.pendingModelRefresh = !complete;
    this.invalidateAiStatus();
    if (!complete) await this.ensureLifecycleSubscriptions(false);
  }

  private async ensureLifecycleSubscriptions(drainAfterInstall = true): Promise<void> {
    if (this.lifecycleSubscriptionsInstalled) return;
    this.lifecycleSubscriptionsInstalled = true;
    try {
      await this.ports.subscribeLifecycleEvents({
        onServiceReady: name => { if (name === 'model-provider') void this.drainPendingModelRefresh(); },
        onVaultState: unlocked => { if (unlocked) void this.drainPendingModelRefresh(); },
      });
      // Cover initialization completing between the initial check and listener installation.
      if (drainAfterInstall) void this.drainPendingModelRefresh();
    } catch (error) {
      this.lifecycleSubscriptionsInstalled = false;
      this.ports.logger.warn('[VaultSyncV3] Model-provider lifecycle refresh listener could not be installed:', error);
    }
  }

  private drainPendingModelRefresh(): Promise<void> {
    if (!this.pendingModelRefresh) return this.inFlight ?? Promise.resolve();
    this.pendingModelDrainNeeded = true;
    return this.ensureWorkLoop();
  }

  private async runPendingModelRefresh(): Promise<void> {
    let modelProvider: DesktopVaultPullRefreshModelProvider;
    try {
      modelProvider = await this.ports.getModelProviderService();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncV3] Model provider is still unavailable after lifecycle readiness:', error);
      return;
    }
    if (!modelProvider.isInitialized()) return;
    await this.refreshInitializedModelProvider(modelProvider);
  }

  private invalidateAiStatus(): void {
    try {
      this.ports.invalidateAiConnectionStatus();
    } catch (error) {
      this.ports.logger.warn('[VaultSyncV3] AI connection status cache could not be invalidated:', error);
    }
  }
}
