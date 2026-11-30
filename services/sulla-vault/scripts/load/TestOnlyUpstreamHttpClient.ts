// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CallTimeline } from '../../src/observability/CallTimeline.js';
import type { PinnedAddress } from '../../src/pinnedLookup.js';
import type { LocalAuthorityHost } from '../../src/localAuthority/LocalAuthorityHost.js';
import { LocalVaultError } from '../../src/localAuthority/LocalVaultError.js';
import { TestOnlyUpstreamPolicy } from './TestOnlyUpstreamPolicy.mjs';
import { UpstreamHttpClient } from '../../src/localAuthority/UpstreamHttpClient.js';

/** Exact-origin loopback exception, constructed only by a test vault composition root. */
export class TestOnlyUpstreamHttpClient extends UpstreamHttpClient {
  private readonly policy: TestOnlyUpstreamPolicy;

  constructor(
    host: LocalAuthorityHost,
    allowedOrigin: string,
    testCa: Buffer,
  ) {
    super(host, undefined, testCa);
    this.policy = new TestOnlyUpstreamPolicy(allowedOrigin, LocalVaultError);
  }

  override validateTarget(
    raw: string,
    timeline?: CallTimeline,
  ): Promise<URL & { pinnedAddress: string; pinnedFamily: 4; pinnedAddresses: PinnedAddress[] }> {
    return this.policy.validateTarget(raw, timeline);
  }

  protected override resolvePinnedAddresses(hostname: string): Promise<PinnedAddress[]> {
    return this.policy.resolvePinnedAddresses(hostname);
  }
}
