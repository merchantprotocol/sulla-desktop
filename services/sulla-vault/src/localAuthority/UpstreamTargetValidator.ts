// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CallTimeline } from '../observability/CallTimeline.js';
import type { PinnedAddress } from '../pinnedLookup.js';
import { LocalVaultError } from './LocalVaultError.js';
import { UpstreamPinnedAddressResolver } from './UpstreamPinnedAddressResolver.js';

/** Validates an HTTPS target and decorates it with policy-checked DNS pins. */
export class UpstreamTargetValidator {
  constructor(private readonly pinnedAddressResolver: UpstreamPinnedAddressResolver) {}

  async validate(
    raw: string,
    timeline?: CallTimeline,
    signal?: AbortSignal,
  ): Promise<URL & { pinnedAddress: string; pinnedFamily: 4 | 6; pinnedAddresses: PinnedAddress[] }> {
    let url: URL;
    try { url = new URL(raw); } catch { throw new LocalVaultError('invalid_destination', 400, 'Destination URL is invalid'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw new LocalVaultError('invalid_destination', 403, 'Destination must be HTTPS without credentials or fragments');
    }
    const pinnedAddresses = await this.pinnedAddressResolver.resolvePinnedAddresses(url.hostname, {}, 1, timeline, signal);
    return Object.assign(url, {
      pinnedAddress: pinnedAddresses[0].address,
      pinnedFamily: pinnedAddresses[0].family,
      pinnedAddresses,
    });
  }
}
