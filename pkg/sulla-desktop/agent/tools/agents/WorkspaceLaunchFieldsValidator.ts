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
  | { ok: true; fields: WorkspaceLaunchFields }
  | { ok: false; error: string };

/**
 * Validates spawn_agent's `repo`, `branch` and `workspace` task fields so the
 * shared-workspace launcher can hand them to WorkspaceNeedPolicy. Uses the same
 * repo and branch rules as SharedWorkspaceLayout, so a value accepted here is
 * one the shared workspace can actually mount.
 */
export class WorkspaceLaunchFieldsValidator {
  private static readonly WORKSPACE_NEEDS: readonly WorkspaceNeed[] = ['code', 'none'];

  validate(input: WorkspaceLaunchFieldsInput): WorkspaceLaunchFieldsResult {
    const fields: WorkspaceLaunchFields = {};

    if (input.repo !== undefined) {
      if (typeof input.repo !== 'string' || !input.repo.trim()) {
        return { ok: false, error: 'repo must be a GitHub owner/name or github.com URL.' };
      }
      try {
        fields.repo = SharedWorkspaceLayout.forRepo(input.repo).repo;
      } catch (error) {
        return { ok: false, error: `repo: ${ (error as Error).message }. Use a GitHub owner/name or github.com URL.` };
      }
    }

    if (input.branch !== undefined) {
      if (typeof input.branch !== 'string') return { ok: false, error: 'branch must be a string.' };
      if (fields.repo === undefined) return { ok: false, error: 'branch requires repo.' };
      try {
        fields.branch = SharedWorkspaceLayout.assertBranch(input.branch.trim());
      } catch (error) {
        return { ok: false, error: `branch: ${ (error as Error).message }.` };
      }
    }

    if (input.workspace !== undefined) {
      if (!WorkspaceLaunchFieldsValidator.WORKSPACE_NEEDS.includes(input.workspace as WorkspaceNeed)) {
        return { ok: false, error: 'workspace must be code or none.' };
      }
      fields.workspace = input.workspace as WorkspaceNeed;
    }

    return { ok: true, fields };
  }
}
