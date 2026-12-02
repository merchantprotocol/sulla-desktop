// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { UPSTREAM_CONNECT_TIMEOUT_MS } from '../upstreamEgress.js';

/**
 * How long a fresh upstream socket may take to finish TCP + TLS before the broker calls it a
 * connect timeout. Real connects take 3-480 ms, but under VM-wide CPU starvation the event loop
 * can run the handshake callback seconds late, so the default is 10 s. Operators can override it
 * with SULLA_VAULT_UPSTREAM_CONNECT_TIMEOUT_MS (whole milliseconds, clamped to 1-30 s; anything
 * unparseable keeps the default). The overall 30 s request timeout is separate and unchanged.
 */
export class UpstreamConnectDeadline {
  static readonly environmentVariable = 'SULLA_VAULT_UPSTREAM_CONNECT_TIMEOUT_MS';
  static readonly minimumMs = 1_000;
  static readonly maximumMs = 30_000;

  readonly milliseconds: number;

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.milliseconds = UpstreamConnectDeadline.resolve(environment[UpstreamConnectDeadline.environmentVariable]);
  }

  private static resolve(raw: string | undefined): number {
    const text = raw?.trim() ?? '';
    if (!/^\d+$/.test(text)) return UPSTREAM_CONNECT_TIMEOUT_MS;
    return Math.min(UpstreamConnectDeadline.maximumMs, Math.max(UpstreamConnectDeadline.minimumMs, Number(text)));
  }
}
