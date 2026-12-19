// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { OAuthAccountTargetResolver } from './OAuthAccountTargetResolver';

describe('OAuthAccountTargetResolver', () => {
  const resolver = new OAuthAccountTargetResolver();

  // Story: Jonathon can reconnect or edit a specific OAuth account without changing its account_id or losing its label
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1)
  // Catches: explicit accountId being overwritten, blank reconnect label clobbering existing account label, or new explicit account missing fallback label
  it('preserves explicit accountId and existing label when accountLabel is blank', () => {
    const existing = [
      { account_id: 'acme-ads', label: 'Acme Ads', connected: false },
      { account_id: 'no-label-org', label: '   ', connected: false },
    ];

    expect(resolver.resolve({
      integrationId:     'birch',
      integrationName:   'Birch',
      explicitAccountId: '  acme-ads  ',
      accountLabel:      '',
      existingAccounts:  existing,
    })).toEqual({
      accountId: 'acme-ads',
      label:     'Acme Ads',
    });

    expect(resolver.resolve({
      integrationId:     'birch',
      integrationName:   'Birch',
      explicitAccountId: 'acme-ads',
      accountLabel:      'Acme Ads Renamed',
      existingAccounts:  existing,
    })).toEqual({
      accountId: 'acme-ads',
      label:     'Acme Ads Renamed',
    });

    expect(resolver.resolve({
      integrationId:     'birch',
      integrationName:   'Birch',
      explicitAccountId: 'no-label-org',
      accountLabel:      '',
      existingAccounts:  existing,
    })).toEqual({
      accountId: 'no-label-org',
      label:     'no-label-org',
    });

    expect(resolver.resolve({
      integrationId:     'birch',
      integrationName:   'Birch',
      explicitAccountId: 'fresh-explicit',
      accountLabel:      '',
      existingAccounts:  existing,
    })).toEqual({
      accountId: 'fresh-explicit',
      label:     'Birch OAuth',
    });
  });

  // Story: Jonathon can add multiple labeled Birch organizations without overwriting connected accounts while reusing disconnected slots
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1)
  // Catches: non-empty label clobbering an existing connected slot, failing to reuse a matching disconnected slot, or producing invalid accountIds
  it('slugifies non-empty labels, reuses matching disconnected slots, and appends collision-safe suffixes for connected slots', () => {
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     'Acme Ads US!',
      existingAccounts: [],
    })).toEqual({
      accountId: 'acme-ads-us',
      label:     'Acme Ads US!',
    });

    // Reuses matching disconnected slot (preserving original casing of account_id).
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     'Acme Ads',
      existingAccounts: [
        { account_id: 'Acme-Ads', label: 'Acme Ads', connected: false },
      ],
    })).toEqual({
      accountId: 'Acme-Ads',
      label:     'Acme Ads',
    });

    // Appends -2, then -3 when connected slot and -2 already exist.
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     'Acme Ads',
      existingAccounts: [
        { account_id: 'acme-ads', label: 'Acme Ads', connected: true },
      ],
    })).toEqual({
      accountId: 'acme-ads-2',
      label:     'Acme Ads',
    });

    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     'Acme Ads',
      existingAccounts: [
        { account_id: 'acme-ads', label: 'Acme Ads', connected: true },
        { account_id: 'acme-ads-2', label: 'Acme Ads', connected: true },
      ],
    })).toEqual({
      accountId: 'acme-ads-3',
      label:     'Acme Ads',
    });

    // Pure punctuation label falls back to safePrefix ('birch') and deduplicates if occupied.
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     '!!!',
      existingAccounts: [
        { account_id: 'birch', label: 'Birch', connected: true },
      ],
    })).toEqual({
      accountId: 'birch-2',
      label:     '!!!',
    });
  });

  // Story: Jonathon can leave the Birch label blank when adding or retrying organizations without clobbering connected oauth or losing a lone disconnected org label
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1)
  // Catches: blank-label Birch OAuth overwriting connected oauth, creating a duplicate slot instead of reusing a lone disconnected org, or failing to allocate birch-2/birch-3
  it('handles blank label on multi-org Birch: reuses lone disconnected non-oauth, uses oauth when free/disconnected, and allocates birch-2/birch-3 when oauth is connected', () => {
    // 1. Lone disconnected non-oauth account is reused with its existing label preserved.
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     '',
      existingAccounts: [
        { account_id: 'agency-west', label: 'Agency West', connected: false },
      ],
    })).toEqual({
      accountId: 'agency-west',
      label:     'Agency West',
    });

    // 2. Multiple disconnected non-oauth accounts do not guess — fall back to oauth.
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     '',
      existingAccounts: [
        { account_id: 'agency-west', label: 'Agency West', connected: false },
        { account_id: 'agency-east', label: 'Agency East', connected: false },
      ],
    })).toEqual({
      accountId: 'oauth',
      label:     'Birch OAuth',
    });

    // 3. No accounts yet -> oauth.
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     '   ',
      existingAccounts: [],
    })).toEqual({
      accountId: 'oauth',
      label:     'Birch OAuth',
    });

    // 4. Disconnected oauth slot -> reused with its existing label.
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     '',
      existingAccounts: [
        { account_id: 'oauth', label: 'Primary Birch', connected: false },
      ],
    })).toEqual({
      accountId: 'oauth',
      label:     'Primary Birch',
    });

    // 5. Connected oauth -> allocates birch-2, then birch-3.
    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     '',
      existingAccounts: [
        { account_id: 'oauth', label: 'Birch OAuth', connected: true },
      ],
    })).toEqual({
      accountId: 'birch-2',
      label:     'Birch 2',
    });

    expect(resolver.resolve({
      integrationId:    'birch',
      integrationName:  'Birch',
      accountLabel:     '',
      existingAccounts: [
        { account_id: 'oauth', label: 'Birch OAuth', connected: true },
        { account_id: 'birch-2', label: 'Birch 2', connected: true },
      ],
    })).toEqual({
      accountId: 'birch-3',
      label:     'Birch 3',
    });
  });

  // Story: Non-multi-org OAuth integrations keep their existing default oauth target behavior unchanged
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1)
  // Catches: single-account OAuth integrations like Google or Slack unexpectedly allocating google-2 or reusing unrelated slots on blank label
  it('keeps blank-label oauth targeting unchanged for non-multi-org integrations like google and slack', () => {
    expect(resolver.resolve({
      integrationId:    'google',
      integrationName:  'Google',
      accountLabel:     '',
      existingAccounts: [
        { account_id: 'oauth', label: 'Work Google', connected: true },
      ],
    })).toEqual({
      accountId: 'oauth',
      label:     'Work Google',
    });

    expect(resolver.resolve({
      integrationId:    'slack',
      integrationName:  'Slack',
      accountLabel:     '',
      existingAccounts: [
        { account_id: 'team-alpha', label: 'Team Alpha', connected: false },
      ],
    })).toEqual({
      accountId: 'oauth',
      label:     'Slack OAuth',
    });
  });
});
