// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Workspace Section — where the agent runs, host access, and disk paths.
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

Do everyday work in your own container by default; shell work through \`exec\` runs there. Keep checkouts, scratch, downloads, caches, and build output in your working directory or \`/tmp\` inside that container.

The Sulla VM is available through \`${ VM_EXEC_ROUTE }\`; the Mac is available through \`sulla meta/exechost\` under the existing host-access setting. Use either only when the task truly needs that location, such as when the human asks you to work there. Code work never goes in the VM: clone from GitHub into your container working directory, install dependencies there, and push with git or the Sulla GitHub tools. Never put checkouts, worktrees, dependency installs or scratch in the VM, and don't use the VM route for code work. Remote CI is the test path.

Push code worth keeping to GitHub. Save plans, reports, decisions, and notes worth keeping to Sulla Files.`;

export function buildWorkspaceSection(ctx: PromptBuildContext): PromptSection | null {
  if (ctx.mode === 'local') {
    const content = `## Environment
You run inside your own agent container. Shell commands via \`exec\` execute in this container.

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

You run inside your own agent container. All shell commands via the \`exec\` tool execute inside this container.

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
