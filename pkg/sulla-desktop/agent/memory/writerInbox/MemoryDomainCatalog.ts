// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type MemoryDomain = 'agent' | 'business' | 'environment' | 'human' | 'observation' | 'projects' | 'skills' | 'world';

/** The eight memory domains; each has exactly one singleton writer and one inbox lane. */
export class MemoryDomainCatalog {
  static readonly ALL: readonly MemoryDomain[] = Object.freeze([
    'agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world',
  ] as const);

  static isDomain(value: unknown): value is MemoryDomain {
    return typeof value === 'string' && (MemoryDomainCatalog.ALL as readonly string[]).includes(value);
  }

  static require(value: unknown): MemoryDomain {
    if (!MemoryDomainCatalog.isDomain(value)) throw new Error(`Unknown memory domain: ${ String(value) }`);
    return value;
  }
}
