// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { getServiceLifecycleManager } from '@pkg/agent/services/ServiceLifecycleManager';
import Logging from '@pkg/utils/logging';

import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';
import { VaultIpcInputPolicy } from './VaultIpcInputPolicy';
import { VaultStatusMonitor } from './VaultStatusMonitor';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';
import { VaultOpenSignal } from '@pkg/window/VaultOpenSignal';
import { OwnerVaultIntegrationAccountBridge } from './OwnerVaultIntegrationAccountBridge';

const console = Logging.sulla;

/**
 * How long opening the vault view waits for the lifecycle 'vault' service. A cold
 * start registers lifecycle services only after the VM is up (about 26s observed),
 * past the lifecycle's general 15s default. The wait ends as soon as the service is
 * ready, and still ends early on a final start failure or shutdown.
 */
export const VAULT_VIEW_READY_TIMEOUT_MS = 90_000;

interface VaultViewOpenHint {
  integrationId?: string;
  accountId?: string;
  surface?: 'page' | 'popup';
  siteUrl?: string;
  tabId?: string;
  ownerId?: string;
  retry?: boolean;
  restoreFiles?: boolean;
  connect?: unknown;
  theme?: unknown;
}

interface VaultViewOpenResult { state: 'opened' | 'cancelled'; expiresAt?: number | string }
type VaultOpenExitReason =
  | 'duplicate open deduplicated'
  | 'open retry superseded prior request'
  | 'vault open failed'
  | 'vault view hidden while opening'
  | 'reservation superseded while waiting for vault service'
  | 'vault service readiness failed'
  | 'reservation superseded after vault service became ready'
  | 'reservation superseded before session creation'
  | 'reservation superseded while preparing vault view'
  | 'vault session or view preparation failed'
  | 'reservation superseded before view show'
  | 'vault tab host no longer belongs to its window'
  | 'vault view was cancelled before attach'
  | 'open aborted while waiting for vault service'
  | 'open aborted while preparing vault view'
  | 'open aborted while loading vault view';

/**
 * One in-flight `vault:view-open`. Hide and Retry cancel it so its handler settles
 * promptly as cancelled instead of waiting for readiness, the view load or the 90s budget.
 */
class VaultViewOpenAttempt {
  private readonly controller = new AbortController();
  private readonly guard = new VaultOpenSignal(this.controller.signal);
  promise: Promise<VaultViewOpenResult> = Promise.resolve({ state: 'cancelled' });

  constructor(readonly startedAt: number) {}

  get signal(): AbortSignal { return this.controller.signal }

  get aborted(): boolean { return this.controller.signal.aborted }

  cancel(): void { this.controller.abort() }

  /** Settles with `work`, or rejects as soon as the attempt is cancelled. */
  whileActive<T>(work: Promise<T>): Promise<T> { return this.guard.whileActive(work) }
}

/** Vault status polling, metadata-only integration bridges and the isolated vault view. */
export class VaultViewIpc implements MainProcessIpcStep {
  readonly name = 'vault-view';
  private readonly inFlightOpens = new Map<string, VaultViewOpenAttempt>();

