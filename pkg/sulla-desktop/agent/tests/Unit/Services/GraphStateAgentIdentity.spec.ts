// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { BaseThreadState } from '../../../nodes/Graph';
import { GraphStateAgentIdentity } from '../../../services/GraphStateAgentIdentity';

function stateWithMetadata(metadata: Record<string, unknown>): BaseThreadState {
  return { messages: [], metadata } as unknown as BaseThreadState;
}

describe('GraphStateAgentIdentity', () => {
  const identity = new GraphStateAgentIdentity();

  it('adopts a restored channel-owned state and stamps its missing agentId', () => { // risk: identity isolation; recovered history without agentId must resume as its owning agent
    const state = stateWithMetadata({ wsChannel: 'sulla-desktop' });

    expect(identity.belongsTo(state, 'sulla-desktop')).toBe(true);
    expect(identity.adopt(state, 'sulla-desktop')).toBe(state);
    expect(state.metadata.agentId).toBe('sulla-desktop');
  });

  it('rejects a state with another explicit agent identity', () => { // risk: identity isolation; a different agent's graph must not be adopted
    const state = stateWithMetadata({ wsChannel: 'sulla-desktop', agentId: 'other-agent' });

    expect(identity.belongsTo(state, 'sulla-desktop')).toBe(false);
  });

  it('never overwrites an existing agentId while adopting', () => { // risk: identity isolation; adoption must preserve the recorded agent owner
    const state = stateWithMetadata({ wsChannel: 'sulla-desktop', agentId: 'existing-agent' });

    identity.adopt(state, 'sulla-desktop');

    expect(state.metadata.agentId).toBe('existing-agent');
  });
});
