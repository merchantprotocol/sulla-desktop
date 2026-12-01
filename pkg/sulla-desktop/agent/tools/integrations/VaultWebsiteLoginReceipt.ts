// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

/**
 * Tells the creating agent how to reuse a login it just saved. Vault stores an
 * http(s) URL as a website login on the creator's allow-list; this text names
 * only the site origin, never the username or the secret.
 */
export class VaultWebsiteLoginReceipt {
  constructor(private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata()) {}

  reuseHint(url: unknown): string {
    const origin = this.websiteLoginMetadata.originFrom(url);
    if (!origin) return '';
    return ` It is a website login for ${ origin }: you can see it with vault/list and fill it with vault/autofill (origin "${ origin }" and the tab's assetId). Other agents can use it only after the human adds them to its allow-list.`;
  }
}
