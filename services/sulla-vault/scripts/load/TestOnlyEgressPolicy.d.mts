// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export declare class TestOnlyEgressPolicy {
  readonly host: string;
  readonly port: number;
  constructor(allowlistedHostPort: string | undefined);
  resolveTarget(target: URL | string, resolveDefault: (hostname: string) => Promise<Array<{ address: string; family: number }>>): Promise<Array<{ address: string; family: number }>>;
}
