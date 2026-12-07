// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Readable text for a vault/autofill refusal. It names only the site origin and
 * the reason code, never an account id, username or secret.
 */
export class VaultAutofillRefusalText {
  messageFor(reason: string, origin: string, details: { siteMatchFailureReason?: string; itemId?: string } = {}): string {
    const site = origin && origin !== 'unknown' ? origin : 'this site';
    return `${ this.sentenceFor(reason, site, details) } (reason: ${ reason })`;
  }

  private sentenceFor(reason: string, site: string, details: { siteMatchFailureReason?: string; itemId?: string }): string {
    switch (reason) {
    case 'policy_denied':
      return `Not allowed: this agent may not autofill the saved login for ${ site }. The human can add this agent to that login's allow-list in the vault.`;
    case 'not_found':
      return `No matching login: there is no saved website login for ${ site } that this agent may autofill. Check vault/list, or save one with vault/create_password (url and username).`;
    case 'missing_url':
      return `No matching login: the saved login has no website address, so it cannot be matched to ${ site }.`;
    case 'origin_mismatch':
      return `Wrong site: the page's host does not match the saved login for ${ site }${ this.siteMismatchDetails(details) }.`;
    case 'origin_changed':
      return `Page changed: the tab left ${ site } while the login was being filled, so nothing was filled. Open the login page again and retry.`;
    case 'page_scripted':
      return `Page is not eligible: arbitrary JavaScript has already run in this document, so the saved login was not filled. Reload the page, then retry.`;
    case 'fill_in_progress':
      return 'Busy: another autofill is already running in this tab. Wait for it to finish, then try again.';
    case 'screen_recording_active':
      return 'A screen recording is active. Finish it before filling this login.';
    case 'fill_failed':
      return `Fill failed: no login form on the page for ${ site } could be filled.`;
    case 'incomplete':
      return `The selected website login is incomplete and cannot be autofilled for ${ site }${ this.itemSuffix(details) }.`;
    case 'approval_required':
      return `This website login requires one-use owner approval before autofill on ${ site }.`;
    case 'vault_locked':
      return 'Vault locked: unlock the vault, then try again.';
    case 'tab_unavailable':
      return 'Tab not found: assetId does not match an open browser tab.';
    case 'invalid_request':
      return 'Invalid request: assetId (the browser tab to fill) is required.';
    default:
      return `Vault unavailable: the saved login for ${ site } could not be read. Try again.`;
    }
  }

  private itemSuffix(details: { itemId?: string }): string {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(details.itemId ?? '') ? ` (saved login item ${ details.itemId })` : '';
  }

  private siteMismatchDetails(details: { siteMatchFailureReason?: string; itemId?: string }): string {
    const reasons = ['different host', 'http not allowed', 'port differs', 'saved site is a wildcard over a public suffix', 'invalid wildcard pattern'];
    const reason = reasons.includes(details.siteMatchFailureReason ?? '') ? details.siteMatchFailureReason : undefined;
    const itemId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(details.itemId ?? '')
      ? details.itemId
      : undefined;
    const parts = [reason ? `refused because ${ reason }` : '', itemId ? `saved login item ${ itemId }` : ''].filter(Boolean);
    return parts.length ? ` (${ parts.join('; ') })` : '';
  }
}
