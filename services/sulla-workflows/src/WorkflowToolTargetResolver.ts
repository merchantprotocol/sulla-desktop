// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CanonicalToolTargetResolver } from '../../../packages/runtime-protocol/src/CanonicalToolTargetResolver.js';
import { TOOL_CATALOG_INDEX } from '../../../packages/runtime-protocol/src/toolCatalogIndex.generated.js';
import type { ToolCatalogIndexEntry } from '../../../packages/runtime-protocol/src/ToolCatalogIndexEntry.js';

/** The `category/tool` a workflow tool call is sent to and its capability is minted for. */
export interface WorkflowToolTarget {
  readonly category: string;
  readonly tool:     string;
  /** `category/tool`. */
  readonly scope:    string;
  /**
   * True when the reference named a category the generated catalog does not
   * know (a runtime-registered integration or MCP category). Such references
   * are forwarded verbatim; Desktop still verifies the capability.
   */
  readonly passthrough: boolean;
}

/** A tool reference that cannot name any registered tool; the node fails with this message. */
export class WorkflowToolTargetError extends Error {
  constructor(readonly reference: string, detail: string, readonly suggestions: readonly string[] = []) {
    super(`Cannot resolve workflow tool "${ reference }": ${ detail }${ suggestions.length ? ` Did you mean: ${ suggestions.join(', ') }?` : '' }`);
    this.name = 'WorkflowToolTargetError';
  }
}

/**
 * Turns a workflow tool reference (bare `notify_user`, qualified
 * `notify/notify_user`, folder-qualified `agents/spawn_agent`, registry-key
 * qualified `browser/browser_wait`) into the canonical manifest target that
 * Desktop verifies tool capabilities against (PLAN W4). Replaces the old
 * `META_TOOL_CATEGORIES[tool] ?? 'meta'` guess that 403'd for most tools.
 *
 * - Resolvable references → canonical `category/tool`.
 * - Qualified references whose prefix is not a catalog category or folder →
 *   forwarded verbatim (dynamic integration / MCP categories are not in the
 *   generated catalog).
 * - Everything else (bare unknown names, a known category without that tool,
 *   malformed names) → WorkflowToolTargetError with a clear message.
 */
export class WorkflowToolTargetResolver {
  private readonly knownPrefixes: ReadonlySet<string>;

  constructor(
    private readonly resolver: CanonicalToolTargetResolver = new CanonicalToolTargetResolver(),
    entries: readonly ToolCatalogIndexEntry[] = TOOL_CATALOG_INDEX,
  ) {
    const prefixes = new Set<string>(Object.keys(CanonicalToolTargetResolver.DEFAULT_CATEGORY_ALIASES));
    for (const entry of entries) {
      prefixes.add(entry.category);
      prefixes.add(entry.folder);
    }
    this.knownPrefixes = prefixes;
  }

  /** Resolve `reference` (bare or qualified); `hintCategory` only applies to bare names. */
  resolve(reference: string, hintCategory?: string): WorkflowToolTarget {
    const trimmed = typeof reference === 'string' ? reference.trim() : '';
    const resolution = this.resolver.tryResolve(trimmed, hintCategory);
    if (resolution.ok) {
      const { category, tool, scope } = resolution.target;

      return { category, tool, scope, passthrough: false };
    }

    const { error } = resolution;
    const slash = trimmed.indexOf('/');
    if (error.code === 'unknown_tool' && slash > 0) {
      const prefix = trimmed.slice(0, slash);
      const tool = trimmed.slice(slash + 1);
      if (!this.knownPrefixes.has(prefix)) {
        return { category: prefix, tool, scope: `${ prefix }/${ tool }`, passthrough: true };
      }
    }

    throw new WorkflowToolTargetError(trimmed || String(reference ?? ''), error.message, error.suggestions);
  }

  /** Resolve a `category` + `tool` pair, as received on the gateway URL. */
  resolveParts(category: string, tool: string): WorkflowToolTarget {
    return this.resolve(`${ category }/${ tool }`);
  }
}
