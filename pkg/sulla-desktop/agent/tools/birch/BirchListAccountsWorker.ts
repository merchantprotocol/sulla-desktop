// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InputSchemaDef, ToolResponse } from '../base';
import { BirchToolBase } from './BirchToolBase';

/**
 * Lists configured Birch Paid Ads accounts and active pointer metadata.
 * Metadata-only; succeeds cleanly even when zero Birch accounts are connected.
 */
export class BirchListAccountsWorker extends BirchToolBase {
  private static readonly NO_CONNECTED_MESSAGE =
    'No Birch accounts connected. Connect one in Integrations -> Paid Ads -> Birch.';

  name = 'birch_list_accounts';
  description = 'List configured Birch Paid Ads accounts, showing account_id, label, connected status, and which account is active.';
  schemaDef: InputSchemaDef = {};

  protected async _validatedCall(_input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const listed = await this.getClient().listAccounts(this.executionContext);
      const accounts = Array.isArray(listed.accounts) ? listed.accounts : [];
      const hasConnectedAccount = accounts.some(account => account.connected);
      return this.formatSuccess({
        accounts,
        active_account_id: listed.active_account_id ?? null,
        count:             accounts.length,
        ...(!hasConnectedAccount ? { message: BirchListAccountsWorker.NO_CONNECTED_MESSAGE } : {}),
      });
    } catch (error) {
      return this.formatError(error, 'Failed to list Birch accounts.');
    }
  }
}
