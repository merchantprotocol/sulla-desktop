// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { DiscoveryDirectoryModel } from './DiscoveryDirectoryModel';

const NOW = 1_800_000_000_000;
const future = NOW / 1000 + 300;
const listed = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, visibility: 'public', discovery: 'listed', joined: false, ...extra });
const ids = (cards: readonly { id: string }[]) => cards.map(card => card.id);

describe('DiscoveryDirectoryModel', () => {
  it('puts staff-official servers only in Official and ranked servers in Popular, ordered by rank', () => {
    // risk: data accuracy; Official must come only from Cloud's registry and Popular must follow Cloud's rank, not list order
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([
      listed('third', 'Third', { discoverMetadata: { popularity: { rank: 3, expiresAt: future } } }),
      listed('plain', 'Plain'),
      listed('first', 'First', { discoverMetadata: { popularity: { rank: 1, expiresAt: future } } }),
      listed('staff', 'Staff Room', { discoverMetadata: { official: true, popularity: { rank: 2, expiresAt: future } } }),
    ]);
    const sections = model.sections();
    expect(ids(sections.official)).toEqual(['staff']);
    expect(ids(sections.popular)).toEqual(['first', 'third']);
    expect(ids(sections.others)).toEqual(['plain']);
    expect(sections.matched).toBe(4);
    expect(sections.official[0].official).toBe(true);
    expect(sections.popular.map(card => card.popularityRank)).toEqual([1, 3]);
  });

  it('drops expired or malformed popularity instead of showing a stale Popular this week', () => {
    // risk: data accuracy; an expired rank must not keep a server in Popular this week
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([
      listed('expired', 'Expired', { discoverMetadata: { popularity: { rank: 1, expiresAt: NOW / 1000 } } }),
      listed('zero', 'Zero', { discoverMetadata: { popularity: { rank: 0, expiresAt: future } } }),
      listed('fraction', 'Fraction', { discoverMetadata: { popularity: { rank: 1.5, expiresAt: future } } }),
      listed('ms', 'Millis', { discoverMetadata: { popularity: { rank: 2, expiresAt: String(future) } } }),
      listed('live', 'Live', { discoverMetadata: { popularity: { rank: 4, expiresAt: future } } }),
    ]);
    expect(ids(model.sections().popular)).toEqual(['live']);
    expect(ids(model.sections().others)).toEqual(['expired', 'zero', 'fraction', 'ms']);
  });

  it('only keeps public, org-less, listed servers with a known membership state', () => {
    // risk: tenant isolation; organization or unlisted servers must never appear in public Discover
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([
      listed('ok', 'Open'),
      listed('org', 'Org', { orgId: 'org-1' }),
      listed('private', 'Team', { visibility: 'organization' }),
      listed('unlisted', 'Hidden', { discovery: 'unlisted' }),
      listed('invite', 'Invite only', { discovery: 'invite_only' }),
      listed('unknown', 'Unknown', { joined: undefined }),
      listed('', 'No id'),
      listed('blank', '   '),
      listed('ok', 'Duplicate'),
      null,
      'server',
    ]);
    expect(model.size).toBe(1);
    expect(model.sections().others).toEqual([expect.objectContaining({ id: 'ok', name: 'Open' })]);
    model.load({ servers: [] });
    expect(model.size).toBe(0);
  });

  it('filters every section by server name, case and whitespace insensitive', () => {
    // risk: data accuracy; search must not hide matching servers or leak non-matching ones into a section
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([
      listed('a', 'Store Owners', { discoverMetadata: { official: true } }),
      listed('b', 'Video  Creators', { discoverMetadata: { popularity: { rank: 1, expiresAt: future } } }),
      listed('c', 'Shop Talk'),
    ]);
    expect(model.sections('  video creators ').matched).toBe(1);
    expect(ids(model.sections('video creators').popular)).toEqual(['b']);
    const shop = model.sections('SHOP');
    expect([ids(shop.official), ids(shop.popular), ids(shop.others)]).toEqual([[], [], ['c']]);
    expect(model.sections('nothing like this').matched).toBe(0);
    expect(model.sections('').matched).toBe(3);
  });

  it('tracks joined state from Cloud and flips a card to joined only once after a confirmed join', () => {
    // risk: irreversible side effect; a joined server must not offer Join again and unknown ids must not change state
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([listed('mine', 'Mine', { joined: true }), listed('new', 'New')]);
    expect(model.canJoin('mine')).toBe(false);
    expect(model.canJoin('new')).toBe(true);
    expect(model.canJoin('missing')).toBe(false);
    expect(model.markJoined('new')).toBe(true);
    expect(model.markJoined('new')).toBe(false);
    expect(model.markJoined('missing')).toBe(false);
    expect(model.canJoin('new')).toBe(false);
    expect(model.sections().others.map(card => [card.id, card.joined])).toEqual([['mine', true], ['new', true]]);
  });

  it('derives initials and a stable tone from the real server, and caps hero tiles at six', () => {
    // risk: data accuracy; artwork must come from the real server, not fixture labels or colours
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load(Array.from({ length: 8 }, (_, i) => listed(`s${i}`, i === 0 ? 'portland small business' : i === 1 ? 'a2a' : `Server ${i}`)));
    const cards = model.sections().others;
    expect(cards[0].initials).toBe('PS');
    expect(cards[1].initials).toBe('A2');
    expect(model.heroTiles()).toHaveLength(6);
    const again = new DiscoveryDirectoryModel(() => NOW);
    again.load([listed('s0', 'Renamed')]);
    expect(again.sections().others[0].tone).toBe(cards[0].tone);
  });

  it('leaves out an empty Official or Popular this week, as the mockup never draws an empty section', () => {
    // risk: data accuracy; an empty section heading suggests staff or ranked servers that do not exist
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([listed('plain', 'Plain'), listed('other', 'Other')]);
    expect(model.groups().map(group => [group.key, group.title, group.note, ids(group.cards)])).toEqual([
      ['others', 'All public servers', '2 servers', ['plain', 'other']],
    ]);
    model.load([
      listed('staff', 'Staff', { discoverMetadata: { official: true } }),
      listed('hot', 'Hot', { discoverMetadata: { popularity: { rank: 1, expiresAt: future } } }),
      listed('plain', 'Plain'),
    ]);
    expect(model.groups().map(group => [group.key, group.title, group.note])).toEqual([
      ['official', 'Official', 'Run by the Sulla team'],
      ['popular', 'Popular this week', '1 server'],
      ['others', 'All public servers', '1 server'],
    ]);
    expect(model.groups('hot').map(group => group.key)).toEqual(['popular']);
    expect(model.groups('nothing like this')).toEqual([]);
    model.load([]);
    expect(model.groups()).toEqual([]);
  });

  it('labels a card with Cloud\'s real member count and draws no count for a missing or malformed one', () => {
    // risk: data accuracy; the card must never show a placeholder or invented member count
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([
      listed('big', 'Big', { memberCount: 4812 }),
      listed('one', 'One', { memberCount: 1 }),
      listed('none', 'None'),
      listed('text', 'Text', { memberCount: '4812' }),
      listed('neg', 'Negative', { memberCount: -3 }),
      listed('frac', 'Fraction', { memberCount: 2.5 }),
      listed('zero', 'Zero', { memberCount: 0 }),
    ]);
    expect(model.sections().others.map(card => [card.id, card.memberCountLabel])).toEqual([
      ['big', '4,812 members'], ['one', '1 member'], ['none', null], ['text', null], ['neg', null], ['frac', null], ['zero', null],
    ]);
  });

  it('maps the server profile to the card: description, online only when present, and tags in the mockup order', () => {
    // risk: data accuracy; an absent online count must draw no online text, never a fake 0
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([
      listed('full', 'Store Owners', {
        description: '  Run a shop with agents.  ', category: 'small_business', agentPolicy: 'mention', a2aEnabled: true,
        memberCount: 2340, onlineCount: 140, discoverMetadata: { official: true },
      }),
      listed('quiet', 'Quiet', { description: '', category: 'creators', agentPolicy: 'off', a2aEnabled: false, memberCount: 880, onlineCount: 0 }),
      listed('legacy', 'Legacy'),
      listed('garbled', 'Garbled', { description: 42, category: 'local', agentPolicy: 'sometimes', a2aEnabled: 'yes', onlineCount: -3 }),
      listed('frac', 'Fractional', { onlineCount: 2.5, description: 'x'.repeat(281) }),
    ]);
    const card = (id: string) => [...model.sections().official, ...model.sections().others].find(entry => entry.id === id)!;

    expect(card('full')).toMatchObject({
      description: 'Run a shop with agents.', onlineCountLabel: '140 online', memberCountLabel: '2,340 members', official: true, category: 'small_business',
      tags: [{ kind: 'agent', label: 'Agents: When @mentioned' }, { kind: 'a2a', label: 'Public a2a' }, { kind: 'category', label: 'Small business' }],
    });
    // A real zero from presence is shown; it is not the same as "unknown".
    expect(card('quiet')).toMatchObject({ description: null, onlineCountLabel: '0 online', tags: [{ kind: 'agent', label: 'Agents: Off' }, { kind: 'category', label: 'Creators' }] });
    for (const id of ['legacy', 'garbled', 'frac']) {
      expect(card(id)).toMatchObject({ onlineCountLabel: null, description: null, category: null, tags: [] });
    }
  });

  it('filters every section by the selected category and keeps Featured as all listed servers', () => {
    // risk: data accuracy; a category must show only servers Cloud filed under it, including Official ones
    const model = new DiscoveryDirectoryModel(() => NOW);
    model.load([
      listed('dev-official', 'Sulla Developers', { category: 'developers', discoverMetadata: { official: true } }),
      listed('dev-popular', 'Dev Popular', { category: 'developers', discoverMetadata: { popularity: { rank: 1, expiresAt: future } } }),
      listed('creators', 'Video Creators', { category: 'creators', description: 'Editing workflows' }),
      listed('uncategorised', 'Old Server'),
    ]);
    expect(model.sections('', 'featured').matched).toBe(4);
    const developers = model.sections('', 'developers');
    expect([ids(developers.official), ids(developers.popular), ids(developers.others)]).toEqual([['dev-official'], ['dev-popular'], []]);
    expect(model.groups('', 'support')).toEqual([]);
    expect(model.sections('', 'support').matched).toBe(0);
    // Search still applies inside a category, and also matches the description.
    expect(ids(model.sections('editing', 'creators').others)).toEqual(['creators']);
    expect(model.sections('editing', 'developers').matched).toBe(0);
  });
});
