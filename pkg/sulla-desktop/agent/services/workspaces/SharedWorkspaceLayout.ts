// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { AgentRuntimeWorkloads } from '../AgentRuntimeWorkloads';
import { GUEST_RUNTIME_ROOT } from '../GuestRuntimeTransport';

/** Guest root for shared workspaces. Per-agent sandboxes use `${GUEST_RUNTIME_ROOT}/agents`. */
export const SHARED_WORKSPACES_ROOT = `${ GUEST_RUNTIME_ROOT }/shared-workspaces`;
/** One package store for every workspace (and, later, sandboxed agent containers). */
export const SHARED_PACKAGE_STORE_VOLUME = 'sulla-shared-pkg-store-v1';
export const SHARED_PACKAGE_STORE_MOUNT = '/opt/sulla/pkg-store';
export const SHARED_WORKSPACE_MODE_LABEL_VALUE = 'shared-v1';
/**
 * Never `agent`: the per-agent pruners and reconcilers select `com.sulla.workload=agent`.
 * One source of truth with the watchers and counters (AgentRuntimeWorkloads).
 */
export const SHARED_WORKSPACE_WORKLOAD = AgentRuntimeWorkloads.SHARED_WORKSPACE;
/** Never `sulla-agent-`: every per-agent cleanup path matches that prefix. */
export const SHARED_WORKSPACE_CONTAINER_PREFIX = 'sulla-ws-';

const NAME_PART = /^[a-z0-9_.-]+$/;

/**
 * Every name and path one repo's shared workspace uses. Derived only from the
 * normalized repo, so two Sulla processes (or a reset) agree on them, and none
 * of them can collide with a per-agent sandbox container on the same repo.
 */
export class SharedWorkspaceLayout {
  readonly owner: string;
  readonly name: string;

  private constructor(owner: string, name: string) {
    this.owner = owner;
    this.name = name;
  }

  /** Accepts `owner/name`, `owner/name.git`, or a github.com https/ssh URL. Case-insensitive like GitHub. */
  static forRepo(input: string): SharedWorkspaceLayout {
    const trimmed = input.trim()
      .replace(/^git@github\.com:/i, '')
      .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
    const parts = trimmed.split('/');
    if (parts.length !== 2) throw new Error(`Not a GitHub owner/name repository: ${ input }`);
    const [owner, name] = parts;
    for (const part of [owner, name]) {
      if (!NAME_PART.test(part) || part === '.' || part === '..') throw new Error(`Invalid repository name: ${ input }`);
    }
    // GitHub owners cannot contain `--`, so `<owner>--<name>` is unambiguous.
    if (owner.includes('--')) throw new Error(`Invalid repository owner: ${ input }`);
    return new SharedWorkspaceLayout(owner, name);
  }

  get repo(): string { return `${ this.owner }/${ this.name }` }
  get slug(): string { return `${ this.owner }--${ this.name }` }
  get containerName(): string { return `${ SHARED_WORKSPACE_CONTAINER_PREFIX }${ this.slug }`.slice(0, 200) }

  /** Bind-mounted into the container at the same path, so git worktree metadata is valid on both sides. */
  get root(): string { return `${ SHARED_WORKSPACES_ROOT }/${ this.slug }` }
  get checkoutPath(): string { return `${ this.root }/main` }
  get worktreesDir(): string { return `${ this.root }/wt` }
  get readOnlyWorktreesDir(): string { return `${ this.root }/wt-ro` }
  get stateDir(): string { return `${ this.root }/.sulla` }
  get leasesDir(): string { return `${ this.stateDir }/leases` }
  /** Local-only work copied out before a reset. Inside the state dir: visible in the container, never wiped. */
  get rescueDir(): string { return `${ this.stateDir }/rescue` }

  get ensureLock(): string { return `${ this.stateDir }/ensure.lock` }
  get gitLock(): string { return `${ this.stateDir }/git.lock` }
  get leaseLock(): string { return `${ this.stateDir }/leases.lock` }
  get packagesLock(): string { return `${ this.stateDir }/packages.lock` }
  get packagesGateLock(): string { return `${ this.stateDir }/packages-gate.lock` }
  get installMarker(): string { return `${ this.stateDir }/install.sha256` }

  /** Readable and collision-free: `feature/a` and `feature-a` get different hashes. */
  branchSlug(branch: string): string {
    const readable = branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '').slice(0, 60) || 'branch';
    const hash = crypto.createHash('sha256').update(branch).digest('hex').slice(0, 8);
    return `${ readable }-${ hash }`;
  }

  worktreePath(branch: string): string { return `${ this.worktreesDir }/${ this.branchSlug(branch) }` }
  readOnlyWorktreePath(branch: string): string { return `${ this.readOnlyWorktreesDir }/${ this.branchSlug(branch) }` }
  leasePath(branch: string): string { return `${ this.leasesDir }/${ this.branchSlug(branch) }.json` }

  labels(): Record<string, string> {
    return {
      'com.sulla.workload':       SHARED_WORKSPACE_WORKLOAD,
      'com.sulla.workspace-repo': this.repo,
      'com.sulla.workspace-mode': SHARED_WORKSPACE_MODE_LABEL_VALUE,
    };
  }

  /** Git refuses names like `..`, `@{`, leading `-`; reject them before they reach a shell argument. */
  static assertBranch(branch: string): string {
    if (!branch || branch.length > 200 || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') ||
      branch.endsWith('.lock') || branch.endsWith('.') || /\.\.|@\{|[\s~^:?*[\\\x00-\x1f\x7f]|\/\//.test(branch)) {
      throw new Error(`Invalid branch name: ${ branch }`);
    }
    return branch;
  }
}
