// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Parses the configured enterprise gateway as a bare HTTPS origin for relay setup. */
export class EnterpriseGatewayPolicy {
  origin(raw: string): URL {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        (url.pathname !== '' && url.pathname !== '/')) {
      throw new Error('destination_denied');
    }
    return new URL(url.origin);
  }
}

export function enterpriseGatewayOrigin(raw: string): URL {
  return new EnterpriseGatewayPolicy().origin(raw);
}
