// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CallTimeline } from '../../src/observability/CallTimeline.js';
import type { PinnedAddress } from '../../src/pinnedLookup.js';
import type { LocalVaultError } from '../../src/localAuthority/LocalVaultError.js';

type LocalVaultErrorConstructor = new (code: string, status: number, message: string) => LocalVaultError;

export declare class TestOnlyUpstreamPolicy {
  constructor(allowedOrigin: string, LocalVaultError: LocalVaultErrorConstructor, resolveLocalhost?: () => Promise<Array<{ address: string; family: number }>>);
  validateTarget(raw: string, timeline?: CallTimeline): Promise<URL & { pinnedAddress: string; pinnedFamily: 4; pinnedAddresses: PinnedAddress[] }>;
  resolvePinnedAddresses(hostname: string): Promise<PinnedAddress[]>;
}
