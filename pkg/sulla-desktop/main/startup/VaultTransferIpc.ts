// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

import Logging from '@pkg/utils/logging';

import type { IntegrationService } from '@pkg/agent/services/IntegrationService';
import { AgentCredentialAccess } from '@pkg/agent/services/vaultAccessPolicy';
import type { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';

import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';
import { VaultIpcInputPolicy } from './VaultIpcInputPolicy';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';

const console = Logging.sulla;

export interface WebsiteLoginAutofillInput {
  accountId?:             string;
  tabId?:                 string;
  agentId?:               string;
  origin?:                string;
  displayNameCandidate?:  string;
}

/** The main-process handler exposes only decisions, never a page result or credential. */
export interface WebsiteLoginAutofillResult {
  allowed:         boolean;
  filled:          boolean;
  accountNameSafe: boolean;
}

type WebsiteLoginService = Pick<IntegrationService, 'initialize' | 'getIntegrationValue' | 'getFormValues'>;
type AutofillTabViewManager = Pick<BrowserTabViewManager, 'getWebContents' | 'executeJavaScript'>;

/**
 * Shared implementation for the existing vault:autofill IPC handler and the
 * in-process agent tool. Credential lookup, policy, origin validation, and
 * page injection all stay on the main-process side of the boundary.
 */
export class WebsiteLoginAutofillHandler {
  constructor(
    private readonly serviceProvider: () => WebsiteLoginService,
    private readonly tabViewManager: AutofillTabViewManager,
    private readonly vaultIsUnlocked: () => boolean,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
  ) {}

  async handle(input: WebsiteLoginAutofillInput): Promise<WebsiteLoginAutofillResult> {
    const accountId = typeof input?.accountId === 'string' ? input.accountId.trim() : '';
    const tabId = typeof input?.tabId === 'string' ? input.tabId.trim() : '';
    if (!accountId || !tabId) return this.finish(accountId, true, false);

    try {
      const service = this.serviceProvider();
      await service.initialize();

      const websiteUrl = await service.getIntegrationValue('website', 'website_url', accountId);
      const savedOrigin = this.originFrom(websiteUrl?.value);
      if (!savedOrigin) return this.finish(accountId, true, false);

      if (input.origin !== undefined) {
        const requestedOrigin = this.originFrom(input.origin);
        if (!requestedOrigin || requestedOrigin !== savedOrigin) return this.finish(accountId, true, false);
      }

      const accessValue = await service.getIntegrationValue('website', 'llm_access', accountId);
      const agentsValue = await service.getIntegrationValue('website', 'agents', accountId);
      const agents = this.agentAllowListFrom(agentsValue?.value);
      const level = this.credentialAccess.levelFor({
        storedLevel: agents === null ? 'none' : accessValue?.value,
        agentId:     input.agentId?.trim() || 'sulla',
        agents:      agents === null ? undefined : agents,
      });
      if (level !== 'autofill' && level !== 'full') return this.finish(accountId, false, false);
      if (!this.vaultIsUnlocked()) return this.finish(accountId, true, false);

      // The supplied assetId must identify an existing tab exactly. No active-tab or fuzzy fallback.
      const webContents = this.tabViewManager.getWebContents(tabId);
      if (!webContents) return this.finish(accountId, true, false);

      const targetOrigin = this.originFrom(webContents.getURL());
      if (!targetOrigin || targetOrigin !== savedOrigin) return this.finish(accountId, true, false);

      // Keep the legacy main-process form read used by the existing vault:autofill
      // handler; do not resolve credentials through the agent vault client.
      const formValues = await service.getFormValues('website', accountId);
      const values: Record<string, string> = {};
      for (const value of formValues) values[value.property] = value.value;
      const username = values['username'] || '';
      const password = values['password'] || '';
      if (!username || !password) return this.finish(accountId, true, false);

      const accountNameSafe = this.isSafeAccountName(input.displayNameCandidate, accountId, username);
      const executionResult = await this.tabViewManager.executeJavaScript(tabId, this.buildFillScript(username, password));

      return this.finish(accountId, true, executionResult === true, accountNameSafe);
    } catch {
      // Neither exception messages nor the raw page result are safe to log or return.
      return this.finish(accountId, true, false);
    }
  }

  private finish(accountId: string, allowed: boolean, filled: boolean, accountNameSafe = false): WebsiteLoginAutofillResult {
    if (accountId) {
      // Legacy account IDs can encode usernames; keep the audit reference opaque.
      const accountRef = createHash('sha256').update(accountId).digest('hex').slice(0, 12);
      console.log(`[Vault] Autofill ${ filled ? 'succeeded' : 'failed' } for account ${ accountRef }`);
    }

    return { allowed, filled, accountNameSafe };
  }

  /** Parse only; AgentCredentialAccess remains the single allow-list policy gate. */
  private agentAllowListFrom(value: string | undefined): readonly string[] | null | undefined {
    if (value === undefined || value.trim() === '') return undefined;
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) && parsed.every(agentId => typeof agentId === 'string') ? parsed : null;
    } catch {
      return null;
    }
  }

  private originFrom(value: string | undefined): string | null {
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
    } catch {
      return null;
    }
  }

  private isSafeAccountName(candidate: string | undefined, accountId: string, username: string): boolean {
    const name = candidate?.trim();
    if (!name || name.toLowerCase() === accountId.toLowerCase()) return false;
    return !username.trim() || !name.toLowerCase().includes(username.trim().toLowerCase());
  }

  /** The page returns a boolean only; secret-bearing field values are never read back. */
  private buildFillScript(username: string, password: string): string {
    return `
      (function() {
        var bridge = window.sullaBridge;
        if (!bridge || typeof bridge.detectLoginForm !== 'function' || typeof bridge.setValue !== 'function') return false;
        var form = bridge.detectLoginForm();
        if (!form || !form.hasLoginForm || !form.usernameHandle || !form.passwordHandle) return false;
        var usernameOk = bridge.setValue(form.usernameHandle, ${ JSON.stringify(username) });
        var passwordOk = bridge.setValue(form.passwordHandle, ${ JSON.stringify(password) });
        return Boolean(usernameOk && passwordOk);
      })();
    `;
  }
}

