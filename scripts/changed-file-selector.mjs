// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export class ChangedFileSelector {
  constructor(
    processRunner,
    baseRef = process.env.TEST_PR_BASE_REF ?? 'origin/main',
    headRef = process.env.TEST_PR_HEAD_REF ?? 'HEAD',
  ) {
    this.processRunner = processRunner;
    this.baseRef = baseRef;
    this.headRef = headRef;
  }

  async select() {
    const mergeBase = await this.processRunner.capture('git', ['merge-base', this.baseRef, this.headRef]);
    const diffBase = await this.resolveDiffBase(mergeBase);
    const outputs = await Promise.all([
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', diffBase, this.headRef, '--']),
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', '--']),
      this.processRunner.capture('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--']),
    ]);
    return [...new Set(outputs.flatMap(value => value.split('\n')).filter(Boolean))].sort();
  }

  async resolveDiffBase(mergeBase) {
    const mergeCommits = await this.processRunner.capture('git', [
      'rev-list', '--first-parent', '--merges', `${mergeBase}..${this.headRef}`,
    ]);
    for (const mergeCommit of mergeCommits.split('\n').filter(Boolean)) {
      const parents = (await this.processRunner.capture('git', ['rev-list', '--parents', '-n', '1', mergeCommit])).split(' ');
      const [, firstParent, secondParent] = parents;
      // A sync PR's head is a merge commit whose first parent is the PR base. Its second parent
      // is already tested on main, so select the branch-side delta and avoid replaying main's suite.
      if (firstParent === mergeBase && secondParent) return secondParent;
    }
    return mergeBase;
  }
}
