// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

// @ts-ignore The Vault console fixture is JavaScript with no declaration file; ts-ignore keeps this valid in every typecheck graph.
import { ItemEditorView } from '../../../../../../services/sulla-vault/console/local/app/ItemEditorView.js';
// @ts-ignore The Vault console fixture is JavaScript with no declaration file; ts-ignore keeps this valid in every typecheck graph.
import { ItemDetailView } from '../../../../../../services/sulla-vault/console/local/app/ItemDetailView.js';

const editorFields = (overrides: Record<string, any> = {}): Record<string, any> => ({
  'item-type': { value: 'integration' },
  website: { value: '' },
  'policy-expiry': { value: '' },
  name: { value: 'Synthetic account' },
  favorite: { checked: false },
  username: { value: '' },
  'item-password': { value: '' },
  notes: { value: '' },
  'policy-mode': { value: 'agents' },
  'policy-level': { value: 'full' },
  'policy-sites': { value: '' },
  'ask-first': { checked: false },
  'allow-server-agents': { checked: false },
  'integration-id': { value: 'synthetic' },
  'account-id': { value: 'owner' },
  'proxy-hosts': { value: '' },
  'item-id': { value: 'fixture-item' },
  revision: { value: '7' },
  ...overrides,
});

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

  // Story: Jonathon's integration account save keeps every hidden secret field the form did not show
  // Asked: 2026-12-14 · Source: ACCEPTANCE-vault-hands-over-values.md V7
  // Catches: saving the first 20 visible properties erasing a password or a later stored property
  it('preserves integration secrets hidden by the editor', () => {
    const fields = editorFields();
    const visibleProperties = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field-${index}`, `edited-${index}`]));
    const storedProperties = {
      ...Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field-${index}`, `stored-${index}`])),
      'hidden-api-token': 'synthetic-hidden-value',
    };
    const view = new ItemEditorView(
      { byId: (id: string) => fields[id] },
      {},
      {
        editingItem: {
          type: 'apiKey',
          password: 'synthetic-shared-password',
          integration: { integrationId: 'synthetic', accountId: 'owner', properties: storedProperties },
          agentPolicy: { mode: 'agents', level: 'full' },
        },
      },
      { read: () => [] },
      { read: () => visibleProperties },
      { read: () => [] },
    );

    const payload = view.payload();
    expect(payload.password).toBe('synthetic-shared-password');
    expect(payload.integration.properties).toEqual({
      ...visibleProperties,
      'hidden-api-token': 'synthetic-hidden-value',
    });
  });

  // Story: Jonathon sees whether an integration account save succeeded or failed
  // Asked: 2026-12-14 · Source: ACCEPTANCE-vault-hands-over-values.md V8
  // Catches: a completed or rejected save leaving the user with no outcome confirmation
  it('reports both successful and failed save outcomes', async() => {
    const fields = editorFields();
    const messages: Array<[string, boolean?]> = [];
    const request = vi.fn()
      .mockResolvedValueOnce({ id: 'fixture-item' })
      .mockRejectedValueOnce(new Error('Synthetic save failed'));
    const view = new ItemEditorView(
      { byId: (id: string) => fields[id], message: (message: string, error?: boolean) => messages.push([message, error]) },
      { request },
      { editingItem: {}, selectedId: '' },
      { read: () => [] },
      { read: () => ({}) },
      { read: () => [] },
    );
    view.payload = () => ({ name: 'Synthetic account' });
    view.navigator = { loadItems: vi.fn(), showBrowser: vi.fn() };

    await view.save();
    await view.save();

    expect(messages).toHaveLength(2);
    expect(messages[0][0]).toEqual(expect.any(String));
    expect(messages[0][0]).not.toHaveLength(0);
    expect(messages[0][1]).not.toBe(true);
    expect(messages[1][0]).toEqual(expect.any(String));
    expect(messages[1][0]).not.toHaveLength(0);
    expect(messages[1][1]).toBe(true);
  });

  // Story: Jonathon can edit a Vault account without waiting for its activity log
  // Asked: 2026-12-14 · Source: ACCEPTANCE-vault-hands-over-values.md V8
  // Catches: an unresolved activity request keeping Edit disabled after the account itself loaded
  it('enables editing as soon as the account reveal completes', async() => {
    const never = new Promise(() => {});
    const fields: Record<string, any> = {
      'detail-empty': { hidden: false },
      'detail-content': { hidden: true },
      'edit-item': { onclick: null as null | (() => void), disabled: true },
      'activity-count': { textContent: '' },
      'detail-activity': { textContent: '' },
    };
    const state = {
      detailGeneration: 0,
      selectedId: '',
      editingItem: null,
      nextDetailGeneration() { return ++this.detailGeneration; },
    };
    const onEdit = vi.fn();
    const view = new ItemDetailView(
      { byId: (id: string) => fields[id] },
      {
        revealItem: async() => ({ id: 'fixture-item', revision: 7, item: { name: 'Synthetic account' } }),
        request: () => never,
      },
      state,
      { render: vi.fn() },
      {},
      {},
    );
    view.renderItem = vi.fn();
    view.onEdit = onEdit;

    await view.select('fixture-item');

    expect(fields['edit-item'].disabled).toBe(false);
    fields['edit-item'].onclick?.();
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'fixture-item', revision: 7 }));
    expect(fields['activity-count'].textContent).toBe('…');
  });
});
