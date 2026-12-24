// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentImageProvider } from './SharedWorkspaceTypes';

/**
 * Tries the primary provider (the launcher-ensured, shared-workspace-labelled
 * image) and, when it throws, the fallback (the agent image already in the
 * guest, unlabelled). Used for the workspace tools only, so reset_workspace
 * and run_branch_tests keep working before the launcher exports
 * `ensureAgentImageForWorkspace` (S2-c) or a labelled image is pinned.
 * When both fail, the error names both causes.
 */
export class FallbackAgentImageProvider implements AgentImageProvider {
  constructor(
    private readonly primary: AgentImageProvider,
    private readonly fallback: AgentImageProvider,
  ) {}

  async image(): Promise<string> {
    try {
      return await this.primary.image();
    } catch (primaryError) {
      try {
        return await this.fallback.image();
      } catch (fallbackError) {
        throw new Error(`${ (fallbackError as Error).message } (labelled image: ${ (primaryError as Error).message })`);
      }
    }
  }
}
