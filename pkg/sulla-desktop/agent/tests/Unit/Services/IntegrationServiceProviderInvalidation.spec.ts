// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  notify: vi.fn(async() => undefined),
  reconcile: vi.fn(async() => undefined),
}));

vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({
    notifyProviderConnectionChanged: f.notify,
    reconcilePrimaryProvider: f.reconcile,
  }),
}));

import { IntegrationService } from '../../../services/IntegrationService';

describe('IntegrationService provider invalidation', () => {
  // Story: Jonathon sees AI provider sign-in and sign-out changes immediately in Preferences
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, review follow-up after PR #4504
  // Catches: setConnectionStatus bypassing provider last-known-good invalidation
  it('invalidates the changed AI provider after writing its connection status', async() => {
    const service = new IntegrationService();
    vi.spyOn(service, 'setIntegrationValue').mockResolvedValue({
      value_id: 1,
      integration_id: 'codex',
      account_id: 'oauth',
      property: 'connected',
      value: 'false',
      is_default: true,
      created_at: new Date(0),
      updated_at: new Date(0),
    });

    await service.setConnectionStatus('codex', false, 'oauth');

    expect(f.notify).toHaveBeenCalledWith('codex');
  });
});
