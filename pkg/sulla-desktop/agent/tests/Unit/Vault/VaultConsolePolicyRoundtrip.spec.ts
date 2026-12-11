// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

// @ts-ignore The Vault console fixture is JavaScript with no declaration file; ts-ignore keeps this valid in every typecheck graph.
import { ItemEditorView } from '../../../../../../services/sulla-vault/console/local/app/ItemEditorView.js';

describe('Vault console policy edit round-trip', () => {
  it('preserves the saved named-agent allow-list during an unrelated item edit', () => {
    const fields: Record<string, any> = {
      'item-type': { value: 'login' },
      website: { value: 'https://login.example.test' },
      'policy-expiry': { value: '' },
      name: { value: 'Updated label' },
      favorite: { checked: false },
      username: { value: 'synthetic-user' },
      'item-password': { value: 'synthetic-password' },
      notes: { value: 'updated notes' },
      'policy-mode': { value: 'agents' },
      'policy-level': { value: 'autofill' },
      'policy-sites': { value: 'login.example.test' },
      'ask-first': { checked: false },
      'allow-server-agents': { checked: false },
      'integration-id': { value: '' },
      'account-id': { value: '' },
      'proxy-hosts': { value: '' },
    };
    const view = new ItemEditorView(
      { byId: (id: string) => fields[id] },
      {},
      {
        editingItem: {
          type: 'login',
          agentPolicy: {
            mode: 'agents', level: 'autofill', agents: ['named-agent-a', 'named-agent-b'],
            sites: [], expiresAt: null, askFirst: false, allowServerAgents: false,
          },
          uris: [{ uri: 'https://login.example.test', match: 'default' }],
        },
      },
      { read: () => [] },
      { read: () => ({}) },
      { read: () => [] },
    );

    expect(view.payload().agentPolicy.agents).toEqual(['named-agent-a', 'named-agent-b']);
    expect(view.payload().notes).toBe('updated notes');
  });
});
