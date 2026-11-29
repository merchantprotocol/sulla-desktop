// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServerA2aCardAdapter } from './ConversationServerA2aCardAdapter';

type ChannelMessageInput = Parameters<ConversationServerA2aCardAdapter['adapt']>[1];
const asChannelMessage = (value: unknown): ChannelMessageInput => value as ChannelMessageInput;

describe('ConversationServerA2aCardAdapter', () => {
  const adapter = new ConversationServerA2aCardAdapter();
  const baseAgentCard = {
    agentId: 'agent-1',
    ownerUserId: 'owner-1',
    provenance: 'owner_attributed',
    status: 'stored',
  };
  const baseMessage = {
    id: 'message-1',
    seq: 1,
    authorUserId: 'owner-1',
    authorAgentId: 'agent-1',
    kind: 'a2a',
    body: 'Stored response',
    createdAt: '2026-11-28T00:00:00.000Z',
    agentCard: baseAgentCard,
  };
  const validMessage = asChannelMessage(baseMessage);

  it('creates an allow-listed card view model for a stored owner-attributed agent message', () => {
    // risk: provenance; a card must be backed by the same author and owner/agent identities as the stored message
    const viewModel = adapter.adapt('organization', validMessage, 'Owner');

    expect(viewModel).toEqual({
      agentName: 'Agent agent-1',
      body: 'Stored response',
      status: 'Stored',
      attribution: 'Owner',
      storageOnlyCaveat: 'Storage only, not delivery or read confirmation',
    });
  });

  it('marks a medium-risk stored message Flagged without exposing its raw risk metadata', () => {
    // risk: provenance; an untrusted risk field can affect only the approved status label
    const message = asChannelMessage({
      ...baseMessage,
      agentCard: { ...baseAgentCard, risk: 'medium', extra: { private: 'not for presentation' } },
      privateMetadata: { secret: 'not for presentation' },
    });

    const viewModel = adapter.adapt('public', message, 'Owner');

    expect(viewModel?.status).toBe('Flagged');
    expect(viewModel).not.toHaveProperty('agentCard');
    expect(viewModel).not.toHaveProperty('privateMetadata');
    expect(viewModel).not.toHaveProperty('extra');
  });

  it('uses the public display name but does not use it for organization servers', () => {
    // risk: identity; public card labels must not alter the organization-server identity fallback
    const message = asChannelMessage({ ...baseMessage, agentCard: { ...baseAgentCard, displayName: 'Public name' } });

    expect(adapter.adapt('public', message, 'Owner')?.agentName).toBe('Public name');
    expect(adapter.adapt('organization', message, 'Owner')?.agentName).toBe('Agent agent-1');
  });

  it('falls back to a generic attribution when the author name is absent', () => {
    // risk: privacy; missing names must not leak owner IDs into the visible attribution
    expect(adapter.adapt('organization', validMessage, '')?.attribution).toBe('Member');
  });

  it('does not render when message author and card owner IDs disagree', () => {
    // risk: provenance; an agent cannot claim a different human owner
    const message = asChannelMessage({ ...baseMessage, authorUserId: 'other-owner' });

    expect(adapter.adapt('organization', message, 'Owner')).toBeNull();
  });

  it('does not render when message author and card agent IDs disagree', () => {
    // risk: provenance; a card cannot be attached to another agent’s message
    const message = asChannelMessage({ ...baseMessage, authorAgentId: 'other-agent' });

    expect(adapter.adapt('organization', message, 'Owner')).toBeNull();
  });

  it('rejects non-stored or non-owner-attributed cards', () => {
    // risk: provenance; ephemeral or unverified cards must remain ordinary channel messages
    expect(adapter.adapt('organization', asChannelMessage({
      ...baseMessage,
      agentCard: { ...baseAgentCard, status: 'delivered' },
    }), 'Owner')).toBeNull();
    expect(adapter.adapt('organization', asChannelMessage({
      ...baseMessage,
      agentCard: { ...baseAgentCard, provenance: 'unverified' },
    }), 'Owner')).toBeNull();
  });

  it('rejects malformed or missing card data and unsupported server visibility', () => {
    // risk: fail-open rendering; malformed metadata must not be interpreted as a validated card
    const malformed = [null, 'not-an-object', [], { ...baseAgentCard, agentId: '' }, { ...baseAgentCard, ownerUserId: 8 }];

    for (const agentCard of malformed) {
      expect(adapter.adapt('organization', asChannelMessage({ ...baseMessage, agentCard }), 'Owner')).toBeNull();
    }
    expect(adapter.adapt('organization', asChannelMessage({ ...baseMessage, agentCard: undefined }), 'Owner')).toBeNull();
    expect(adapter.adapt('private', validMessage, 'Owner')).toBeNull();
  });

  it('rejects a non-text body rather than manufacturing a card around malformed content', () => {
    // risk: fail-open rendering; the adapter must not promote malformed content into a rich card
    expect(adapter.adapt('organization', asChannelMessage({ ...baseMessage, body: null }), 'Owner')).toBeNull();
  });

  it('preserves message body as inert text data for Vue interpolation', () => {
    // risk: injection; message bodies remain data and are never converted into HTML by the adapter
    const body = '<img src=x onerror=alert(1)>';
    const viewModel = adapter.adapt('organization', asChannelMessage({ ...baseMessage, body }), 'Owner');

    expect(viewModel?.body).toBe(body);
  });

  describe('Cloud sender and recipient metadata', () => {
    const cloudMessage = (a2a: unknown, overrides: Record<string, unknown> = {}) => asChannelMessage({
      ...baseMessage, agentCard: undefined, id: 'a2a-message-0123456789', a2a, ...overrides,
    });
    const parties = {
      sender: { registrationId: 'agent-1', agentName: 'Release Manager', ownerDisplayName: 'Jo Owner', deviceId: 'device-abcdef123456', deviceLabel: null },
      recipient: { registrationId: 'agent-2', agentName: 'QA Manager' },
    };

    it('builds sender person, agent and device plus the recipient agent, with storage-only status', () => {
      // risk: data accuracy; the card must show the real sender and recipient and never claim delivery
      const viewModel = adapter.adapt('organization', cloudMessage(parties), 'Fallback name');

      expect(viewModel).toMatchObject({
        agentName: 'Release Manager',
        status: 'Stored',
        attribution: 'Jo Owner',
        storageOnlyCaveat: 'Storage only, not delivery or read confirmation',
        sender: { agent: 'Release Manager', person: 'Jo Owner', device: 'device-a…' },
        recipient: { agent: 'QA Manager', person: null, device: null },
        messageRef: 'a2a-mess…',
      });
    });

    it('prefers the owner-named device label and falls back to the directory name for the person', () => {
      // risk: data accuracy; the device label the owner chose identifies the machine
      const viewModel = adapter.adapt('public', cloudMessage({
        sender: { ...parties.sender, deviceLabel: 'Studio Mac', ownerDisplayName: null, agentName: null },
        recipient: null,
      }), 'Directory Name');

      expect(viewModel?.sender).toEqual({ agent: 'Unknown agent', person: null, device: 'Studio Mac' });
      expect(viewModel?.attribution).toBe('Directory Name');
      expect(viewModel?.recipient).toBeNull();
    });

    it('refuses sender metadata that does not belong to the authoring agent or an unsupported server', () => {
      // risk: provenance; a card can never be attributed to an agent that did not author the message
      expect(adapter.adapt('organization', cloudMessage({ ...parties, sender: { ...parties.sender, registrationId: 'agent-9' } }), 'Owner')).toBeNull();
      expect(adapter.adapt('organization', cloudMessage(parties, { authorAgentId: null }), 'Owner')).toBeNull();
      expect(adapter.adapt('direct', cloudMessage(parties), 'Owner')).toBeNull();
      expect(adapter.adapt('organization', cloudMessage(undefined), 'Owner')).toBeNull();
    });
  });
});