  async register(ctx: MainProcessIpcContext): Promise<void> {
    const { ipc, window, vaultViewManager } = ctx;
    const policy = new VaultIpcInputPolicy(window);
    const ownerAccountBridge = new OwnerVaultIntegrationAccountBridge();

    // ── Vault: key management IPC handlers (main-process only — safeStorage) ──
    const { getVaultKeyService } = await import('@pkg/agent/services/VaultKeyService');
    const vaultKey = getVaultKeyService();

    ctx.vaultKey = vaultKey;
    const vaultStatus = new VaultStatusMonitor({
      client: async() => {
        const { getDesktopVaultClient } = await import('@pkg/agent/services/DesktopVaultClient');

        return getDesktopVaultClient();
      },
      lifecycleVaultUnlocked: () => getServiceLifecycleManager().isVaultUnlocked(),
      refreshMasterCache:     () => vaultKey.refreshMasterCache(),
      publish:                unlocked => { if (!unlocked) vaultViewManager.destroy(); return ctx.vaultState.publish(unlocked) },
      hasActiveVaultView:     () => vaultViewManager.hasActiveOwner(),
    });

    ctx.vaultStatus = vaultStatus;

    ipc.handle('vault:status', () => vaultStatus.refresh());

    // Narrow account-edit bridge: calls the existing owner-authenticated human Vault
    // item API inside a temporary isolated renderer. Only the item revision returns.
    ipc.handle('vault:integration-account-revision', async(
      event: Electron.IpcMainInvokeEvent,
      input: { integrationId: string; accountId: string },
    ) => {
      const ownerWindow = this.requireMainAccountEditor(event, window);
      return ownerAccountBridge.readRevision(ownerWindow, input);
    });

    ipc.handle('vault:save-integration-account', async(
      event: Electron.IpcMainInvokeEvent,
      input: unknown,
    ) => {
      const ownerWindow = this.requireMainAccountEditor(event, window);
      return ownerAccountBridge.save(ownerWindow, input);
    });

    // Narrow metadata-only bridge for renderer integration settings. The broker
    // response is pre-sanitized by the vault and contains no credential fields.
    ipc.handle('vault:integration-metadata', async(
      event: Electron.IpcMainInvokeEvent,
      input: { integrationId: string; accountId?: string },
    ) => {
      policy.requireTrustedVaultRenderer(event);
      const integrationId = policy.metadataId(input?.integrationId, 'integrationId');
      const accountId = input?.accountId === undefined ? undefined : policy.metadataId(input.accountId, 'accountId');
      const { configuredVaultBrokerProvider } = await import('@pkg/vault-broker');
      return configuredVaultBrokerProvider.requireConfiguredCredentialBroker().integrationMetadata(integrationId, accountId);
    });

    ipc.handle('vault:integration-active-account', async(
      event: Electron.IpcMainInvokeEvent,
      input: { integrationId: string; accountId: string },
    ) => {
      policy.requireTrustedVaultRenderer(event);
      const integrationId = policy.metadataId(input?.integrationId, 'integrationId');
      const accountId = policy.metadataId(input?.accountId, 'accountId');
      const { configuredVaultBrokerProvider } = await import('@pkg/vault-broker');
      return configuredVaultBrokerProvider.requireConfiguredCredentialBroker().setActiveIntegrationAccount(integrationId, accountId);
    });

    // First OAuth sign-in: the vault creates the empty account it will store
    // the tokens in. Label only crosses; tokens never leave the vault.
    ipc.handle('vault:integration-oauth-account', async(
      event: Electron.IpcMainInvokeEvent,
      input: { integrationId: string; accountId: string; label?: string },
    ) => {
      policy.requireTrustedVaultRenderer(event);
      const integrationId = policy.metadataId(input?.integrationId, 'integrationId');
      const accountId = policy.metadataId(input?.accountId, 'accountId');
      const label = typeof input?.label === 'string' ? input.label.slice(0, 120) : '';
      const { configuredVaultBrokerProvider } = await import('@pkg/vault-broker');
      const client = configuredVaultBrokerProvider.getConfiguredApprovalClient();
      if (!client) throw new Error('Desktop vault service is unavailable');
      return client.ensureOAuthAccount(integrationId, accountId, label);
    });

    ipc.handle('vault:view-open', async(
      event: Electron.IpcMainInvokeEvent,
      bounds: Electron.Rectangle,
      hint?: VaultViewOpenHint,
    ) => {
      const parentWindow = agentWindowFromSender(event.sender) ?? (window.getWindow('main-agent')?.webContents === event.sender ? window.getWindow('main-agent') : null);
      if (!parentWindow || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted vault view caller');
      const ownerId = typeof hint?.ownerId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(hint.ownerId) ? hint.ownerId : undefined;
      if (!ownerId) throw new Error('Invalid vault view owner');
      const requestKey = `${ parentWindow.id }:${ ownerId }`;
      const startedAt = performance.now();
      const pending = this.inFlightOpens.get(requestKey);
      if (pending && hint?.retry !== true) {
        this.logOpenExit('duplicate open deduplicated', startedAt);
        return pending.promise;
      }
      if (pending) {
        this.inFlightOpens.delete(requestKey);
        pending.cancel();
        this.logOpenExit('open retry superseded prior request', pending.startedAt);
      }
      const attempt = new VaultViewOpenAttempt(startedAt);
      attempt.promise = this.openView(ctx, policy, vaultStatus, event, bounds, hint, parentWindow, ownerId, attempt);
      this.inFlightOpens.set(requestKey, attempt);
      try {
        return await attempt.promise;
      } catch (error) {
        this.logOpenExit('vault open failed', startedAt);
        throw error;
      } finally {
        if (this.inFlightOpens.get(requestKey) === attempt) this.inFlightOpens.delete(requestKey);
      }
    });

    ipc.handle('vault:view-owned', (event: Electron.IpcMainInvokeEvent, ownerId: string) => {
      const senderWindow = agentWindowFromSender(event.sender) ?? (window.getWindow('main-agent')?.webContents === event.sender ? window.getWindow('main-agent') : null);
      if (!senderWindow || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted vault view caller');
      return vaultViewManager.hasOwnerView(senderWindow, ownerId);
    });

    ipc.handle('vault:view-theme', async(event: Electron.IpcMainInvokeEvent, ownerId: string, theme: unknown) => {
      const senderWindow = agentWindowFromSender(event.sender) ?? (window.getWindow('main-agent')?.webContents === event.sender ? window.getWindow('main-agent') : null);
      if (!senderWindow || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted vault theme caller');
      await vaultViewManager.setTheme(ownerId, theme, senderWindow);
    });

    ipc.handle('vault:view-bounds', async(event: Electron.IpcMainInvokeEvent, ownerId: string, bounds: Electron.Rectangle) => {
      const senderWindow = agentWindowFromSender(event.sender) ?? (window.getWindow('main-agent')?.webContents === event.sender ? window.getWindow('main-agent') : null);
      if (!senderWindow || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted vault view caller');
      vaultViewManager.setBounds(ownerId, bounds, senderWindow);
    });

    ipc.handle('vault:view-hide', async(event: Electron.IpcMainInvokeEvent, ownerId: string) => {
      const senderWindow = agentWindowFromSender(event.sender) ?? (window.getWindow('main-agent')?.webContents === event.sender ? window.getWindow('main-agent') : null);
      if (!senderWindow || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted vault view caller');
      const requestKey = `${ senderWindow.id }:${ ownerId }`;
      const pending = this.inFlightOpens.get(requestKey);
      if (pending) {
        this.inFlightOpens.delete(requestKey);
        pending.cancel();
        this.logOpenExit('vault view hidden while opening', pending.startedAt);
      }
      vaultViewManager.hide(ownerId, senderWindow);
      vaultStatus.viewHidden();
    });
  }

  private async openView(
    ctx: MainProcessIpcContext,
    policy: VaultIpcInputPolicy,
    vaultStatus: VaultStatusMonitor,
    event: Electron.IpcMainInvokeEvent,
    bounds: Electron.Rectangle,
    hint: VaultViewOpenHint | undefined,
    parentWindow: Electron.BrowserWindow,
    ownerId: string,
    attempt: VaultViewOpenAttempt,
  ): Promise<VaultViewOpenResult> {
    const openStartedAt = attempt.startedAt;
    const { vaultViewManager } = ctx;
    const tabViewManager = ctx.tabs();
    const internalTabViews = InternalTabViewManager.getInstance();
    const tabHostView = internalTabViews.hostViewForSender(event.sender);
    const reservation = vaultViewManager.reserve(parentWindow, ownerId);
    const waitStartedAt = performance.now();
    let waitUntilStartedMs = 0;

    try {
      try {
        await getServiceLifecycleManager().waitUntilStarted('vault', VAULT_VIEW_READY_TIMEOUT_MS, attempt.signal);
      } catch (error) {
        if (attempt.aborted) {
          this.logOpenExit('open aborted while waiting for vault service', openStartedAt);
          return { state: 'cancelled' };
        }
        if (!vaultViewManager.isCurrent(reservation)) {
          this.logOpenExit('reservation superseded while waiting for vault service', openStartedAt);
          return { state: 'cancelled' };
        }
        vaultViewManager.hide(ownerId, parentWindow);
        this.logOpenExit('vault service readiness failed', openStartedAt);
        throw error;
      }
      waitUntilStartedMs = Math.round(performance.now() - waitStartedAt);
      if (!vaultViewManager.isCurrent(reservation)) {
        this.logOpenExit('reservation superseded after vault service became ready', openStartedAt);
        return { state: 'cancelled' };
      }

      const { getDesktopVaultClient } = await import('@pkg/agent/services/DesktopVaultClient');
      if (!vaultViewManager.isCurrent(reservation)) {
        this.logOpenExit('reservation superseded before session creation', openStartedAt);
        return { state: 'cancelled' };
      }

      const popupTabId = hint?.surface === 'popup' && typeof hint.tabId === 'string' ? hint.tabId : undefined;
      const popupOrigin = popupTabId ? tabViewManager.getTrustedMainFrameOrigin(popupTabId) ?? undefined : undefined;
      // The container can be recreated right after the lifecycle reports it started;
      // ride out that window instead of surfacing a raw connection error.
      const { retryTransientVault } = await import('@pkg/utils/vaultTransient');
      const createViewStartedAt = performance.now();
      let createViewMs = 0;
      const createViewPromise = vaultViewManager.prepareView(parentWindow).then(() => {
        createViewMs = Math.round(performance.now() - createViewStartedAt);
      });
      const sessionStartedAt = performance.now();
      let createHumanSessionMs = 0;
      const humanSessionPromise = retryTransientVault(
        () => getDesktopVaultClient().createHumanSession(
          popupTabId && popupOrigin ? { tabId: popupTabId, origin: popupOrigin } : undefined,
        ),
        { shouldContinue: () => !attempt.aborted && vaultViewManager.isCurrent(reservation) },
      ).then(session => {
        createHumanSessionMs = Math.round(performance.now() - sessionStartedAt);
        return session;
      });

      let humanSession: Awaited<typeof humanSessionPromise>;
      try {
        [humanSession] = await attempt.whileActive(Promise.all([humanSessionPromise, createViewPromise]));
      } catch (error) {
        if (attempt.aborted) {
          // A hidden owner's renderer preparation may never settle; do not wait on it.
          this.logOpenExit('open aborted while preparing vault view', openStartedAt);
          return { state: 'cancelled' };
        }
        try {
          // A failed session must not pin the open to a renderer preparation that never settles.
          await attempt.whileActive(createViewPromise.catch(() => undefined));
        } catch {
          this.logOpenExit('open aborted while preparing vault view', openStartedAt);
          return { state: 'cancelled' };
        }
        if (!vaultViewManager.isCurrent(reservation)) {
          this.logOpenExit('reservation superseded while preparing vault view', openStartedAt);
          return { state: 'cancelled' };
        }
        vaultViewManager.hide(ownerId, parentWindow);
        this.logOpenExit('vault session or view preparation failed', openStartedAt);
        throw error;
      }
      if (!vaultViewManager.isCurrent(reservation)) {
        this.logOpenExit('reservation superseded before view show', openStartedAt);
        return { state: 'cancelled' };
      }

      const target = new URL(humanSession.url);
      const integrationId = this.safeMetadata(hint?.integrationId);
      const accountId = this.safeMetadata(hint?.accountId);
      if (integrationId) target.searchParams.set('integration', integrationId);
      if (accountId) target.searchParams.set('account', accountId);
      if (hint?.restoreFiles === true) target.searchParams.set('restoreFiles', '1');
      // Public form layout for the vault's guided "Connect" screen (labels, hints, setup notes; no values).
      const connect = integrationId && !accountId ? policy.sanitizeConnectSpec(hint?.connect) : undefined;
      if (connect) {
        const fragment = new URLSearchParams(target.hash.slice(1));
        fragment.set('connect', Buffer.from(JSON.stringify(connect)).toString('base64url'));
        target.hash = fragment.toString();
      }
      if (hint?.surface === 'popup') {
        target.pathname = '/vault/popup.html';
        if (popupOrigin) target.searchParams.set('site', new URL(popupOrigin).hostname);
      }
      if (tabHostView && agentWindowFromSender(event.sender) !== parentWindow) {
        if (vaultViewManager.isCurrent(reservation)) vaultViewManager.hide(ownerId, parentWindow);
        this.logOpenExit('vault tab host no longer belongs to its window', openStartedAt);
        return { state: 'cancelled' };
      }

      let loadURLMs = 0;
      const opened = await vaultViewManager.show(
        reservation,
        parentWindow,
        target.toString(),
        bounds,
        tabHostView ? {
          observeLayout: listener => internalTabViews.observeHostLayout(event.sender, listener),
          onDisposed: listener => agentWindowFromSender(event.sender) === parentWindow
            ? internalTabViews.onHostDisposed(event.sender, listener)
            : null,
        } : undefined,
        hint?.theme,
        undefined,
        { requestedAt: openStartedAt, waitUntilStartedMs, createHumanSessionMs, createViewMs, onLoadURLComplete: durationMs => { loadURLMs = durationMs } },
        attempt.signal,
      );
      if (!opened && attempt.aborted) {
        this.logOpenExit('open aborted while loading vault view', openStartedAt);
        return { state: 'cancelled' };
      }
      if (!opened) {
        if (vaultViewManager.isCurrent(reservation)) vaultViewManager.hide(ownerId, parentWindow);
        this.logOpenExit('vault view was cancelled before attach', openStartedAt);
        return { state: 'cancelled' };
      }
      vaultViewManager.setSessionExpiry(parentWindow.id, humanSession.expiresAt);
      vaultStatus.startPolling();
      console.info(`[VaultView] IPC open timing waitUntilStarted=${ waitUntilStartedMs }ms createHumanSession=${ createHumanSessionMs }ms createView=${ createViewMs }ms loadURL=${ loadURLMs }ms total=${ Math.round(performance.now() - openStartedAt) }ms`);
      return { state: 'opened', expiresAt: humanSession.expiresAt };
    } catch (error) {
      if (vaultViewManager.isCurrent(reservation)) vaultViewManager.hide(ownerId, parentWindow);
      throw error;
    }
  }

  /** Logs bounded lifecycle metadata only; never log URLs, query/fragment or error text. */
  private logOpenExit(reason: VaultOpenExitReason, startedAt: number): void {
    console.info(`[VaultView] IPC open cancelled reason=${ reason } elapsedMs=${ Math.max(0, Math.round(performance.now() - startedAt)) }`);
  }

  /** Account saves are owner-only; agent windows may read safe metadata but cannot mutate an account. */
  private requireMainAccountEditor(
    event: Electron.IpcMainInvokeEvent,
    windows: MainProcessIpcContext['window'],
  ): Electron.BrowserWindow {
    const mainWindow = windows.getWindow('main-agent');
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
        event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Untrusted integration account editor caller');
    }
    return mainWindow;
  }

  private safeMetadata(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value) ? value : undefined;
  }
}
