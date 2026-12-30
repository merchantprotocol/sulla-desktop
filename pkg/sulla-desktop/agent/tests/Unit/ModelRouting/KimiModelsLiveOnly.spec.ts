// SPDX-License-Identifier: GPL-2.0-or-later
// Kimi's model picker lists the Sulla Cloud shared catalog, the listing authority for public
// providers; there is no per-account live discovery or bundled fallback list any more.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ listModels: vi.fn() }));
vi.mock('../../../languagemodels/sharedModelCatalog', () => ({ sharedModelCatalog: { listModels: f.listModels } }));

import { KimiModels } from '../../../integrations/select_box/KimiModels';

const context = { integrationId: 'kimi', accountId: 'kimi-owner', formValues: { region: 'international' } };

beforeEach(() => f.listModels.mockReset());

describe('Kimi model options', () => {
  it('lists the shared Cloud catalog for both ordinary and live-only reads', async() => {
    // risk: data accuracy — the picker must show exactly the Cloud catalog, never a stale bundled list.
    f.listModels.mockResolvedValue([{ id: 'moonshot-new', name: 'Moonshot New' }]);
    const expected = [{ value: 'moonshot-new', label: 'Moonshot New' }];

    await expect(new KimiModels().getOptions(context)).resolves.toEqual(expected);
    await expect(new KimiModels().getOptions({ ...context, liveOnly: true })).resolves.toEqual(expected);
    expect(f.listModels).toHaveBeenCalledTimes(2);
    expect(f.listModels).toHaveBeenCalledWith('kimi');
  });

  it('shows no public models for a custom endpoint and never asks Cloud about it', async() => {
    // risk: privacy — a private endpoint must not be substituted with, or disclosed to, the public catalog.
    await expect(new KimiModels().getOptions({ ...context, formValues: { base_url: 'https://kimi.internal.example/v1' } })).resolves.toEqual([]);
    expect(f.listModels).not.toHaveBeenCalled();
  });

  it('returns an empty list, not a fallback, when the catalog has nothing for Kimi', async() => {
    f.listModels.mockResolvedValue([]);
    await expect(new KimiModels().getOptions({ ...context, liveOnly: true })).resolves.toEqual([]);
  });
});
