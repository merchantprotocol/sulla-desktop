// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const DOMAIN_MEMORY_TOOL_NAMES = Object.freeze([
  'search_domain_memory',
  'list_domain_memory',
  'add_domain_memory',
  'merge_domain_memory_evidence',
  'supersede_domain_memory',
  'archive_domain_memory',
] as const);

export type DomainMemoryToolName = (typeof DOMAIN_MEMORY_TOOL_NAMES)[number];

/**
 * Canonical allowlist for the 6 direct domain-memory tools exposed to domain
 * memory writers. Guarantees no non-domain-memory tool (such as `exec`,
 * `browse_tools`, or native shell/file/web tools) can enter writer scopes.
 */
export class DomainMemoryToolCatalog {
  static readonly NAMES: readonly DomainMemoryToolName[] = DOMAIN_MEMORY_TOOL_NAMES;

  private static readonly NAME_SET: ReadonlySet<string> = new Set<string>(DOMAIN_MEMORY_TOOL_NAMES);

  static isAllowedName(name: unknown): name is DomainMemoryToolName {
    return typeof name === 'string' && DomainMemoryToolCatalog.NAME_SET.has(name);
  }

  /**
   * Returns the intersection of `configured` with the canonical 6 domain-memory
   * tools in canonical order. Falls back to all 6 canonical tools when
   * `configured` is null/undefined/empty so an unconfigured definition stays
   * usable while still strictly bounded to the 6-tool surface.
   */
  static intersectAllowed(configured?: readonly string[] | null): DomainMemoryToolName[] {
    if (!configured || configured.length === 0) {
      return [...DomainMemoryToolCatalog.NAMES];
    }
    const requested = new Set(configured.filter(name => typeof name === 'string'));
    const allowed = DomainMemoryToolCatalog.NAMES.filter(name => requested.has(name));
    return allowed.length > 0 ? [...allowed] : [...DomainMemoryToolCatalog.NAMES];
  }
}