/** Vault export, website credential save and autofill (legacy channels stay closed by policy). */
export class VaultTransferIpc implements MainProcessIpcStep {
  readonly name = 'vault-transfer';

  async register(ctx: MainProcessIpcContext): Promise<void> {
    const { ipc, window } = ctx;
    const tabViewManager = ctx.tabs();
    const vaultKey = ctx.vaultKeys();
    const policy = new VaultIpcInputPolicy(window);

    // ── Vault: export & import ─────────────────────────────────────────────────
    const { dialog } = await import('electron');
    const fsPromises = await import('fs/promises');

    ipc.handle('vault:export', async(event: Electron.IpcMainInvokeEvent, data: { encrypted: boolean }) => {
      policy.denyLegacyVaultIpc();
      try {
        const { getIntegrationService: getIS } = await import('@pkg/agent/services/IntegrationService');
        const service = getIS();
        await service.initialize();

        const enabled = await service.getEnabledIntegrations();
        const exportData: any[] = [];

        for (const { integrationId, accounts } of enabled) {
          for (const acct of accounts) {
            const formValues = await service.getFormValues(integrationId, acct.account_id);
            const values: Record<string, string> = {};
            for (const fv of formValues) {
              values[fv.property] = fv.value;
            }
            exportData.push({
              integrationId,
              accountId:  acct.account_id,
              label:      acct.label,
              connected:  acct.connected,
              active:     acct.active,
              values,
            });
          }
        }

        let content: string;
        let defaultName: string;

        if (data.encrypted) {
          const vault = vaultKey;
          if (!vault.isUnlocked()) {
            return { success: false, error: 'Vault is locked' };
          }
          // Self-contained: restorable on any machine with the master password
          // or recovery key, and still valid after a password change.
          const { getVaultBackupService } = await import('@pkg/agent/services/VaultBackupService');
          content = await getVaultBackupService().buildExport();
          defaultName = `sulla-vault-backup-${ new Date().toISOString().slice(0, 10) }.enc`;
        } else {
          content = JSON.stringify(exportData, null, 2);
          defaultName = `sulla-vault-export-${ new Date().toISOString().slice(0, 10) }.json`;
        }

        const senderWindow = agentWindowFromSender(event.sender);
        const result = await dialog.showSaveDialog(senderWindow!, {
          title:       data.encrypted ? 'Export Encrypted Vault Backup' : 'Export Vault (Plain Text)',
          defaultPath: defaultName,
          filters:     data.encrypted
            ? [{ name: 'Encrypted Backup', extensions: ['enc'] }]
            : [{ name: 'JSON', extensions: ['json'] }],
        });

        if (result.canceled || !result.filePath) {
          return { success: false, canceled: true };
        }

        await fsPromises.writeFile(result.filePath, content, { encoding: 'utf-8', mode: 0o600 });
        console.log(`[Vault] Exported ${ exportData.length } accounts to ${ result.filePath }`);
        return { success: true, count: exportData.length, path: result.filePath };
      } catch (err: any) {
        console.error('[Vault] Export failed:', err);
        return { success: false, error: err.message };
      }
    });

    // ── Vault: credential save & autofill IPC handlers ────────────────────────
    const { getIntegrationService: getIS } = await import('@pkg/agent/services/IntegrationService');

    const websiteLoginAutofill = new WebsiteLoginAutofillHandler(
      getIS,
      tabViewManager,
      () => vaultKey.isUnlocked(),
    );

    ipc.handle('vault:save-credential', async(_event: Electron.IpcMainInvokeEvent, data: { origin: string; username: string; password: string }) => {
      policy.denyLegacyVaultIpc();
      try {
        const service = getIS();
        await service.initialize();

        // Generate account ID from origin + username
        const accountId = (data.origin + '_' + data.username)
          .toLowerCase()
          .replace(/^https?:\/\//, '')
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, '')
          .slice(0, 200);

        // Save as a website integration account
        await service.setFormValues([
          { integration_id: 'website', account_id: accountId, property: 'website_url', value: data.origin },
          { integration_id: 'website', account_id: accountId, property: 'username', value: data.username },
          { integration_id: 'website', account_id: accountId, property: 'password', value: data.password },
          { integration_id: 'website', account_id: accountId, property: 'llm_access', value: 'autofill' },
        ]);

        // Set account label and mark as connected
        await service.setAccountLabel('website', accountId, `${ data.username } @ ${ data.origin.replace(/^https?:\/\//, '') }`);
        await service.setConnectionStatus('website', true, accountId);

        console.log(`[Vault] Saved credential for ${ data.origin } (${ data.username })`);
        return { success: true, accountId };
      } catch (err: any) {
        console.error('[Vault] Failed to save credential:', err);
        return { success: false, error: err.message };
      }
    });

    ipc.handle('vault:autofill', async(_event: Electron.IpcMainInvokeEvent, data: { tabId?: string; accountId: string }) => {
      policy.denyLegacyVaultIpc();
      return websiteLoginAutofill.handle({ accountId: data.accountId, tabId: data.tabId });
    });
  }
}
