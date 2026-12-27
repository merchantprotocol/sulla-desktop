// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** What the note needs from a container lifecycle (AgentContainerLifecycle). */
export interface WorkspacePromptNoteLifecycle {
  readonly sharedWorkspace?: { readonly repo: string; readonly branch: string; readonly worktreePath: string };
}

/**
 * The delegated prompt's workspace note, kept true for the lifecycle that
 * actually runs: the per-container note for today's own container, the
 * worktree note for a shared session. `apply` swaps whichever note the
 * prompt carries, so a recreated lifecycle (park/wake) re-states it.
 */
export class WorkspacePromptNote {
  static readonly CONTAINER = '[Container workspace] Agent-local file, shell, and Git work runs in this container. Save important work to Sulla Files or a pushed GitHub branch; local workspace and provider homes may be removed with the container.';
  private static readonly SHARED_PATTERN = /\[Shared workspace\] Your worktree for \S+ is \S+\. Commit and push from it; don't clone\. Unpushed work is kept when you finish\./;

  shared(repo: string, branch: string, worktreePath: string): string {
    return `[Shared workspace] Your worktree for ${ repo }@${ branch } is ${ worktreePath }. Commit and push from it; don't clone. Unpushed work is kept when you finish.`;
  }

  /** `content` with its workspace note matching `lifecycle`; unchanged when it carries none. */
  apply(content: string, lifecycle: WorkspacePromptNoteLifecycle): string {
    const shared = lifecycle.sharedWorkspace;
    const note = shared ? this.shared(shared.repo, shared.branch, shared.worktreePath) : WorkspacePromptNote.CONTAINER;
    if (content.includes(WorkspacePromptNote.CONTAINER)) return content.replace(WorkspacePromptNote.CONTAINER, note);
    return content.replace(WorkspacePromptNote.SHARED_PATTERN, note);
  }
}
