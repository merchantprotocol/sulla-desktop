// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { ConversationDiscoveryController } from './ConversationDiscoveryController';

const row = (id: string, joined = false) => ({ id, name: `Server ${ id }`, visibility: 'public', discovery: 'listed', joined });

function gateway() {
  return {
    discover: vi.fn(async () => [row('a'), row('b', true)] as unknown[]),
    join: vi.fn(async (serverId: string) => ({ ok: true as const, serverId })),
    redeemInvite: vi.fn(async (_input: string) => ({ ok: true as const, serverId: 'a' })),
  };
}

describe('ConversationDiscoveryController', () => {
  it('lists real listed servers and flips a joined card to Joined', async () => {
    // risk: data accuracy; the card must reflect a membership Cloud confirmed
    const fake = gateway();
    const controller = new ConversationDiscoveryController(fake);
    await controller.load();
    expect(controller.props().sections.matched).toBe(2);
    await expect(controller.join('a')).resolves.toBe('a');
    const cards = [...controller.props().sections.others];
    expect(cards.find(card => card.id === 'a')?.joined).toBe(true);
  });

  it('shows Joined for a server the viewer owns even when Discover says joined:false', async () => {
    // risk: membership; the owner was offered Join on their own server's Discover card
    const fake = gateway();
    const controller = new ConversationDiscoveryController(fake, undefined, () => ['a']);
    await controller.load();
    const cards = controller.props().sections.others;
    expect(cards.find(card => card.id === 'a')?.joined).toBe(true);
    expect(cards.find(card => card.id === 'b')?.joined).toBe(true);
    // Unknown ids change nothing.
    const before = controller.state.version;
    controller.applyKnownMemberships(['missing']);
    expect(controller.state.version).toBe(before);
  });

  it('runs one membership request at a time', async () => {
    // risk: duplicate writes; a double click must not send two joins
    const fake = gateway();
    let finish!: () => void;
    fake.join.mockImplementation((serverId: string) => new Promise<{ ok: true; serverId: string }>(resolve => { finish = () => resolve({ ok: true, serverId }); }));
    const controller = new ConversationDiscoveryController(fake);
    const first = controller.join('a');
    await expect(controller.join('a')).resolves.toBeNull();
    await expect(controller.redeemInvite('https://sulla.example/invite/x')).resolves.toBeNull();
    finish();
    await first;
    expect(fake.join).toHaveBeenCalledTimes(1);
    expect(fake.redeemInvite).not.toHaveBeenCalled();
  });

  it('reports a refused join plainly and returns no server to open', async () => {
    // risk: access control; a failed join must not open the server or echo Cloud text
    const fake = gateway();
    fake.join.mockResolvedValue({ ok: false, reason: 'not_signed_in' } as never);
    const controller = new ConversationDiscoveryController(fake);
    await expect(controller.join('a')).resolves.toBeNull();
    expect(controller.state.message).toBe('Sign in to Sulla Cloud to join servers.');
    expect(controller.state.pendingServerId).toBeNull();
  });

  it('rejects a malformed invite without opening anything', async () => {
    // risk: input validation; text that isn't an invite never reaches Cloud or opens a server
    const fake = gateway();
    fake.redeemInvite.mockResolvedValue({ ok: false, reason: 'malformed' } as never);
    const controller = new ConversationDiscoveryController(fake);
    await expect(controller.redeemInvite('hello')).resolves.toBeNull();
    expect(controller.state.inviteMessage).toBe('That isn\'t a Sulla invite link or code.');
    expect(controller.state.inviteBusy).toBe(false);
  });

  it('shows the error state when the directory cannot load, and ignores an overtaken load', async () => {
    // risk: data accuracy; a stale response must not replace a newer one
    const fake = gateway();
    let late!: (rows: unknown[]) => void;
    fake.discover.mockImplementationOnce(() => new Promise<unknown[]>(resolve => { late = resolve; })).mockRejectedValueOnce(new Error('offline'));
    const controller = new ConversationDiscoveryController(fake);
    const first = controller.load();
    await controller.load();
    late([row('stale')]);
    await first;
    expect(controller.state.loadState).toBe('error');
    expect(controller.props().sections.matched).toBe(0);
  });

  it('narrows Discover to the selected sidebar category and marks that row selected', async () => {
    // risk: data accuracy; picking a category must filter the grid without another Cloud request
    const fake = gateway();
    fake.discover.mockResolvedValue([
      { ...row('auto'), category: 'automation' },
      { ...row('a2a'), category: 'agents_a2a' },
      row('none'),
    ]);
    const controller = new ConversationDiscoveryController(fake);
    await controller.load();
    expect(controller.categories().map(item => [item.key, item.label, item.icon, item.selected])).toEqual([
      ['featured', 'Featured', 'compass', true], ['automation', 'Automation', 'hash', false], ['small_business', 'Small business', 'hash', false],
      ['developers', 'Developers', 'hash', false], ['creators', 'Creators', 'hash', false], ['agents_a2a', 'Agents and a2a', 'link', false],
      ['support', 'Support', 'hash', false],
    ]);

    controller.setCategory('agents_a2a');
    expect(controller.props().category).toBe('agents_a2a');
    expect(controller.props().groups.flatMap(group => group.cards.map(card => card.id))).toEqual(['a2a']);
    expect(controller.categories().filter(item => item.selected).map(item => item.key)).toEqual(['agents_a2a']);
    expect(fake.discover).toHaveBeenCalledTimes(1);

    controller.setCategory('not-a-category');
    expect(controller.props().category).toBe('featured');
    expect(controller.props().sections.matched).toBe(3);
  });
});

