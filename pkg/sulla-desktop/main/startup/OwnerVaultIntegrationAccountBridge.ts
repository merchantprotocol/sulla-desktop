// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type Electron from 'electron';

import { VaultRendererFactory } from '@pkg/window/VaultRendererFactory';
import type { CreatedVaultView } from '@pkg/window/VaultRendererFactory';

interface IntegrationAccountReference {
  integrationId: string;
  accountId: string;
}

interface IntegrationAccountSave extends IntegrationAccountReference {
  expectedRevision: number;
  values: Record<string, string>;
  deletedProperties: string[];
  accountLabel?: string;
}

interface HumanSession {
  url: string;
  phase: string;
}

/** Sends only owner-approved form deltas through the isolated human Vault UI. */
export class OwnerVaultIntegrationAccountBridge {
  constructor(
    private readonly createHumanSession: () => Promise<HumanSession> = async() => {
      const { getDesktopVaultClient } = await import('@pkg/agent/services/DesktopVaultClient');
      return getDesktopVaultClient().createHumanSession();
    },
    private readonly createRenderer: (window: Electron.BrowserWindow) => Promise<CreatedVaultView> = window => VaultRendererFactory.create(window),
  ) {}

  async readRevision(window: Electron.BrowserWindow, input: unknown): Promise<{ revision: number }> {
    const reference = this.accountReference(input);
    try {
      // Read the owner-scoped item's revision through the isolated Vault renderer.
      // Broker metadata can include credential properties at Full access; this path
      // returns only the revision and never loads those values into the main process.
      const result = await this.runInHumanVault(window, { operation: 'revision', ...reference }) as { revision?: unknown };
      if (!Number.isSafeInteger(result?.revision) || Number(result.revision) < 1) {
        throw new Error('The Vault could not confirm this account revision.');
      }
      return { revision: Number(result.revision) };
    } catch (error) {
      throw this.safeError(error);
    }
  }

  async save(window: Electron.BrowserWindow, input: unknown): Promise<{ revision: number }> {
    const request = this.saveRequest(input);
    const result = await this.runInHumanVault(window, { operation: 'save', ...request }) as { revision?: unknown };
    if (!Number.isSafeInteger(result?.revision) || Number(result.revision) <= request.expectedRevision) {
      throw new Error('The Vault did not confirm the account save.');
    }
    return { revision: Number(result.revision) };
  }

  private async runInHumanVault(window: Electron.BrowserWindow, request: Record<string, unknown>): Promise<unknown> {
    const session = await this.createHumanSession().catch(() => {
      throw new Error('The Vault is unavailable. Unlock it and try again.');
    });
    if (session.phase !== 'unlocked') throw new Error('Unlock Vault before editing this account.');

    let created: CreatedVaultView | undefined;
    try {
      created = await this.createRenderer(window);
      await created.view.webContents.loadURL(session.url);
      const requestLiteral = JSON.stringify(JSON.stringify(request));
      const script = `Promise.resolve(globalThis.__sullaVaultOwnerAccountBridgeReady).then(() => {
        const bridge = globalThis.__sullaVaultOwnerAccountBridge;
        if (typeof bridge !== 'function') throw new Error('The isolated Vault editor is unavailable.');
        return bridge(${ requestLiteral });
      })`;
      return await created.view.webContents.executeJavaScript(script, true);
    } catch (error) {
      throw this.safeError(error);
    } finally {
      await this.dispose(created);
    }
  }

  private accountReference(input: unknown): IntegrationAccountReference {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('The account reference is invalid.');
    const value = input as Record<string, unknown>;
    const safeId = (candidate: unknown): candidate is string =>
      typeof candidate === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(candidate);
    if (!safeId(value.integrationId) || !safeId(value.accountId)) throw new Error('The account reference is invalid.');
    return { integrationId: value.integrationId, accountId: value.accountId };
  }

  private saveRequest(input: unknown): IntegrationAccountSave {
    const reference = this.accountReference(input);
    const value = input as Record<string, unknown>;
    if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1) {
      throw new Error('The account revision is invalid.');
    }
    if (!value.values || typeof value.values !== 'object' || Array.isArray(value.values)) {
      throw new Error('The account changes are invalid.');
    }
    const entries = Object.entries(value.values as Record<string, unknown>);
    if (entries.length > 200 || entries.some(([property, fieldValue]) =>
      !/^[A-Za-z0-9_.-]{1,128}$/.test(property) || typeof fieldValue !== 'string' || fieldValue.length > 100_000)) {
      throw new Error('The account changes are invalid.');
    }
    if (!Array.isArray(value.deletedProperties) || value.deletedProperties.length > 200) {
      throw new Error('The account deletions are invalid.');
    }
    const deletedProperties = new Set<string>();
    for (const property of value.deletedProperties) {
      if (typeof property !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(property) ||
          property === 'llm_access' || property === 'agents' || Object.hasOwn(value.values, property)) {
        throw new Error('The account deletions are invalid.');
      }
      deletedProperties.add(property);
    }
    let accountLabel: string | undefined;
    if (value.accountLabel !== undefined) {
      if (typeof value.accountLabel !== 'string' || !value.accountLabel.trim() || value.accountLabel.length > 120) {
        throw new Error('The account label is invalid.');
      }
      accountLabel = value.accountLabel.trim();
    }
    if (!entries.length && !deletedProperties.size && accountLabel === undefined) {
      throw new Error('There are no account changes to save.');
    }
    return {
      ...reference,
      expectedRevision: Number(value.expectedRevision),
      values: Object.fromEntries(entries) as Record<string, string>,
      deletedProperties: [...deletedProperties],
      accountLabel,
    };
  }

  private async dispose(created: CreatedVaultView | undefined): Promise<void> {
    if (!created) return;
    try {
      if (!created.view.webContents.isDestroyed()) created.view.webContents.close();
    } catch { /* the temporary renderer is already gone */ }
    try { await created.session.clearStorageData(); } catch { /* the temporary session is already gone */ }
    try { await created.session.clearCache(); } catch { /* the temporary session is already gone */ }
  }

  private safeError(error: unknown): Error {
    const message = error instanceof Error ? error.message : '';
    if (message === 'This account changed while you were editing it. Reload and try again.' ||
        message === 'This integration account is no longer available.' ||
        message === 'This integration account is ambiguous. Reload and try again.' ||
        message === 'The Vault did not confirm the account save.' ||
        message === 'The Vault could not confirm this account revision.' ||
        message === 'There are no account changes to save.' ||
        message === 'Unlock Vault before editing this account.' ||
        message === 'The Vault is unavailable. Unlock it and try again.') return new Error(message);
    if (message.includes('Vault item changed; reload and retry')) {
      return new Error('This account changed while you were editing it. Reload and try again.');
    }
    if (message.includes('Vault is locked') || message.includes('session is missing') || message.includes('CSRF')) {
      return new Error('Unlock Vault before editing this account.');
    }
    return new Error('Could not save this integration account. Check that Vault is unlocked and try again.');
  }
}
