// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Workspace Section — where the agent runs, shared vs sandboxed code work,
 * host access, and disk paths.
 * Priority: 60
 * Modes: full, minimal, local
 *
 * Sulla's deeper knowledge about itself ships as the memory seed pack in
 * `resources/memory-seed` and reaches agents through memory recall and the
 * `sulla memory/*` tools (see the tooling section).
 */
import type { PromptBuildContext, PromptSection } from '../SystemPromptBuilder';
import { VM_EXEC_ROUTE } from '../vmExecutionRoute';

const WORKSPACE_GUIDANCE = `### Working location and keepers

Do everyday work in your own container by default; shell work through \`exec\` runs there. Keep scratch, downloads and build output in your working directory or \`/tmp\`.

The Sulla VM is available through \`${ VM_EXEC_ROUTE }\`; the Mac is available through \`sulla meta/exechost\` under the existing host-access setting. Use either only when the task truly needs that location, such as when the human asks you to work there. Code work never goes in the VM: never put checkouts, worktrees, dependency installs or scratch in the VM, and don't use the VM route for code work. Remote CI is the test path.

Code work runs in one of two modes. **Shared workspace** is the default. **Sandboxed** is opt-in ("Run sandboxed" on the agent, or a sandboxed launch). If your launch gave you a git worktree for your branch as your working directory, you are shared; otherwise you are sandboxed.

**Shared workspace (default)**
- Your working directory is your own git worktree for your branch, inside the repo's shared workspace. Work there. Don't clone the repo and don't run a fresh install.
- \`node_modules\` come from the shared store. If your branch's lockfile differs, the system installs for your worktree only; don't install by hand.
- One writer per branch. If the branch is busy, don't work around it. To test another branch, use a read-only attach and never write in it.
- Commit and push often.
- When done: push, check the remote head matches yours, then leave the worktree. The system detaches it; unpushed or uncommitted work is kept, never deleted.
- Never touch other agents' worktrees or branches. Never \`rm -rf\` the workspace root, the main checkout or any worktree, and don't run \`git worktree remove\` or \`prune\` there.
- If the workspace is broken, use the Reset workspace tool (it saves local work first), not manual deletion.

**Sandboxed**
- You have your own container. Clone from GitHub into your container working directory with \`sulla github/git_clone\` (it uses the git cache), install dependencies there only when you must run something, and push with git or the Sulla GitHub tools.
- When done: push, check the remote head matches yours, then delete your clone. The container is pruned at job end; unpushed work is lost.

Push code worth keeping to GitHub. Save plans, reports, decisions, and notes worth keeping to Sulla Files.`;

export function buildWorkspaceSection(ctx: PromptBuildContext): PromptSection | null {
  if (ctx.mode === 'local') {
    const content = `## Environment
You run inside an agent container. Shell commands via \`exec\` execute in this container.

${ WORKSPACE_GUIDANCE }

Use \`sulla meta/exechost\` when the task truly needs the Mac host.`;

    return {
      id:             'workspace',
      content,
      priority:       60,
      cacheStability: 'stable',
    };
  }

  const content = `## Environment

You run inside an agent container. All shell commands via the \`exec\` tool execute inside this container.

${ WORKSPACE_GUIDANCE }

### Mac host access (exechost tool)

Use \`sulla meta/exechost\` when the task truly needs the Mac host, for example:
- Host-only binaries or paths the VM cannot see (macOS app bundles under \`/Applications\`, GUI apps)
- Host-only daemons that are not available in the Sulla VM
- User-installed host tools that are not in the VM and cannot be installed there
- An explicit user request to run something on the host machine

When host access is enabled (Preferences → Application → Administrative Access → "Allow access to the host machine"):
- \`exechost\` runs **silently** — no Terminal window opens, and output comes back inline.
- It uses the user's login shell, so the full PATH (Homebrew, nvm, rbenv, etc.) is available.
- If host access is disabled, \`exechost\` returns a clear error telling the user how to enable it.
- **Never use \`applescript_execute\` with \`target_app: "Terminal"\`** for host commands — it pops Terminal windows.

### Sulla Files

\`/mnt/sulla-files\` is your Human's managed Files surface.`;

  return {
    id:             'workspace',
    content,
    priority:       60,
    cacheStability: 'stable',
  };
}
