// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { MissingCheckoutExplainer } from '../../../../tools/github/MissingCheckoutExplainer';

describe('MissingCheckoutExplainer', () => {
  it('points a missing worker checkout to its recorded GitHub branch', async() => {
    // risk: lost work — managers need the pushed branch after a worker container is pruned.
    const explainer = new MissingCheckoutExplainer(
      async() => false,
      async absolutePath => absolutePath === '/agents/job/repo'
        ? { jobId: 'agent-job-1', branch: 'feature/saved-work' }
        : undefined,
    );

    await expect(explainer.explainIfMissing('/agents/job/repo')).resolves.toBe(
      'That checkout lived inside worker job agent-job-1\'s container, which is not available here. Use GitHub branch "feature/saved-work" or its PR instead.',
    );
  });

  it('uses a cautious generic message when no job matches', async() => {
    // risk: misleading handoff — a bad path should not be stated as a known worker checkout.
    const explainer = new MissingCheckoutExplainer(async() => false, async() => undefined);

    await expect(explainer.explainIfMissing('/agents/expired/repo')).resolves.toBe(
      'This checkout is not available in this environment. If it came from a worker job, that job\'s container was pruned; use the pushed GitHub branch or PR instead.',
    );
  });

  it('does not invent a branch when the matching job has none recorded', async() => {
    // risk: false provenance — never guess a worker branch that the registry did not record.
    const explainer = new MissingCheckoutExplainer(async() => false, async() => ({ jobId: 'agent-job-2' }));

    await expect(explainer.explainIfMissing('/agents/job/repo')).resolves.toBe(
      'That checkout lived inside worker job agent-job-2\'s container, which is not available here. Use its GitHub branch or PR instead.',
    );
  });

  it('preserves the original git_clone error when no worker checkout matches', async() => {
    // risk: misleading clone failure — ordinary destination errors must not be hidden.
    const explainer = new MissingCheckoutExplainer(async() => false, async() => undefined);

    await expect(explainer.explainIfMissing('/agents/new/repo', false)).resolves.toBeUndefined();
  });

  it('does not replace ordinary Git errors when the path exists or cannot be probed', async() => {
    // risk: error masking — a real Git error must survive an inconclusive path probe.
    const existing = new MissingCheckoutExplainer(async() => true, async() => undefined);
    const unknown = new MissingCheckoutExplainer(async() => undefined, async() => undefined);

    await expect(existing.explainIfMissing('/agents/active/repo')).resolves.toBeUndefined();
    await expect(unknown.explainIfMissing('/agents/active/repo')).resolves.toBeUndefined();
  });
});
