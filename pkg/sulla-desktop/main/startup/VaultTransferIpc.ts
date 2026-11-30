// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash, randomUUID } from 'node:crypto';

import Logging from '@pkg/utils/logging';

import type { IntegrationService } from '@pkg/agent/services/IntegrationService';
import { AgentCredentialAccess } from '@pkg/agent/services/vaultAccessPolicy';
import type { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker/VaultBrokerServiceProvider';
import type { BrokerWebsiteLoginFillAction, LocalVaultBrokerClient } from '@pkg/vault-broker';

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

type WebsiteLoginService = Pick<IntegrationService, 'initialize' | 'getIntegrationValue'>;
type WebsiteLoginFillBroker = Pick<LocalVaultBrokerClient, 'prepareWebsiteLoginFill'>;
type AutofillTabViewManager = Pick<BrowserTabViewManager, 'getWebContents' | 'executeJavaScript'>;

/**
 * Shared implementation for the existing vault:autofill IPC handler and the
 * in-process agent tool. Metadata policy and origin validation stay in the
 * main process; the vault prepares a page-encrypted action for the final fill.
 */
export class WebsiteLoginAutofillHandler {
  constructor(
    private readonly serviceProvider: () => WebsiteLoginService,
    private readonly tabViewManager: AutofillTabViewManager,
    private readonly vaultIsUnlocked: () => boolean,
    private readonly credentialAccess: AgentCredentialAccess = new AgentCredentialAccess(),
    private readonly brokerProvider: () => WebsiteLoginFillBroker = () => configuredVaultBrokerProvider.requireConfiguredCredentialBroker(),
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

      // The renderer creates the private half and only returns its public JWK.
      // The vault encrypts the credential for that key; the main process relays
      // only ciphertext into the page and receives a boolean from the fill.
      const keySlot = `__sullaVaultFill_${ randomUUID().replace(/-/g, '') }`;
      let keyConsumed = false;
      try {
        const publicKey = await this.tabViewManager.executeJavaScript(tabId, this.buildKeySetupScript(keySlot, savedOrigin));
        if (!this.isPublicKey(publicKey)) return this.finish(accountId, true, false);

        const action = await this.brokerProvider().prepareWebsiteLoginFill(
          accountId,
          publicKey,
          input.displayNameCandidate,
        );
        if (!this.isPreparedAction(action)) return this.finish(accountId, true, false);

        // Do not use a key created for one page if navigation occurred while the
        // vault prepared the encrypted payload.
        if (this.originFrom(webContents.getURL()) !== savedOrigin) return this.finish(accountId, true, false);

        const executionResult = await this.tabViewManager.executeJavaScript(
          tabId,
          this.buildFillScript(keySlot, savedOrigin, action),
        );
        keyConsumed = true;

        return this.finish(accountId, true, executionResult === true, action.accountNameSafe);
      } finally {
        if (!keyConsumed) await this.discardPageKey(tabId, keySlot);
      }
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

  private isPublicKey(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const key = value as Record<string, unknown>;
    return key.kty === 'RSA' && key.alg === 'RSA-OAEP-256' && typeof key.n === 'string' && typeof key.e === 'string';
  }

  private isPreparedAction(value: unknown): value is BrokerWebsiteLoginFillAction {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const action = value as Partial<BrokerWebsiteLoginFillAction>;
    const encoded = (candidate: unknown, maxLength: number) => typeof candidate === 'string' &&
      candidate.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(candidate);
    return action.version === 1 && encoded(action.encryptedKey, 2_048) && encoded(action.iv, 64) &&
      encoded(action.ciphertext, 600_000) && typeof action.accountNameSafe === 'boolean';
  }

  private async discardPageKey(tabId: string, keySlot: string): Promise<void> {
    try {
      await this.tabViewManager.executeJavaScript(tabId, `delete window[${ JSON.stringify(keySlot) }]; true;`);
    } catch {
      // Key disposal must not expose a page result or a potentially sensitive error.
    }
  }

  /** Returns a public JWK only; the private key never crosses the renderer boundary. */
  private buildKeySetupScript(keySlot: string, origin: string): string {
    return `
      (async function() {
        var keySlot = ${ JSON.stringify(keySlot) };
        try {
          var bridge = window.sullaBridge;
          if (window.location.origin !== ${ JSON.stringify(origin) } || !window.crypto || !window.crypto.subtle ||
              !bridge || typeof bridge.detectLoginForm !== 'function' || typeof bridge.setValue !== 'function') return null;
          var form = bridge.detectLoginForm();
          if (!form || !form.hasLoginForm || !form.usernameHandle || !form.passwordHandle) return null;
          var pair = await window.crypto.subtle.generateKey({
            name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'
          }, false, ['encrypt', 'decrypt']);
          Object.defineProperty(window, keySlot, { configurable: true, enumerable: false, value: pair.privateKey });
          try {
            return await window.crypto.subtle.exportKey('jwk', pair.publicKey);
          } catch {
            delete window[keySlot];
            return null;
          }
        } catch {
          return null;
        }
      })();
    `;
  }

  /** Decrypts only inside the target page and returns the bridge's boolean. */
  private buildFillScript(keySlot: string, origin: string, action: BrokerWebsiteLoginFillAction): string {
    const encryptedAction = JSON.stringify({
      version: action.version,
      encryptedKey: action.encryptedKey,
      iv: action.iv,
      ciphertext: action.ciphertext,
    });
    return `
      (async function() {
        var keySlot = ${ JSON.stringify(keySlot) };
        var privateKey = window[keySlot];
        try { delete window[keySlot]; } catch {}
        var aesKey = null;
        var wrappedKey = null;
        var iv = null;
        var encrypted = null;
        var plaintextBytes = null;
        var plaintext = '';
        var credentials = null;
        try {
          if (!privateKey || !window.crypto || !window.crypto.subtle || window.location.origin !== ${ JSON.stringify(origin) }) return false;
          var action = ${ encryptedAction };
          var decode = function(value) {
            var binary = window.atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
            var bytes = new Uint8Array(binary.length);
            for (var index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
            return bytes;
          };
          wrappedKey = decode(action.encryptedKey);
          iv = decode(action.iv);
          encrypted = decode(action.ciphertext);
          var rawKey = await window.crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, wrappedKey);
          aesKey = await window.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
          new Uint8Array(rawKey).fill(0);
          plaintextBytes = new Uint8Array(await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, aesKey, encrypted));
          plaintext = new TextDecoder().decode(plaintextBytes);
          credentials = JSON.parse(plaintext);
          if (!credentials || typeof credentials.username !== 'string' || !credentials.username ||
              typeof credentials.password !== 'string' || !credentials.password) return false;
          var bridge = window.sullaBridge;
          if (!bridge || typeof bridge.detectLoginForm !== 'function' || typeof bridge.setValue !== 'function') return false;
          var form = bridge.detectLoginForm();
          if (!form || !form.hasLoginForm || !form.usernameHandle || !form.passwordHandle) return false;
          var usernameOk = bridge.setValue(form.usernameHandle, credentials.username);
          var passwordOk = bridge.setValue(form.passwordHandle, credentials.password);
          return Boolean(usernameOk && passwordOk);
        } catch {
          return false;
        } finally {
          if (wrappedKey) wrappedKey.fill(0);
          if (iv) iv.fill(0);
          if (encrypted) encrypted.fill(0);
          if (plaintextBytes) plaintextBytes.fill(0);
          if (credentials && typeof credentials === 'object') {
            credentials.username = '';
            credentials.password = '';
          }
          plaintext = '';
          credentials = null;
          aesKey = null;
          privateKey = null;
        }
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
