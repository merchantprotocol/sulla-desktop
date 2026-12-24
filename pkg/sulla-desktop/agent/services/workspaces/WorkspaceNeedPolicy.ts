// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CodeAgentCatalog } from './CodeAgentCatalog';
import { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { WorkspaceIsolationPolicy } from './WorkspaceIsolationPolicy';

/** `code`: the agent needs a checkout. `none`: it never touches code. */
export type WorkspaceNeed = 'code' | 'none';

/** What started the run: an ordinary chat thread, a spawn_agent task, or a background memory writer. */
export type WorkspaceLaunchKind = 'chat' | 'delegated' | 'memory-writer';

/** The agent definition facts the decision reads (a subset of `AgentDefinition`). */
export interface WorkspaceNeedDefinitionFacts {
  slug?:          string | null;
  /** Empty or missing = every tool is allowed (the default for most agents). */
  allowed_tools?: readonly string[] | null;
  /** Stored definition run location. Pass the EFFECTIVE one (`effectiveAgentRunLocation`) when known. */
  run_location?:  string | null;
  run_sandboxed?: boolean | null;
  model_slot?:    string | null;
  /** Reads `config.workspace` (`code` | `none`), `config.type` and `config.exclude_sections`. */
  config?:        Record<string, unknown> | null;
}

export interface WorkspaceNeedLaunchFacts {
  kind:                WorkspaceLaunchKind;
  /** spawn_agent `sandboxed` override (see WorkspaceIsolationPolicy). */
  sandboxedOverride?:  boolean | null;
  /** Optional per-launch override of the definition's need (e.g. a spawn_agent `workspace` field). */
  workspaceOverride?:  WorkspaceNeed | null;
  /** Repo the task works on: `owner/name` or a github.com URL. */
  repo?:               string | null;
  branch?:             string | null;
}

/** Which rule decided; stable strings for logs and perf lines. */
export type WorkspaceNeedRule =
  | 'memory-writer'
  | 'sandboxed'
  | 'vm-run-location'
  | 'launch-override'
  | 'definition-config'
  | 'subconscious'
  | 'workspace-section-excluded'
  | 'tool-list'
  | 'code-agent-catalog'
  | 'default-none';

export type WorkspaceNeedDecision =
  | { mode: 'none'; rule: WorkspaceNeedRule; reason: string }
  | { mode: 'shared'; repo: string; branch?: string; rule: WorkspaceNeedRule; reason: string }
  | { mode: 'sandboxed'; rule: WorkspaceNeedRule; reason: string };

/**
 * Decides, per agent launch, whether the agent gets a code workspace at all
 * and which kind. First match wins:
 *
 *  1. Memory writers: `none` (their own writer container manager runs them).
 *  2. Explicit "Run sandboxed" (launch override, then definition, via
 *     WorkspaceIsolationPolicy): `sandboxed`, exactly today's container (W8).
 *  3. Effective run location `vm`: `none` (in-VM process, no container).
 *  4. The need, from the first source that says anything:
 *     launch `workspaceOverride` → definition `config.workspace` →
 *     subconscious type/slot (`none`) → `config.exclude_sections` contains
 *     `workspace` (`none`) → an explicit `allowed_tools` list (`code` only if
 *     it holds a git tool that changes a checkout: commit, push, checkout,
 *     clone, worktree..., or grants the whole `github` category; read-only
 *     `git_status`/`git_log`/`git_diff`/`git_blame`, individual GitHub API
 *     tools and `exec` alone are not code work) →
 *     CodeAgentCatalog (`code`) → otherwise `none`. So ordinary chats and
 *     non-code managers get nothing, even when their brief names a repo.
 *  5. `code` + a valid repo: `shared(repo, branch?)`. `code` without a repo:
 *     `sandboxed` (today's behavior: own container, the agent clones), until
 *     launches carry a repo. The repo says WHERE, never WHETHER.
 *
 * Pure and synchronous: the caller passes facts; nothing is read or written.
 */
export class WorkspaceNeedPolicy {
  /**
   * `git_<verb>` tools that change a local checkout, so the agent needs a
   * worktree. The registered ones (agent/tools/github, category `github`) are
   * git_add, git_branch, git_checkout, git_clone, git_commit, git_pull,
   * git_push, git_stash and git_worktree; the rest are kept for future tools.
   */
  static readonly CHECKOUT_WRITING_GIT_VERBS: readonly string[] = Object.freeze([
    'add', 'branch', 'checkout', 'cherry_pick', 'clone', 'commit', 'merge', 'mv', 'pull',
    'push', 'rebase', 'reset', 'restore', 'rm', 'stash', 'switch', 'worktree',
  ]);

  /**
   * Allowlist entries that grant a whole category (or everything) holding the
   * checkout-writing git tools: their real category is `github`; `git` is
   * accepted too, and `*` covers every tool.
   */
  static readonly CHECKOUT_WRITING_WILDCARDS: readonly string[] = Object.freeze([
    'github', 'github/*', 'git', 'git/*', '*', '*/*',
  ]);

  constructor(
    private readonly isolation: WorkspaceIsolationPolicy = new WorkspaceIsolationPolicy(),
    private readonly catalog: CodeAgentCatalog = new CodeAgentCatalog(),
  ) {}

  decide(definition: WorkspaceNeedDefinitionFacts | null | undefined, launch: WorkspaceNeedLaunchFacts): WorkspaceNeedDecision {
    const facts = definition ?? {};

    if (launch.kind === 'memory-writer') {
      return { mode: 'none', rule: 'memory-writer', reason: 'memory writers never touch code' };
    }
    const sandboxed = this.isolation.isSandboxed({
      launchOverride:         launch.sandboxedOverride,
      definitionRunSandboxed: facts.run_sandboxed,
    });
    if (sandboxed) {
      const by = typeof launch.sandboxedOverride === 'boolean' ? 'spawn override' : 'agent definition';
      return { mode: 'sandboxed', rule: 'sandboxed', reason: `Run sandboxed set by the ${ by }: own container as today` };
    }
    if (facts.run_location === 'vm') {
      return { mode: 'none', rule: 'vm-run-location', reason: 'runs in the VM, no container' };
    }

    const repo = this.repo(launch.repo);
    const need = this.need(facts, launch);
    if (need.need === 'none') return { mode: 'none', rule: need.rule, reason: need.reason };
    if (repo) {
      const branch = this.branch(launch.branch);
      const dropped = !branch && typeof launch.branch === 'string' && launch.branch.trim() ? ` (ignored invalid branch "${ launch.branch.trim() }")` : '';
      return {
        mode: 'shared',
        repo,
        ...(branch ? { branch } : {}),
        rule:   need.rule,
        reason: `${ need.reason }; joins the shared workspace for ${ repo }${ dropped }`,
      };
    }
    const why = typeof launch.repo === 'string' && launch.repo.trim() ? `repo "${ launch.repo.trim() }" is not a GitHub owner/name` : 'no repo in the launch';
    return { mode: 'sandboxed', rule: need.rule, reason: `${ need.reason }; ${ why }, so own container as today` };
  }

  private need(
    facts: WorkspaceNeedDefinitionFacts,
    launch: WorkspaceNeedLaunchFacts,
  ): { need: WorkspaceNeed; rule: WorkspaceNeedRule; reason: string } {
    const override = this.needValue(launch.workspaceOverride);
    if (override) return { need: override, rule: 'launch-override', reason: `launch asked for workspace: ${ override }` };

    const config = facts.config ?? {};
    const configured = this.needValue(config.workspace);
    if (configured) return { need: configured, rule: 'definition-config', reason: `agent definition sets workspace: ${ configured }` };

    if (config.type === 'subconscious' || facts.model_slot === 'subconscious') {
      return { need: 'none', rule: 'subconscious', reason: 'subconscious agent' };
    }
    if (Array.isArray(config.exclude_sections) && config.exclude_sections.includes('workspace')) {
      return { need: 'none', rule: 'workspace-section-excluded', reason: 'agent excludes the workspace prompt section' };
    }

    const tools = Array.isArray(facts.allowed_tools) ? facts.allowed_tools.filter(tool => typeof tool === 'string' && tool.trim()) : [];
    if (tools.length > 0) {
      return tools.some(tool => this.isCheckoutWritingGitTool(tool))
        ? { need: 'code', rule: 'tool-list', reason: 'allowed tools include git tools that change a checkout' }
        : { need: 'none', rule: 'tool-list', reason: 'allowed tools include no git tool that changes a checkout' };
    }

    if (this.catalog.isCodeAgent(facts.slug)) {
      return { need: 'code', rule: 'code-agent-catalog', reason: `${ facts.slug } is a code agent (CodeAgentCatalog)` };
    }
    return {
      need:   'none',
      rule:   'default-none',
      reason: launch.kind === 'chat' ? 'ordinary chat with no repo' : 'no code signal for this agent',
    };
  }

  /**
   * `git_commit`, `github/git_push`, the whole `github` category (`github`,
   * `github/*`) or `*`: a tool that writes to a local checkout. Read-only
   * local git (`git_status`, `git_log`, `git_diff`, `git_blame`,
   * `git_conflicts`, `git_fetch`) and individual GitHub API tools
   * (`github_read_file`, `github_create_pr`) do not need a workspace.
   */
  private isCheckoutWritingGitTool(tool: string): boolean {
    const normalized = tool.trim().toLowerCase();
    if (WorkspaceNeedPolicy.CHECKOUT_WRITING_WILDCARDS.includes(normalized)) return true;
    const name = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized;
    return name.startsWith('git_') && WorkspaceNeedPolicy.CHECKOUT_WRITING_GIT_VERBS.includes(name.slice('git_'.length));
  }

  private needValue(value: unknown): WorkspaceNeed | null {
    if (typeof value !== 'string') return null;
    const normalized = value.trim().toLowerCase();
    return normalized === 'code' || normalized === 'none' ? normalized : null;
  }

  private repo(input: string | null | undefined): string | null {
    if (typeof input !== 'string' || !input.trim()) return null;
    try {
      return SharedWorkspaceLayout.forRepo(input).repo;
    } catch {
      return null;
    }
  }

  private branch(input: string | null | undefined): string | null {
    if (typeof input !== 'string' || !input.trim()) return null;
    try {
      return SharedWorkspaceLayout.assertBranch(input.trim());
    } catch {
      return null;
    }
  }
}
