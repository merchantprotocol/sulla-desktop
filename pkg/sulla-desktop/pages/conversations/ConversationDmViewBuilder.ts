// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationChannelPaneCopy } from './ConversationChannelPaneCopy';
import type { ConversationScreenStore, PersonView, ThreadView } from './ConversationScreenStore';
import { ConversationDirectTimelineItems } from './ConversationTimelineItems';
import type { ConversationChannelPaneProps } from './components/ConversationChannelPane.types';
import type { ConversationSidebarIdentity } from './components/ConversationChannelSidebar.types';
import type { ConversationDmRowViewModel, ConversationDmSection, ConversationDmSidebarProps } from './components/ConversationDmSidebar.types';
import type { ConversationPeopleRowView } from './components/ConversationPeoplePane.types';

/** The DM pane's inputs that don't live in the screen store. */
export interface ConversationDirectPaneContext {
  draft: string;
  sending: boolean;
  online: boolean;
  error: string | null;
}

/**
 * Maps the organization inbox (the screen store's live snapshot) into the approved DM home: the DM
 * sidebar rows and counts, the People directory rows, the open conversation pane and the user footer.
 */
export class ConversationDmViewBuilder {
  constructor(
    private readonly timeline: ConversationDirectTimelineItems = new ConversationDirectTimelineItems(),
    private readonly copy: ConversationChannelPaneCopy = new ConversationChannelPaneCopy(),
  ) {}

  /** The open DM section's rows: every conversation, or only agent threads. */
  rows(store: ConversationScreenStore, section: ConversationDmSection): ConversationDmRowViewModel[] {
    const org = store.org();
    const threads = section === 'agent-threads' ? store.threads().filter(thread => thread.kind === 'agent_thread') : store.threads();
    return threads.map(thread => this.row(store, thread, org.name ? { initials: org.initials, name: org.name } : null));
  }

  sidebar(store: ConversationScreenStore, section: ConversationDmSection, footer: ConversationSidebarIdentity | null): ConversationDmSidebarProps {
    const counts = store.navCounts();
    return {
      selectedSection: section,
      selectedConversationId: store.s.thread,
      conversations: this.rows(store, section),
      counts: { dms: counts.threads, people: counts.people, 'agent-threads': counts.agents },
      footer,
    };
  }

  people(store: ConversationScreenStore): ConversationPeopleRowView[] {
    const org = store.org();
    return store.visiblePeople().map(person => ({
      id: person.id,
      name: person.name,
      initials: person.initials,
      tone: person.tone,
      presenceClass: person.presenceClass,
      status: person.status,
      role: person.role,
      ...(org.name ? { contextInitials: org.initials, contextName: org.name } : {}),
    }));
  }

  /** The open conversation, or null when none is open. */
  pane(store: ConversationScreenStore, context: ConversationDirectPaneContext): ConversationChannelPaneProps | null {
    const thread = store.thread(store.s.thread);
    if (!thread) return null;
    const person = thread.kind === 'direct' ? store.personFor(thread.withId) : undefined;
    const name = person?.name ?? thread.title;
    return {
      header: {
        kind: 'direct',
        name,
        initials: person?.initials ?? this.initials(name),
        tone: person?.tone ?? '',
        status: person ? this.statusLine(person) : null,
        metIn: store.org().name || null,
      },
      timeline: { items: this.timeline.build(store.bodyFor(thread.id)), welcome: null },
      composer: {
        value: context.draft,
        placeholder: this.copy.directPlaceholder(name),
        lockedReason: context.online ? null : 'You\'re offline. Reconnect to send messages.',
        sending: context.sending,
      },
      actions: {},
      interactionError: context.error || null,
    };
  }

  /** The `.foot` identity: the signed-in member's real name, connection and agent state. */
  footer(store: ConversationScreenStore, profileName: string): ConversationSidebarIdentity | null {
    const me = store.me();
    const name = me?.name && me.name !== me.id ? me.name : profileName.trim();
    if (!name) return null;
    const relay = store.relay();
    const presence = !store.online() || relay === 'offline' ? 'Offline' : relay === 'connecting' ? 'Connecting' : 'Online';
    const agent = me?.hasAgent ? ` · Your agent: ${ me.agentOnline ? 'on' : 'off' }` : '';
    return { initials: me?.initials || this.initials(name), displayName: name, status: `${ presence }${ agent }`, tone: 'a' };
  }

  private row(store: ConversationScreenStore, thread: ThreadView, org: { initials: string; name: string } | null): ConversationDmRowViewModel {
    const person = thread.withId ? store.personFor(thread.withId) : undefined;
    return {
      id: thread.id,
      name: thread.title,
      initials: person?.initials ?? this.initials(thread.title),
      preview: thread.latest,
      ...(store.isUnread(thread) ? { unreadCount: thread.unread } : {}),
      avatarTone: person?.tone ?? '',
      ...(org ? { contextInitials: org.initials, contextName: org.name } : {}),
    };
  }

  private statusLine(person: PersonView): string {
    return person.status ? `Direct message · ${ person.status }` : 'Direct message';
  }

  private initials(label: string): string {
    return label.split(/\s+/u).filter(Boolean).slice(0, 2).map(part => Array.from(part)[0] ?? '').join('').toUpperCase() || '?';
  }
}
