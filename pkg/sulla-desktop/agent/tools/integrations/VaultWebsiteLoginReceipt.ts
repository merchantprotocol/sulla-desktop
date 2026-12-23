// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

/**
 * Tells the creating agent how to reuse a login it just saved. Vault stores an
 * http(s) URL as a website login on the creator's allow-list; its item UUID is
 * also the account ID used by the website-login list/autofill tools. This text
 * names only the site origin, never the username or the secret.
 */
export class VaultWebsiteLoginReceipt {
  constructor(private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata()) {}

  reuseHint(url: unknown): string {
    const origin = this.websiteLoginMetadata.originFrom(url);
    if (!origin) return '';
    return ` It is a website login for ${ origin }: its item ID is also the account_id shown by vault/list; pass that account_id to vault/autofill with the tab's assetId. If you omit account_id, autofill prefers your own login for the page's host. Its allow-list starts as just you; another agent can use it once the human adds that agent to it.`;
  }
}
