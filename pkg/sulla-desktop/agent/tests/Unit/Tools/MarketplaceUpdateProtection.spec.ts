// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ resolve: vi.fn(), install: vi.fn() }));
vi.mock('../../../../tools/marketplace/MarketplaceClient', () => ({
  getMarketplaceClient: () => ({ resolve: f.resolve, install: f.install }),
}));

import { MarketplaceUpdateWorker } from '../../../../tools/marketplace/update';

class Harness extends MarketplaceUpdateWorker {
  run(input: unknown) { return this._validatedCall(input) }
}

describe('Marketplace update local-edit protection', () => {
  beforeEach(() => vi.clearAllMocks());

  // Story: Jonathon's Marketplace update never silently overwrites a local edit.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md review fix R1
  // Catches: update automatically passing overwrite or hiding the no-write conflict behind retry instructions.
  it('installs without overwrite and returns the plain conflict message when the installer blocks overwrite', async() => {
    f.resolve.mockResolvedValue({
      id: 'template-1', kind: 'skill', slug: 'example', name: 'Example', version: '2.0.0',
      installed: { templateId: 'template-1', version: '1.0.0', path: '/installed/example' },
    });
    f.install.mockResolvedValue({ result: {
      localEditKept: true,
      overwriteBlocked: true,
      warnings: ['Local edit kept; no Marketplace files were written.'],
    } });

    const result = await new Harness().run({ kind: 'skill', slug: 'example' });

    expect(f.install).toHaveBeenCalledWith('skill', 'example', { overwrite: false });
    expect(result).toEqual({ successBoolean: true, responseString: 'Local edit kept; no Marketplace files were written.' });
  });
});
