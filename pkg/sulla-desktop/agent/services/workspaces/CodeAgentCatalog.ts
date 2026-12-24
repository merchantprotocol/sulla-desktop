// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Agents that write or run code by default, for definitions that say nothing
 * themselves. It is the LAST data rule of `WorkspaceNeedPolicy`, used only
 * when a definition has no `config.workspace`, grants every tool
 * (`allowed_tools: []`) and the launch names no repo.
 *
 * Why a list at all: 15 of the 16 built-in agents and every coding worker
 * Use Case (sonnet/opus/codex workers, test-implementer) ship
 * `tools: []` (= all tools), so their tool lists cannot tell a coding worker
 * from a product owner. Prefer setting `workspace: code` or
 * `workspace: none` in the agent's config.yaml; a definition that does is
 * never looked up here, so this list only shrinks.
 *
 * Built-ins (agent/builtinAgents/builtin-agents.json): coding-manager (W5
 * in-place tests, reviews), generalist, builder, quick-fixer (PR workers),
 * advisor (hard bugs). Use Cases (Use Cases/agents/<slug>): sonnet-worker,
 * opus-worker, codex-luna-worker, codex-sol-worker, codex-test,
 * test-implementer, code-researcher.
 *
 * Deliberately absent (no workspace): account-manager, project-manager,
 * director, integrator, premortem-planner, ui-test-manager (tests a running
 * app in the browser), designer, mockup-designer, analytics-worker,
 * conversationalist, lookup and haiku-worker (lookups), thinkers, heartbeat,
 * memory writers, reviewers that read diffs through the GitHub API.
 */
export class CodeAgentCatalog {
  static readonly DEFAULT_SLUGS: readonly string[] = Object.freeze([
    'coding-manager',
    'generalist',
    'builder',
    'quick-fixer',
    'advisor',
    'sonnet-worker',
    'opus-worker',
    'codex-luna-worker',
    'codex-sol-worker',
    'codex-test',
    'test-implementer',
    'code-researcher',
  ]);

  private readonly slugs: ReadonlySet<string>;

  constructor(slugs: readonly string[] = CodeAgentCatalog.DEFAULT_SLUGS) {
    this.slugs = new Set(slugs.map(slug => this.normalize(slug)));
  }

  isCodeAgent(slug: string | null | undefined): boolean {
    return typeof slug === 'string' && this.slugs.has(this.normalize(slug));
  }

  private normalize(slug: string): string {
    return slug.trim().toLowerCase();
  }
}
