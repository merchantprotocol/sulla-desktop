// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ChannelAgent } from '@pkg/shared/conversationServerA2a';
import type {
  ConversationMemberRailAgentsTitle,
  ConversationMemberRailAvatarTone,
  ConversationMemberRailDirectoryPerson,
  ConversationMemberRailGroup,
  ConversationMemberRailInput,
  ConversationMemberRailPresence,
  ConversationMemberRailRow,
  ConversationMemberRailServerMember,
  ConversationMemberRailTagVariant,
  ConversationMemberRailView,
} from './components/ConversationMemberRail.types';

type MemberRole = 'owner' | 'admin' | 'moderator' | 'member' | 'guest';
type RowTag = { label: string; variant: ConversationMemberRailTagVariant };
type GroupId = 'sulla-team' | 'owner' | 'admins' | 'moderators' | 'members' | 'guests' | 'other-roles' | 'agents' | 'online' | 'offline';

interface PlacedMember {
  member: ConversationMemberRailServerMember;
  person: ConversationMemberRailDirectoryPerson | undefined;
  /** Undefined when the server sent a role this build does not recognize; such members get no role tag or role group. */
  role: MemberRole | undefined;
}

const ROLE_GROUP: Record<MemberRole, GroupId> = {
  owner: 'owner', admin: 'admins', moderator: 'moderators', member: 'members', guest: 'guests',
};
const ROLE_TAG: Record<MemberRole, RowTag> = {
  owner: { label: 'Owner', variant: 'owner' },
  admin: { label: 'Admin', variant: 'admin' },
  moderator: { label: 'Mod', variant: 'mod' },
  member: { label: 'Member', variant: 'member' },
  guest: { label: 'Guest', variant: 'guest' },
};
const ROLE_NAME: Record<MemberRole, string> = {
  owner: 'Owner', admin: 'Admin', moderator: 'Moderator', member: 'Member', guest: 'Guest',
};
const GROUP_TITLE: Record<Exclude<GroupId, 'agents'>, string> = {
  'sulla-team': 'Sulla team', owner: 'Owner', admins: 'Admins', moderators: 'Moderators', members: 'Members',
  guests: 'Guests', 'other-roles': 'Other roles', online: 'Online', offline: 'Offline',
};
/** Section order from the approved mockup's sideHtml(). */
const ORGANIZATION_ORDER: readonly GroupId[] = ['owner', 'admins', 'moderators', 'members', 'guests', 'other-roles', 'agents'];
const PUBLIC_ORDER: readonly GroupId[] = ['sulla-team', 'owner', 'admins', 'agents', 'moderators', 'online', 'offline', 'members', 'guests', 'other-roles'];
const AVATAR_TONES: readonly ConversationMemberRailAvatarTone[] = ['', 'm', 'd', 'p', 'r', 't'];
const PRESENCE_LABEL: Record<Exclude<ConversationMemberRailPresence, 'offline'>, string> = {
  online: 'Online', busy: 'Busy', away: 'Away',
};

/**
 * Turns live server members, directory names and the channel-agent roster into the approved rail's
 * groups. Every member lands in exactly one group, counts are exact, and empty groups are omitted.
 */
export class MemberRailGrouper {
  private readonly numbers: Intl.NumberFormat;

  constructor(private readonly visibleLimit = 50, locale = 'en-US') {
    if (!Number.isInteger(visibleLimit) || visibleLimit < 1) throw new RangeError('visibleLimit must be a positive integer');
    this.numbers = new Intl.NumberFormat(locale);
  }

