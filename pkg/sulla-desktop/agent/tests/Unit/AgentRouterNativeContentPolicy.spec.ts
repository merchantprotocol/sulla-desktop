// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { AgentRouterNativeContentPolicy } from '@pkg/pages/AgentRouterNativeContentPolicy';

describe('AgentRouterNativeContentPolicy', () => {
  it.each(['chat', 'conversations', 'secretary', 'decide'])('keeps %s in a dedicated view when per-tab mode is disabled', mode => {
    const policy = new AgentRouterNativeContentPolicy(false);

    expect(policy.shouldUseDedicatedView(mode)).toBe(true);
  });

  it('keeps ordinary tabs in the shell when per-tab mode is disabled', () => {
    const policy = new AgentRouterNativeContentPolicy(false);

    expect(policy.shouldUseDedicatedView('welcome')).toBe(false);
    expect(policy.shouldUseDedicatedView('paper')).toBe(false);
    expect(policy.shouldUseDedicatedView('browser')).toBe(false);
  });
});
