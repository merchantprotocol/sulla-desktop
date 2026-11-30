// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export declare class TestOnlyEgressBoundary {
  constructor(
    upstreamOrigin: string,
    databaseUrl: string,
    socketPrototype: { connect: (...args: unknown[]) => unknown },
    datagramSocketPrototype: { bind: (...args: unknown[]) => unknown; connect: (...args: unknown[]) => unknown; send: (...args: unknown[]) => unknown },
  );
  install(): this;
  close(): void;
}
