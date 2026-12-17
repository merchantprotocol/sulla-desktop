// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const NATIVE_OAUTH_INTEGRATIONS: Readonly<Record<string, true>> = Object.freeze({
  birch: true,
  gmail: true,
  google_drive: true,
  cloudflare: true,
  codex: true,
  grok: true,
  openai: true,
  robinhood: true,
  quickbooks: true,
});

/** Classifies integrations whose first OAuth sign-in may create an empty Vault account. */
export class OAuthPolicy {
  static isNativeIntegration(integrationId: string): boolean {
    return Object.prototype.hasOwnProperty.call(NATIVE_OAUTH_INTEGRATIONS, integrationId);
  }
}

export function isNativeOAuthIntegration(integrationId: string): boolean {
  return OAuthPolicy.isNativeIntegration(integrationId);
}
