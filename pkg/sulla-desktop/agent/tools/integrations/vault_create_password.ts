// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { configuredVaultBrokerProvider } from '../../../vault-broker';
import type { LocalVaultBrokerClient } from '../../../vault-broker';
import { BaseTool, ToolResponse } from '../base';
import { VaultWebsiteLoginReceipt } from './VaultWebsiteLoginReceipt';

type PasswordItemBroker = Pick<LocalVaultBrokerClient, 'createItem'>;

export class VaultCreatePasswordWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly receipt: VaultWebsiteLoginReceipt = new VaultWebsiteLoginReceipt(),
    private readonly brokerProvider: () => PasswordItemBroker = () => configuredVaultBrokerProvider.requireConfiguredCredentialBroker(),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    if (!this.executionContext) throw new Error('Vault writes require a verified execution context');
    const result = await this.brokerProvider().createItem(this.executionContext, {
      title: input.title, username: input.username, password: input.password, url: input.url,
      notes: input.notes, folder: input.folder, tags: input.tags,
    });
    return { successBoolean: true, responseString: `Password saved in the vault as item ${ result.itemId }. The secret was not returned.${ this.receipt.reuseHint(input.url) }` };
  }
}
