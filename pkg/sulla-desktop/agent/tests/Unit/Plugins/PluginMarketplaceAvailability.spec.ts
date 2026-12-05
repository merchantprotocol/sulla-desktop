/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { PluginMarketplaceAvailability } from '@pkg/components/plugins/install/PluginMarketplaceAvailability';

describe('PluginMarketplaceAvailability', () => {
  const availability = new PluginMarketplaceAvailability();

  // risk: permissions/policy — unreviewed marketplace submissions must not become installable.
  it.each(['pending', 'rejected', 'draft', 'unknown', ''])('rejects %s listings', status => {
    expect(availability.isInstallable({ kind: 'plugin', status })).toBe(false);
  });

  // risk: permissions/policy — only live plugin listings are offered for installation.
  it('accepts an approved live plugin and rejects another marketplace kind', () => {
    expect(availability.isInstallable({ kind: 'plugin', status: 'approved' })).toBe(true);
    expect(availability.isInstallable({ kind: 'integration', status: 'approved' })).toBe(false);
    expect(availability.isInstallable({ kind: 'plugin', approved: false })).toBe(false);
    expect(availability.isInstallable({ kind: 'plugin', approved: 'false' })).toBe(false);
  });
});
