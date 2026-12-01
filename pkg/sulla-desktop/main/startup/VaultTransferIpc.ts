// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '@pkg/utils/logging';

import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';
import { VaultIpcInputPolicy } from './VaultIpcInputPolicy';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { WebsiteLoginAutofillHandler } from './WebsiteLoginAutofillHandler';

export { WebsiteLoginAutofillHandler };
export type { WebsiteLoginAutofillInput, WebsiteLoginAutofillResult } from './WebsiteLoginAutofillHandler';

const console = Logging.sulla;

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
