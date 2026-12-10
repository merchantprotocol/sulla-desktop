// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { runCommand } from '../util/CommandRunner';

export interface MissingCheckoutJob {
  jobId: string;
  branch?: string;
}

type PathProbe = (absolutePath: string) => Promise<boolean | undefined>;
type CheckoutLookup = (absolutePath: string) => Promise<MissingCheckoutJob | undefined>;

/** Explains why a worker checkout is unavailable and points managers to its GitHub branch. */
export class MissingCheckoutExplainer {
  constructor(
    private readonly pathExists: PathProbe = MissingCheckoutExplainer.pathExistsInExecutionEnvironment,
    private readonly lookupCheckout: CheckoutLookup = MissingCheckoutExplainer.lookupWorkspaceJob,
  ) {}

  async explainIfMissing(absolutePath: string, genericExplanation = true): Promise<string | undefined> {
    if (!absolutePath.startsWith('/')) return undefined;

    let exists: boolean | undefined;
    try {
      exists = await this.pathExists(absolutePath);
    } catch {
      return undefined;
    }
    if (exists !== false) return undefined;

    let checkout: MissingCheckoutJob | undefined;
    try {
      checkout = await this.lookupCheckout(path.resolve(absolutePath));
    } catch {
      // The explanation is helpful but must never mask the original Git result.
      checkout = undefined;
    }
    if (!checkout && !genericExplanation) return undefined;

    if (checkout) {
      const branch = checkout.branch
        ? ` Use GitHub branch "${ checkout.branch }" or its PR instead.`
        : ' Use its GitHub branch or PR instead.';
      return `That checkout lived inside worker job ${ checkout.jobId }'s container, which is not available here.${ branch }`;
    }

    return 'This checkout is not available in this environment. If it came from a worker job, that job\'s container was pruned; use the pushed GitHub branch or PR instead.';
  }

  private static async pathExistsInExecutionEnvironment(absolutePath: string): Promise<boolean | undefined> {
    const result = await runCommand(
      `test -e ${ this.shellQuote(absolutePath) }`,
      [],
      { runInGuest: true, timeoutMs: 10_000 },
    );
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    return undefined;
  }

  private static async lookupWorkspaceJob(absolutePath: string): Promise<MissingCheckoutJob | undefined> {
    const { getJobsForList } = await import('../agents/jobRegistry');
    const jobs = await getJobsForList(1_000, true);
    const matches = jobs.flatMap(job => job.tasks
      .filter(task => task.workspacePath && path.resolve(task.workspacePath) === absolutePath)
      .map(task => ({ jobId: job.jobId, branch: task.branch, createdAt: job.createdAt })));
    matches.sort((left, right) => right.createdAt - left.createdAt);
    const match = matches[0];
    return match ? { jobId: match.jobId, branch: match.branch } : undefined;
  }

  private static shellQuote(value: string): string {
    return `'${ value.replace(/'/g, `'"'"'`) }'`;
  }
}
