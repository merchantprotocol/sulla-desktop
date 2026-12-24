// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SharedWorkspaceLayout } from '../../services/workspaces/SharedWorkspaceLayout';
import { sharedWorkspaceServicesFactory, type SharedWorkspaceServicesFactory } from '../../services/workspaces/SharedWorkspaceServicesFactory';
import { BaseTool, type ToolResponse } from '../base';
import { WorkspaceResetCallerPolicy } from './WorkspaceResetCallerPolicy';

/**
 * `workspaces/reset_workspace`: the "Reset workspace" action (W4). Thin
 * wrapper over WorkspaceReset through the app's SharedWorkspaceServices.
 * Any agent may preview; only manager agents may confirm
 * (WorkspaceResetCallerPolicy).
 */
export class ResetWorkspaceWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly factory: SharedWorkspaceServicesFactory = sharedWorkspaceServicesFactory,
    private readonly callers: WorkspaceResetCallerPolicy = new WorkspaceResetCallerPolicy(),
  ) { super(); }

  protected async _validatedCall(input: { repo: string; confirm?: boolean }): Promise<ToolResponse> {
    let layout: SharedWorkspaceLayout;
    try {
      layout = SharedWorkspaceLayout.forRepo(String(input.repo ?? ''));
    } catch (error) {
      return { successBoolean: false, responseString: `Invalid repo: ${ (error as Error).message }` };
    }
    const services = this.factory.services();

    if (input.confirm !== true) {
      try {
        const leases = await services.leases.list(layout);
        const attached = leases.map(lease => ({ jobId: lease.jobId, branch: lease.branch }));
        const result = { repo: layout.repo, reset: false, attached };
        return {
          successBoolean: false,
          responseString: `Not reset: pass confirm:true to reset ${ layout.repo }. ${ attached.length } writer(s) attached: ${ JSON.stringify(attached) }. Their running commands fail during a reset; pushed branches come back and local-only work is bundled.`,
          result,
        };
      } catch (error) {
        return { successBoolean: false, responseString: `Not reset: pass confirm:true to reset ${ layout.repo }. (Could not read attached jobs: ${ (error as Error).message })` };
      }
    }

    const caller = this.callers.decide(this.state?.metadata);
    if (!caller.allowed) return { successBoolean: false, responseString: caller.reason, result: { repo: layout.repo, reset: false } };

    try {
      const report = await services.reset.reset(layout.repo);
      const rescued = report.rescued.map(item => ({
        kind:            item.kind,
        branch:          item.branch,
        unpushedCommits: item.unpushedCommits,
        dirty:           item.dirty,
        condition:       item.condition,
        restored:        item.restored,
        bundlePath:      item.bundlePath,
        patchPath:       item.patchPath,
        untrackedPath:   item.untrackedPath,
      }));
      const result = {
        repo:          report.repo,
        reset:         true,
        restored:      report.restored,
        rescued,
        rescuedStashes: rescued.filter(item => item.kind === 'stash').map(item => item.branch),
        attachedJobs:  report.attachedJobs,
        preservedRoot: report.preservedRoot,
        durationMs:    report.durationMs,
      };
      const summary = [
        `Reset ${ report.repo } in ${ report.durationMs } ms.`,
        `Restored ${ report.restored.length } branch(es)${ report.restored.length ? `: ${ report.restored.join(', ') }` : '' }.`,
        rescued.length ? `Rescued local-only work for ${ rescued.length } item(s) (see rescued for bundle/patch paths).` : 'No local-only work needed rescuing.',
        report.preservedRoot ? `The old workspace could not be inspected; it was moved intact to ${ report.preservedRoot }.` : '',
      ].filter(Boolean).join(' ');
      return { successBoolean: true, responseString: `${ summary }\n${ JSON.stringify(result, null, 2) }`, result };
    } catch (error) {
      return { successBoolean: false, responseString: `Reset of ${ layout.repo } failed: ${ (error as Error).message }` };
    }
  }
}
