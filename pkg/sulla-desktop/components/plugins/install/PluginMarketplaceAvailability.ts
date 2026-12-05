// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface PluginListingApproval {
  kind?: unknown;
  approved?: unknown;
  status?: unknown;
  review_status?: unknown;
  reviewStatus?: unknown;
  moderation_status?: unknown;
}

/** Fails closed for a plugin row that exposes an unapproved or unknown moderation state. */
export class PluginMarketplaceAvailability {
  private static readonly APPROVED_STATES = ['approved', 'published', 'live', 'active'] as const;

  isInstallable(listing: PluginListingApproval): boolean {
    if (listing.kind !== 'plugin' || listing.approved === false) return false;
    if (listing.approved !== undefined && typeof listing.approved !== 'boolean') return false;
    const rawStatus = listing.status ?? listing.review_status ?? listing.reviewStatus ?? listing.moderation_status;
    if (rawStatus === undefined || rawStatus === null) return true;
    if (typeof rawStatus !== 'string') return false;
    const normalized = rawStatus.trim().toLowerCase();
    return normalized.length > 0 && PluginMarketplaceAvailability.APPROVED_STATES.includes(normalized as typeof PluginMarketplaceAvailability.APPROVED_STATES[number]);
  }
}
