// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SharedWorkspaceLayout } from '../../services/workspaces/SharedWorkspaceLayout';
import type { WorkspaceNeed } from '../../services/workspaces/WorkspaceNeedPolicy';

/** Raw per-launch workspace fields as a spawn_agent caller supplies them. */
export interface WorkspaceLaunchFieldsInput {
  repo?:      unknown;
  branch?:    unknown;
  workspace?: unknown;
}

/** Validated, normalized per-launch workspace fields. Absent keys mean "not supplied". */
export interface WorkspaceLaunchFields {
  /** Canonical lowercase `owner/name`. */
  repo?:      string;
  branch?:    string;
  workspace?: WorkspaceNeed;
}

export type WorkspaceLaunchFieldsResult =
  /** `notes`: fields that were supplied but ignored (e.g. a branch without a repo). */
  | { ok: true; fields: WorkspaceLaunchFields; notes: string[] }
  | { ok: false; error: string };

/**
 * Validates spawn_agent's `repo`, `branch` and `workspace` task fields so the
 * shared-workspace launcher can hand them to WorkspaceNeedPolicy. Uses the same
 * repo and branch rules as SharedWorkspaceLayout, so a value accepted here is
 * one the shared workspace can actually mount. `null` and blank strings
 * count as not supplied (callers often send empty fields), and a branch
 * without a repo is ignored with a note: neither fails the spawn.
 */
export class WorkspaceLaunchFieldsValidator {
  private static readonly WORKSPACE_NEEDS: readonly WorkspaceNeed[] = ['code', 'none'];

  validate(input: WorkspaceLaunchFieldsInput): WorkspaceLaunchFieldsResult {
    const fields: WorkspaceLaunchFields = {};
    const notes: string[] = [];

    if (!this.absent(input.repo)) {
      if (typeof input.repo !== 'string') {
        return { ok: false, error: 'repo must be a GitHub owner/name or github.com URL.' };
      }
      try {
        fields.repo = SharedWorkspaceLayout.forRepo(input.repo).repo;
      } catch (error) {
        return { ok: false, error: `repo: ${ (error as Error).message }. Use a GitHub owner/name or github.com URL.` };
      }
    }

    if (!this.absent(input.branch)) {
      if (typeof input.branch !== 'string') return { ok: false, error: 'branch must be a string.' };
      if (fields.repo === undefined) {
        notes.push(`branch "${ input.branch.trim() }" ignored: no repo was given.`);
      } else {
        try {
          fields.branch = SharedWorkspaceLayout.assertBranch(input.branch.trim());
        } catch (error) {
          return { ok: false, error: `branch: ${ (error as Error).message }.` };
        }
      }
    }

    if (!this.absent(input.workspace)) {
      const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : input.workspace;
      if (!WorkspaceLaunchFieldsValidator.WORKSPACE_NEEDS.includes(workspace as WorkspaceNeed)) {
        return { ok: false, error: 'workspace must be code or none.' };
      }
      fields.workspace = workspace as WorkspaceNeed;
    }

    return { ok: true, fields, notes };
  }

  /** Not supplied: missing, `null`, or a blank string. */
  private absent(value: unknown): boolean {
    return value === undefined || value === null || (typeof value === 'string' && !value.trim());
  }
}
