// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Turns whatever a workflow, editor or CLI calls a tool (`notify_user`,
// `notify/notify_user`, `agents/spawn_agent`, `browser/browser_wait`, ...) into
// the one target Desktop verifies capabilities against: the manifest category
// and manifest name. Pure: no Desktop imports, so the sulla-workflows image can
// use it straight from packages/runtime-protocol/src.

import { TOOL_CATALOG_INDEX } from './toolCatalogIndex.generated.js';

import type { ToolCatalogIndexEntry } from './ToolCatalogIndexEntry.js';

/** How a reference reached its target; callers use it for diagnostics and validator warnings. */
export type ToolTargetResolutionPath =
  /** `category/tool` where category is the manifest category. */
  | 'category'
  /** `folder/tool` where folder is the tools/ folder declaring a tool of another category (agents/spawn_agent). */
  | 'folder_alias'
  /** `alias/tool` through a fixed category synonym (notifications/notify_user). */
  | 'category_alias'
  /** Bare tool found in the caller's hint category (or its folder/alias). */
  | 'hint'
  /** Bare registry key of a colliding tool (browser_wait). */
  | 'registry_key'
  /** Bare manifest name, or a qualified reference whose prefix does not hold the tool. */
  | 'bare';

export interface CanonicalToolTarget {
  /** Manifest category: the category Desktop checks the capability against. */
  readonly category:    string;
  /** Manifest name: the tool name Desktop checks the capability against. */
  readonly tool:        string;
  /** Key Desktop's ToolRegistry registers the tool under (for schema lookups). */
  readonly registryKey: string;
  /** `category/tool`; the qualified name to save and the scope to mint. */
  readonly scope:       string;
  readonly path:        ToolTargetResolutionPath;
}

export type ToolTargetResolutionErrorCode = 'invalid_tool_name' | 'unknown_tool';

export class ToolTargetResolutionError extends Error {
  constructor(
    readonly code: ToolTargetResolutionErrorCode,
    readonly input: string,
    message: string,
    readonly suggestions: readonly string[] = [],
  ) {
    super(message);
    this.name = 'ToolTargetResolutionError';
  }
}

export type ToolTargetResolution =
  | {
    readonly ok:        true;
    readonly target:    CanonicalToolTarget;
    /** True when the input already was the canonical `category/tool`. */
    readonly canonical: boolean;
    /** Other scopes that share the bare name, when the input was a bare colliding name. */
    readonly ambiguous: readonly string[];
  }
  | { readonly ok: false; readonly error: ToolTargetResolutionError };

/**
 * Resolution order (deterministic):
 * 1. Qualified `prefix/tool`: the tool inside category `prefix`; else inside
 *    folder `prefix` (agents/spawn_agent → meta, workflow/execute_workflow →
 *    meta, episodic/* and domainmemory/* → memory, integrations/vault_* →
 *    vault); else inside the category a fixed synonym names (notifications →
 *    notify); else the tool resolved as a bare name (desktop/notify_user →
 *    notify/notify_user, meta/notify_user → notify/notify_user) — but only
 *    when that bare name is unique, so `github/wait` is unknown_tool.
 *    Inside a category, `tool` matches the manifest name, the registry key,
 *    `<category>_<tool>` or `tool` without its `<category>_` prefix, so
 *    `browser/browser_wait`, `browser/wait`, `vault/request` and
 *    `docker/docker_ps` all land on their tool.
 * 2. Bare `tool` with a hint category: the tool inside the hint (same rules as
 *    a prefix), else step 3.
 * 3. Bare `tool`: the tool registered under that exact registry key. Names
 *    shared by several categories (wait, screenshot, snapshot, list_agents,
 *    send_agent_message) therefore resolve to the tool Desktop's ToolRegistry
 *    registered under the bare key, the first in allToolManifests order
 *    (agents/wait, browser/screenshot, browser/snapshot, agents/list_agents,
 *    agents/send_agent_message); `ambiguous` lists the alternatives.
 *
 * The resolver only names a target. It never grants anything: Desktop still
 * verifies the capability against the resolved category and tool.
 */
