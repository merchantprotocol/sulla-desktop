// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

import type { AgentContainerRuntimeBinding } from './AgentContainerRuntimeRegistry';

/**
 * Checks a delegated task's `workspacePath` before any worker container exists.
 *
 * A seed can only be copied from a clean checkout inside the live calling agent
 * container. Requests that can never succeed (a VM /mnt/worktrees path, a relative
 * path, or a caller with no live container binding) are refused at spawn time so no
 * worker container is created only to fail and linger until pruning.
 */
export class ContainerWorkspaceSeedRequest {
  static readonly LEGACY_VM_WORKTREES = '/mnt/worktrees';

  constructor(private readonly currentCaller: () => AgentContainerRuntimeBinding | undefined) {}

  /** True when the caller asked for no seed: the field is absent, null, or the empty string. */
  omitted(workspacePath: unknown): boolean {
    return workspacePath === undefined || workspacePath === null || workspacePath === '';
  }

  /** Returns why the seed request cannot be honoured, or undefined when it may proceed. */
  problem(workspacePath: unknown): string | undefined {
    if (this.omitted(workspacePath)) return undefined;
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
      return 'workspacePath must be a non-empty absolute path inside your own container.';
    }
    if (/[\r\n\0]/.test(workspacePath) || !path.posix.isAbsolute(workspacePath)) {
      return 'workspacePath must be an absolute path inside your own container.';
    }
    const normalized = path.posix.normalize(workspacePath);
    const legacy = ContainerWorkspaceSeedRequest.LEGACY_VM_WORKTREES;
    if (normalized === legacy || normalized.startsWith(`${ legacy }/`)) {
      return 'workspacePath under /mnt/worktrees is no longer supported; pass a clean, pushed checkout inside your own container, or omit workspacePath and let the worker clone the branch.';
    }
    const caller = this.currentCaller();
    if (!caller?.podId || caller.origin === 'inventory') {
      return 'workspacePath seeding needs a live calling agent container; omit workspacePath and let the worker clone the branch instead.';
    }
    // A shared-workspace session's podId is virtual: there is no container of that name to seed from.
    if (caller.exec) {
      return 'shared-workspace callers pass repo/branch instead of workspacePath; push your branch and pass it as branch.';
    }
    return undefined;
  }
}