  build(input: ConversationMemberRailInput): ConversationMemberRailView {
    const peopleById = new Map(input.people.map(person => [person.userId, person]));
    const members = this.uniqueMembers(input.members);
    const buckets = new Map<GroupId, ConversationMemberRailRow[]>();
    const push = (id: GroupId, row: ConversationMemberRailRow) => {
      const rows = buckets.get(id) ?? [];
      rows.push(row);
      buckets.set(id, rows);
    };

    for (const member of members) {
      const placed: PlacedMember = { member, person: peopleById.get(member.userId), role: this.normalizeRole(member.role) };
      const { group, tag } = input.layout === 'organization' ? this.organizationPlacement(placed) : this.publicPlacement(placed);
      push(group, this.personRow(placed, input.currentUserId, tag));
    }
    for (const agent of input.agents) push('agents', this.agentRow(agent, input.currentUserId));

    const order = input.layout === 'organization' ? ORGANIZATION_ORDER : PUBLIC_ORDER;
    const groups = order.flatMap((id) => {
      const rows = buckets.get(id);
      if (!rows?.length) return [];
      return [this.toGroup(id, id === 'agents' ? (input.agentsTitle ?? 'Agents') : GROUP_TITLE[id], rows, input.currentUserId)];
    });

    const self = input.currentUserId ? members.find(member => member.userId === input.currentUserId) : undefined;
    const selfRole = self ? this.normalizeRole(self.role) : undefined;
    return {
      ...(input.layout === 'organization' ? { serverCard: this.serverCard(input.serverName, members.length, selfRole) } : {}),
      ...(selfRole === 'guest' && input.serverName.trim() ? { guestServerName: input.serverName.trim() } : {}),
      ...(selfRole === 'guest' && input.guestAgentPosting === 'blocked' ? { guestAgentsBlocked: true } : {}),
      groups,
    };
  }

  /** The agents-only section used by a public A2A channel ("Agents posting here"). */
  agentGroup(agents: readonly ChannelAgent[], title: ConversationMemberRailAgentsTitle, currentUserId?: string): ConversationMemberRailGroup | null {
    if (agents.length === 0) return null;
    return this.toGroup('agents', title, agents.map(agent => this.agentRow(agent, currentUserId)), currentUserId);
  }

  /** Unrecognized roles sit untagged in their own neutral group so nobody is shown with a role they don't have. */
  private organizationPlacement({ role }: PlacedMember): { group: GroupId; tag?: RowTag } {
    return role ? { group: ROLE_GROUP[role], tag: ROLE_TAG[role] } : { group: 'other-roles' };
  }

  /** Public servers: team first, then staff roles, then everyone else by presence when it is known. */
  private publicPlacement({ person, role }: PlacedMember): { group: GroupId; tag?: RowTag } {
    if (person?.isSullaTeam === true) {
      return { group: 'sulla-team', tag: role && role !== 'member' && role !== 'guest' ? ROLE_TAG[role] : { label: 'Team', variant: 'team' } };
    }
    if (role && role !== 'member' && role !== 'guest') return { group: ROLE_GROUP[role], tag: ROLE_TAG[role] };
    if (person?.presence === 'offline') return { group: 'offline' };
    if (person?.presence) return { group: 'online' };
    return role ? { group: ROLE_GROUP[role], tag: ROLE_TAG[role] } : { group: 'other-roles' };
  }

  private toGroup(id: GroupId, title: string, rows: ConversationMemberRailRow[], currentUserId?: string): ConversationMemberRailGroup {
    const sorted = [...rows].sort((left, right) => this.compareRows(left, right, currentUserId));
    const visible = sorted.slice(0, this.visibleLimit);
    const hiddenCount = sorted.length - visible.length;
    const offline = id === 'offline';
    return {
      id,
      title,
      count: sorted.length,
      countInHeading: !offline,
      members: sorted,
      visible,
      hiddenCount,
      ...(hiddenCount > 0 ? { moreLabel: offline ? `${this.numbers.format(hiddenCount)} offline` : `Show ${this.numbers.format(hiddenCount)} more` } : {}),
    };
  }

