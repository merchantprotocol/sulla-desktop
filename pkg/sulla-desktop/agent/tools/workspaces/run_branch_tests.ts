// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { sharedWorkspaceServicesFactory, type SharedWorkspaceServicesFactory } from '../../services/workspaces/SharedWorkspaceServicesFactory';
import { BaseTool, type ToolResponse } from '../base';

/**
 * `workspaces/run_branch_tests`: a manager runs a worker's branch tests in
 * place, without a push (W5). Thin wrapper over BranchTestRunner.
 */
export class RunBranchTestsWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly factory: SharedWorkspaceServicesFactory = sharedWorkspaceServicesFactory) { super(); }

  protected async _validatedCall(input: { repo: string; branch: string; command: string; timeoutSeconds?: number }): Promise<ToolResponse> {
    try {
      const report = await this.factory.testRunner().run({
        repo:           String(input.repo ?? ''),
        branch:         String(input.branch ?? ''),
        command:        String(input.command ?? ''),
        timeoutSeconds: input.timeoutSeconds,
      });
      const verdict = report.timedOut
        ? `timed out after ${ report.timeoutSeconds } s`
        : report.passed ? 'passed (exit 0)' : `failed (exit ${ report.exitCode })`;
      const notes = [
        `${ report.repo } ${ report.branch } (${ report.source === 'writer-worktree' ? 'worker\'s worktree, includes uncommitted work' : 'pushed branch' }): ${ verdict } in ${ report.durationMs } ms.`,
        report.outputTruncated ? `Output: last ${ Buffer.byteLength(report.outputTail) } of ${ report.outputBytes } bytes.` : '',
        report.worktreeChanged ? 'Warning: the command itself changed the worktree (HEAD or git status differ after the run).' : '',
      ].filter(Boolean).join(' ');
      return { successBoolean: true, responseString: `${ notes }\n--- output tail ---\n${ report.outputTail }`, result: report };
    } catch (error) {
      return { successBoolean: false, responseString: `Branch test run failed to start or finish: ${ (error as Error).message }` };
    }
  }
}