export class CanonicalToolTargetResolver {
  static readonly DEFAULT_CATEGORY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
    notification:  'notify',
    notifications: 'notify',
  });

  private static readonly SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

  private readonly byCategory = new Map<string, ToolCatalogIndexEntry[]>();
  private readonly byFolder = new Map<string, ToolCatalogIndexEntry[]>();
  private readonly byName = new Map<string, ToolCatalogIndexEntry[]>();
  private readonly byRegistryKey = new Map<string, ToolCatalogIndexEntry>();
  private readonly categoryAliases: ReadonlyMap<string, string>;

  constructor(
    entries: readonly ToolCatalogIndexEntry[] = TOOL_CATALOG_INDEX,
    categoryAliases: Readonly<Record<string, string>> = CanonicalToolTargetResolver.DEFAULT_CATEGORY_ALIASES,
  ) {
    for (const entry of entries) {
      this.group(this.byCategory, entry.category, entry);
      this.group(this.byFolder, entry.folder, entry);
      this.group(this.byName, entry.name, entry);
      if (!this.byRegistryKey.has(entry.registryKey)) this.byRegistryKey.set(entry.registryKey, entry);
    }
    this.categoryAliases = new Map(Object.entries(categoryAliases));
  }

  /** Resolve or throw ToolTargetResolutionError. */
  resolve(input: string, hintCategory?: string): CanonicalToolTarget {
    const resolution = this.tryResolve(input, hintCategory);
    if (!resolution.ok) throw resolution.error;

    return resolution.target;
  }

  tryResolve(input: string, hintCategory?: string): ToolTargetResolution {
    const reference = typeof input === 'string' ? input.trim() : '';
    const parts = reference.split('/');
    if (!reference || parts.length > 2 || !parts.every(part => CanonicalToolTargetResolver.SEGMENT.test(part))) {
      return {
        ok:    false,
        error: new ToolTargetResolutionError('invalid_tool_name', reference, `Invalid tool reference "${ reference }". Use "category/tool" or a bare tool name.`),
      };
    }

    let target: CanonicalToolTarget | undefined;
    let ambiguous: readonly string[] = [];
    if (parts.length === 2) {
      const [prefix, tool] = parts;
      target = this.inPrefix(prefix, tool);
      if (!target) {
        // The prefix does not hold the tool. Fall back to the bare name only
        // when that name is unique; `github/wait` is a mistake, not agents/wait.
        const fallback = this.bare(tool);
        if (fallback && fallback.path === 'bare' && this.candidatesFor(tool).length > 1) {
          return {
            ok:    false,
            error: new ToolTargetResolutionError('unknown_tool', reference, `Unknown tool "${ reference }": "${ prefix }" has no "${ tool }" and the name is shared by several categories.`, this.candidatesFor(tool)),
          };
        }
        target = fallback;
      }
    } else {
      const [tool] = parts;
      const hint = hintCategory?.trim();
      const hinted = hint ? this.inPrefix(hint, tool) : undefined;
      target = hinted ? { ...hinted, path: 'hint' } : this.bare(tool);
      if (target && !hinted) ambiguous = this.alternatives(tool, target);
    }

    if (!target) {
      return {
        ok:    false,
        error: new ToolTargetResolutionError('unknown_tool', reference, `Unknown tool "${ reference }".`, this.suggestionsFor(parts[parts.length - 1])),
      };
    }

    return { ok: true, target, canonical: reference === target.scope, ambiguous };
  }

  /** Every canonical scope whose manifest name is `name` (more than one for colliding names). */
  candidatesFor(name: string): readonly string[] {
    return (this.byName.get(name) ?? []).map(entry => this.scopeOf(entry));
  }

  private inPrefix(prefix: string, tool: string): CanonicalToolTarget | undefined {
    const inCategory = this.inGroup(this.byCategory.get(prefix), prefix, tool);
    if (inCategory) return this.targetOf(inCategory, 'category');

    const inFolder = this.inGroup(this.byFolder.get(prefix), prefix, tool);
    if (inFolder) return this.targetOf(inFolder, 'folder_alias');

    const aliased = this.categoryAliases.get(prefix);
    const inAlias = aliased ? this.inGroup(this.byCategory.get(aliased), aliased, tool) : undefined;

    return inAlias ? this.targetOf(inAlias, 'category_alias') : undefined;
  }

  private inGroup(group: readonly ToolCatalogIndexEntry[] | undefined, prefix: string, tool: string): ToolCatalogIndexEntry | undefined {
    if (!group?.length) return undefined;
    const prefixed = `${ prefix }_${ tool }`;
    const unprefixed = tool.startsWith(`${ prefix }_`) ? tool.slice(prefix.length + 1) : undefined;

    return group.find(entry => entry.name === tool) ??
      group.find(entry => entry.registryKey === tool) ??
      group.find(entry => entry.name === prefixed || entry.registryKey === prefixed) ??
      (unprefixed ? group.find(entry => entry.name === unprefixed) : undefined);
  }

  private bare(tool: string): CanonicalToolTarget | undefined {
    const entry = this.byRegistryKey.get(tool);
    if (!entry) return undefined;

    return this.targetOf(entry, entry.registryKey === entry.name ? 'bare' : 'registry_key');
  }

  private alternatives(tool: string, target: CanonicalToolTarget): readonly string[] {
    if (target.path === 'registry_key') return [];

    return this.candidatesFor(tool).filter(scope => scope !== target.scope);
  }

  private suggestionsFor(tool: string): readonly string[] {
    const needle = tool.toLowerCase();
    const matches = new Set<string>();
    for (const [name, entries] of this.byName) {
      if (!name.includes(needle) && !needle.includes(name)) continue;
      for (const entry of entries) matches.add(this.scopeOf(entry));
    }

    return [...matches].sort().slice(0, 5);
  }

  private targetOf(entry: ToolCatalogIndexEntry, path: ToolTargetResolutionPath): CanonicalToolTarget {
    return { category: entry.category, tool: entry.name, registryKey: entry.registryKey, scope: this.scopeOf(entry), path };
  }

  private scopeOf(entry: ToolCatalogIndexEntry): string {
    return `${ entry.category }/${ entry.name }`;
  }

  private group(map: Map<string, ToolCatalogIndexEntry[]>, key: string, entry: ToolCatalogIndexEntry): void {
    const list = map.get(key);
    if (list) list.push(entry);
    else map.set(key, [entry]);
  }
}