  /** You first, then by name; agents you own before other people's agents. */
  private compareRows(left: ConversationMemberRailRow, right: ConversationMemberRailRow, currentUserId?: string): number {
    const rank = (row: ConversationMemberRailRow) => (row.kind === 'person' ? (row.id === currentUserId ? 0 : 1) : (row.agentKind === '' ? 0 : 1));
    return rank(left) - rank(right)
      || left.displayName.localeCompare(right.displayName, 'en', { sensitivity: 'base' })
      || left.id.localeCompare(right.id);
  }

  private personRow(placed: PlacedMember, currentUserId: string | undefined, tag?: RowTag): ConversationMemberRailRow {
    const { member, person } = placed;
    const isSelf = !!currentUserId && member.userId === currentUserId;
    // The viewer is always "You" (with their role tag), named or not; other unnamed people read "Member", never an id.
    const name = person?.displayName.trim() || (isSelf ? 'You' : 'Member');
    const presence = person?.presence;
    const subtitle = presence && presence !== 'offline' ? PRESENCE_LABEL[presence] : undefined;
    return {
      id: member.userId,
      kind: 'person',
      displayName: isSelf ? 'You' : name,
      initials: this.initials(name),
      avatarTone: this.avatarTone(member.userId),
      agentKind: '',
      ...(presence ? { presence } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(tag ? { tag } : {}),
      offline: presence === 'offline',
    };
  }

  private agentRow(agent: ChannelAgent, currentUserId?: string): ConversationMemberRailRow {
    const name = agent.displayName.trim() || agent.localAgentId;
    const mine = agent.isSelfDevice || (currentUserId !== undefined && agent.ownerUserId === currentUserId);
    const owner = mine ? 'you' : agent.ownerDisplayName.trim();
    const device = agent.deviceLabel?.trim();
    const parts = [owner ? `Acts for ${owner}` : '', device ?? ''].filter(Boolean);
    return {
      id: agent.registrationId,
      kind: 'agent',
      displayName: name,
      initials: this.initials(name),
      avatarTone: '',
      agentKind: mine ? '' : 'theirs',
      ...(parts.length ? { subtitle: parts.join(' · ') } : {}),
      tag: { label: 'Agent', variant: 'agent' },
      offline: false,
    };
  }

  private serverCard(name: string, memberCount: number, selfRole: MemberRole | undefined) {
    const people = `${this.numbers.format(memberCount)} ${memberCount === 1 ? 'member' : 'members'}`;
    const summary = ['Organization', people, ...(selfRole ? [`you are ${ROLE_NAME[selfRole]}`] : [])].join(' · ');
    return { name: name.trim(), initials: this.initials(name).slice(0, 2), summary };
  }

  /** The members route can repeat a user; a person is counted once, keeping the first role seen. */
  private uniqueMembers(members: readonly ConversationMemberRailServerMember[]): ConversationMemberRailServerMember[] {
    const seen = new Set<string>();
    return members.filter((member) => {
      if (!member.userId || seen.has(member.userId)) return false;
      seen.add(member.userId);
      return true;
    });
  }

  /** Returns undefined for roles this build doesn't know; never coerces them into Member. */
  private normalizeRole(role: unknown): MemberRole | undefined {
    if (typeof role !== 'string') return undefined;
    switch (role.trim().toLowerCase()) {
    case 'owner': return 'owner';
    case 'admin':
    case 'administrator': return 'admin';
    case 'moderator':
    case 'mod': return 'moderator';
    case 'member': return 'member';
    case 'guest': return 'guest';
    default: return undefined;
    }
  }

  private avatarTone(id: string): ConversationMemberRailAvatarTone {
    let hash = 0;
    for (let index = 0; index < id.length; index++) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
    return AVATAR_TONES[hash % AVATAR_TONES.length];
  }

  private initials(value: string): string {
    const parts = value.trim().split(/\s+/).filter(Boolean);
    if (parts.length > 1) return `${parts[0][0]}${parts[parts.length - 1][0]}`.toLocaleUpperCase();
    return value.trim().slice(0, 2).toLocaleUpperCase();
  }
}
