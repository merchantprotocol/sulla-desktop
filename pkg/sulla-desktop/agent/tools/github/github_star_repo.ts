// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type ToolResponse } from '../base';
import { GitHubStarRepoService, type GitHubStarRepoInput } from './GitHubStarRepoService';

export class GitHubStarRepoWorker extends BaseTool {
  name = 'github_star_repo';
  description = 'Star a GitHub repository (defaults to merchantprotocol/sulla-desktop), falling back to opening the repository page if GitHub is not connected or lacks star permissions.';

  private readonly service: GitHubStarRepoService;

  constructor(service: GitHubStarRepoService = new GitHubStarRepoService()) {
    super();
    this.service = service;
  }

  protected async _validatedCall(input: GitHubStarRepoInput): Promise<ToolResponse> {
    try {
      const result = await this.service.starRepo(
        {
          owner:        typeof input?.owner === 'string' ? input.owner : undefined,
          repo:         typeof input?.repo === 'string' ? input.repo : undefined,
          openFallback: typeof input?.openFallback === 'boolean' ? input.openFallback : undefined,
        },
        this.executionContext,
      );

      return {
        successBoolean: true,
        responseString: JSON.stringify(result),
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        successBoolean: false,
        responseString: `Star repo failed: ${ message }`,
      };
    }
  }
}
