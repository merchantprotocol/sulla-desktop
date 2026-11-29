// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentDefinitionRoutableAgentSource } from './ConversationAgentRegistrarSources';

describe('AgentDefinitionRoutableAgentSource', () => {
  it('registers enabled non-archived agents with a nonblank normalized slug only', async() => { // risk: permissions; disabled, archived or unaddressable local agents must never receive Cloud registrations
    const source = new AgentDefinitionRoutableAgentSource({
      list: async() => [
        { slug: ' enabled-agent ', name: '  Enabled Agent ', enabled: true, status: 'production' },
        { slug: 'disabled-agent', name: 'Disabled Agent', enabled: false, status: 'production' },
        { slug: 'archived-agent', name: 'Archived Agent', enabled: true, status: 'archive' },
        { slug: '  ', name: 'Blank Slug', enabled: true, status: 'production' },
      ] as any,
    });

    await expect(source.listEnabledRoutableAgents()).resolves.toEqual([
      { localAgentId: 'enabled-agent', displayName: 'Enabled Agent' },
    ]);
  });
});
