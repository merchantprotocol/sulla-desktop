// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

export const workspacesToolManifests: ToolManifest[] = [
  {
    name:        'reset_workspace',
    description: 'Reset a repo\'s shared workspace: dump its container, checkout and worktrees and rebuild them from GitHub and the shared package store. Every branch on origin comes back at the same path; local-only work (unpushed commits, uncommitted changes, untracked files, local branches, stashes) is saved to rescue bundles first and listed. Attached agents\' running commands fail. Without confirm:true it only reports which jobs are attached. Only manager agents (coding-manager, director, account-manager, project-manager) may confirm; others are refused.',
    category:    'workspaces',
    schemaDef:   {
      repo:    { type: 'string', description: 'GitHub repo as owner/name' },
      confirm: { type: 'boolean', optional: true, description: 'Must be true to reset; otherwise the tool only previews the attached jobs' },
    },
    operationTypes: ['delete', 'create'],
    deadlineMs:     30 * 60_000,
    loader:         () => import('./reset_workspace'),
  },
  {
    name:        'run_branch_tests',
    description: 'Run a command (usually tests) on a worker\'s branch in place, inside the repo\'s shared workspace, with no push and no clone. Runs against the worker\'s own tree: the worker\'s live worktree when it has one (sees uncommitted work), else a read-only tree at the pushed branch, with the shared node_modules either way. The command must not write: installs (npm/yarn/pnpm install or add, corepack) and snapshot updates (-u, --update, --updateSnapshot) are refused. Waits for any running install and for a running reset. Returns the exit code and the last 16 KB of output. Never commits, pushes or checks out anything on the branch.',
    category:    'workspaces',
    schemaDef:   {
      repo:           { type: 'string', description: 'GitHub repo as owner/name' },
      branch:         { type: 'string', description: 'Branch to test' },
      command:        { type: 'string', description: 'Read-only shell command run from the worktree root, e.g. "yarn vitest run path/to/spec.ts". No installs, no snapshot updates.' },
      timeoutSeconds: { type: 'number', optional: true, description: 'Kill the command after this many seconds (default 600, max 1500; the tool call itself is capped at 30 minutes)' },
    },
    operationTypes: ['read', 'execute'],
    deadlineMs:     30 * 60_000,
    loader:         () => import('./run_branch_tests'),
  },
];
