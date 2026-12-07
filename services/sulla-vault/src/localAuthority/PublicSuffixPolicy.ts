// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { getDomain } from 'tldts';

/** Treat private hosting boundaries the same as ICANN public suffixes. */
export class PublicSuffixPolicy {
  registrableDomain(host: string): string | null {
    const domain = getDomain(host, { allowPrivateDomains: true });
    return domain && (host === domain || host.endsWith(`.${ domain }`)) ? domain : null;
  }
}
