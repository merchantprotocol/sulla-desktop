// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationChannelPaneBuilder, type ConversationChannelPaneContext } from './ConversationChannelPaneBuilder';
import type { ConversationChannelSessionState } from './ConversationChannelSession';
import type { ConversationServerChannelViewState } from './ConversationServerChannelViewController';

const capabilities = { conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true };
const view = (overrides: Partial<ConversationServerChannelViewState> = {}): ConversationServerChannelViewState => ({
  selection: { orgId: 'org-id', serverId: 's', serverVisibility: 'organization', channelId: 'c', channelName: 'news', serverName: 'Org' },
  messages: [], capabilities, capabilitiesLoading: false, loading: false, loadingOlder: false, hasMore: false, nextBefore: null,
  historyError: null, pageError: null, interactionError: null, threadRootId: null,
  thread: { root: null, replies: [], hasMore: false, nextBefore: null, loading: false, loadingOlder: false, sending: false, loadError: null, pageError: null, replyError: null },
  busyMessageIds: new Set(), ...overrides,
});
const session = (overrides: Partial<ConversationChannelSessionState> = {}): ConversationChannelSessionState => ({ view: view(), draft: '', sending: false, sendError: null, threadDraft: '', joinRequired: false, ...overrides });
const context = (overrides: Partial<ConversationChannelPaneContext> = {}): ConversationChannelPaneContext => ({
  server: { id: 's', name: 'Org', visibility: 'organization', orgId: 'org-id', ownerUserId: 'owner', notificationDefault: 'all' },
  channel: { id: 'c', serverId: 's', name: 'news', kind: 'text', private: false, notificationLevel: 'all' },
  organizationName: 'Org Inc', names: new Map(), viewerUserId: 'me', canManage: false, online: true, mentionCandidates: [],
  membersOpen: true, joinAvailable: true, notice: null, ...overrides,
});

describe('ConversationChannelPaneBuilder', () => {
  const builder = new ConversationChannelPaneBuilder();

  it('locks posting and thread replies in announcement channels for members, but not for managers', () => {
    // risk: permissions; only owners and admins post announcements
    const announcement = { id: 'c', serverId: 's', name: 'news', kind: 'announcement' as const, private: false, notificationLevel: 'all' as const };
    const threadOpen = session({ view: view({ threadRootId: 'root' }) });
    const member = context({ channel: announcement });
    expect(builder.pane(threadOpen, member).composer.lockedReason).toBe('Only admins post in #news.');
    expect(builder.thread(threadOpen, member)?.canReply).toBe(false);
    const manager = context({ channel: announcement, canManage: true });
    expect(builder.pane(threadOpen, manager).composer.lockedReason).toBeNull();
    expect(builder.thread(threadOpen, manager)?.canReply).toBe(true);
  });

  it('shows the welcome block and a Join action instead of a history error on an unjoined public server', () => {
    // risk: access control/UX; a non-member must be asked to join, not told history is broken
    const publicContext = context({ server: { id: 's', name: 'Community', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' } });
    const refused = session({ joinRequired: true, view: view({ historyError: 'Could not load channel messages.' }) });
    const pane = builder.pane(refused, publicContext);
    expect(pane.timeline.historyError).toBeNull();
    expect(pane.timeline.welcome?.channelName).toBe('news');
    expect(pane.composer.lockedReason).toBe('Join Community to post in #news.');
    expect(pane.composer.lockedAction).toBe('Join server');
    expect(pane.timeline.canReact).toBe(false);
    expect(builder.pane(refused, { ...publicContext, joinAvailable: false }).composer.lockedAction).toBeNull();
  });

  it('keeps a real history failure visible with Retry when membership is not the cause', () => {
    // risk: data accuracy; an outage must not be dressed up as an empty channel
    const pane = builder.pane(session({ view: view({ historyError: 'Could not load channel messages.' }) }), context());
    expect(pane.timeline.historyError).toBe('Could not load channel messages.');
    expect(pane.composer.lockedAction).toBeNull();
  });

  it('offers pinning only to owners and admins', () => {
    // risk: permissions; members may react and thread but not pin
    expect(builder.pane(session(), context()).timeline.canPin).toBe(false);
    expect(builder.pane(session(), context({ canManage: true })).timeline.canPin).toBe(true);
  });

  it('locks the composer while offline', () => {
    // risk: data loss; an offline send would silently fail
    expect(builder.pane(session(), context({ online: false })).composer.lockedReason).toBe('You\'re offline. Reconnect to send messages.');
  });
});
