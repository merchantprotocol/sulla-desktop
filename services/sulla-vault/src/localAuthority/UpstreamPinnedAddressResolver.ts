// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as retryDelay } from 'node:timers/promises';

import type { PinnedAddress } from '../pinnedLookup.js';
import {
  describeUpstreamError, formatUpstreamFailureLog, UPSTREAM_MAX_ATTEMPTS, UPSTREAM_RETRY_DELAYS_MS,
  upstreamFailureReason,
} from '../upstreamEgress.js';
import type { CallTimeline } from '../observability/CallTimeline.js';
import { LocalVaultError } from './LocalVaultError.js';
import { ValidatedUpstreamResolver } from './ValidatedUpstreamResolver.js';

/** Resolves and retries DNS pins before a broker request is opened. */
export class UpstreamPinnedAddressResolver {
  constructor(private readonly upstreamResolver: ValidatedUpstreamResolver) {}

  async resolvePinnedAddresses(
    hostname: string, options: { fresh?: boolean } = {}, attempt = 1, timeline?: CallTimeline, signal?: AbortSignal,
  ): Promise<PinnedAddress[]> {
    signal?.throwIfAborted();
    try {
      const resolve = () => this.upstreamResolver.resolve(hostname, options);
      const pins = timeline ? await timeline.measureAsync('dnsMs', resolve) : await resolve();
      signal?.throwIfAborted();
      return pins;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof LocalVaultError) throw error;
      const detail = describeUpstreamError(error);
      const willRetry = detail.code === 'EAI_AGAIN' && attempt < UPSTREAM_MAX_ATTEMPTS;
      console.warn(formatUpstreamFailureLog({
        operation: 'dns.lookup', hostname, attempt, maxAttempts: UPSTREAM_MAX_ATTEMPTS, phase: 'dns', detail,
        families: 'none', reusedSocket: false, willRetry, callId: timeline?.callId,
      }));
      if (willRetry) {
        try { await retryDelay(UPSTREAM_RETRY_DELAYS_MS[attempt - 1], undefined, { signal }); }
        catch (error) { signal?.throwIfAborted(); throw error; }
        return this.resolvePinnedAddresses(hostname, options, attempt + 1, timeline, signal);
      }
      throw new LocalVaultError('upstream_failed', 502, 'Broker upstream DNS lookup failed', upstreamFailureReason('dns', detail.code));
    }
  }
}
