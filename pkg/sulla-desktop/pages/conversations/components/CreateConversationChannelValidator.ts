// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelMemberOption,
  CreateConversationChannelKind,
  CreateConversationChannelRequest,
  CreateConversationChannelValidationFailure,
  CreateConversationChannelValidationResult,
} from './CreateConversationChannelDialog.types';
import { ConversationCreateSubmitGate, type ConversationCreateRequestState } from './ConversationCreateSubmitGate';

export interface CreateConversationChannelDraft {
  serverId: string;
  name: string;
  kind: unknown;
  private: boolean;
  memberUserIds: readonly string[];
}

/** Validates channel creation against the channel and membership data supplied by the parent. */
export class CreateConversationChannelValidator {
  private readonly supportedKinds: ReadonlySet<string> = new Set(['text', 'a2a', 'announcement']);

  constructor(
    private readonly gate: ConversationCreateSubmitGate = new ConversationCreateSubmitGate(),
    private readonly maximumNameLength = 64,
    private readonly maximumSelectedMembers = 99,
  ) {}

  validate(
    draft: CreateConversationChannelDraft,
    members: readonly ConversationChannelMemberOption[],
  ): CreateConversationChannelValidationResult {
    const serverId = draft.serverId.trim();
    if (!serverId) return this.failure('server', 'Choose a server.');

    const name = draft.name.trim();
    if (!name) return this.failure('name', 'Enter a channel name.');
    if (name.length > this.maximumNameLength) {
      return this.failure('name', `Channel names can be up to ${this.maximumNameLength} characters.`);
    }

    if (typeof draft.kind !== 'string' || !this.supportedKinds.has(draft.kind)) {
      return this.failure('kind', 'Choose a supported channel type.');
    }
    if (typeof draft.private !== 'boolean') return this.failure('kind', 'Choose whether this channel is private.');
    if (!Array.isArray(draft.memberUserIds) || draft.memberUserIds.some((userId) => typeof userId !== 'string' || !userId.trim())) {
      return this.failure('members', 'Choose valid channel members.');
    }

    const memberUserIds = [...draft.memberUserIds];
    if (new Set(memberUserIds).size !== memberUserIds.length) {
      return this.failure('members', 'A person can only be selected once.');
    }
    if (!draft.private && memberUserIds.length > 0) {
      return this.failure('members', 'People can only be added to a private channel.');
    }
    if (memberUserIds.length > this.maximumSelectedMembers) {
      return this.failure('members', `Choose no more than ${this.maximumSelectedMembers} additional people.`);
    }

    const availableMemberIds = new Set(members.map((member) => member.userId));
    if (memberUserIds.some((userId) => !availableMemberIds.has(userId))) {
      return this.failure('members', 'Choose people from the current server member list.');
    }

    const request: CreateConversationChannelRequest = {
      serverId,
      name,
      kind: draft.kind as CreateConversationChannelKind,
      private: draft.private,
      memberUserIds,
    };
    return { valid: true, request };
  }

  submit(
    draft: CreateConversationChannelDraft,
    members: readonly ConversationChannelMemberOption[],
    create: (request: CreateConversationChannelRequest) => void,
  ): CreateConversationChannelValidationResult {
    if (this.gate.isClaimed) return this.failure('submit', 'Your channel request is already being sent.');

    const result = this.validate(draft, members);
    if (!result.valid) return result;
    if (!this.gate.claim()) return this.failure('submit', 'Your channel request is already being sent.');

    create(result.request);
    return result;
  }

  resetSubmission(): void {
    this.gate.release();
  }

  /** Lets a failed request be retried; see ConversationCreateSubmitGate. */
  observeRequest(state: ConversationCreateRequestState): void {
    this.gate.observe(state);
  }

  get isSubmitting(): boolean {
    return this.gate.isClaimed;
  }

  private failure(
    field: CreateConversationChannelValidationFailure['field'],
    message: string,
  ): CreateConversationChannelValidationFailure {
    return { valid: false, field, message };
  }
}
