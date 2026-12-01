// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServerProfileRules } from '../../../shared/conversationServerProfileContract';
import type {
  ConversationOrganizationOption,
  CreateConversationServerRequest,
  CreateConversationServerValidationFailure,
  CreateConversationServerValidationResult,
} from './CreateConversationServerDialog.types';
import { ConversationCreateSubmitGate, type ConversationCreateRequestState } from './ConversationCreateSubmitGate';

export interface CreateConversationServerDraft {
  name: string;
  visibility: unknown;
  orgId: string;
  description?: string;
  category?: unknown;
  discoverability?: unknown;
  agentPosting?: unknown;
  a2aChannel?: boolean;
}

/**
 * Validates the server dialog against Cloud's rules (shared with the IPC boundary): 1–80 character names,
 * descriptions up to 280 characters, and a description plus category before a public server is listed.
 */
export class CreateConversationServerValidator {
  constructor(
    private readonly gate: ConversationCreateSubmitGate = new ConversationCreateSubmitGate(),
    private readonly rules: ConversationServerProfileRules = new ConversationServerProfileRules(),
  ) {}

  validate(
    draft: CreateConversationServerDraft,
    organizations: readonly ConversationOrganizationOption[],
  ): CreateConversationServerValidationResult {
    const name = draft.name.trim();
    if (!name) return this.failure('name', 'Enter a server name.');
    if (!this.rules.name(name)) {
      return this.failure('name', `Server names can be up to ${ ConversationServerProfileRules.NAME_LIMIT } characters.`);
    }

    if (draft.visibility === 'public') return this.validatePublic(draft, name);

    if (draft.visibility !== 'organization') {
      return this.failure('visibility', 'Choose a server type.');
    }

    const orgId = draft.orgId.trim();
    if (!orgId || !organizations.some((organization) => organization.orgId === orgId)) {
      return this.failure('organization', 'Choose an organization you belong to.');
    }

    // Org servers are the org's singleton: profile choices are never sent from Create (use Server settings).
    const request: CreateConversationServerRequest = { name, visibility: 'organization', orgId };
    return { valid: true, request };
  }

  submit(
    draft: CreateConversationServerDraft,
    organizations: readonly ConversationOrganizationOption[],
    create: (request: CreateConversationServerRequest) => void,
  ): CreateConversationServerValidationResult {
    if (this.gate.isClaimed) return this.failure('submit', 'Your server request is already being sent.');

    const result = this.validate(draft, organizations);
    if (!result.valid) return result;
    if (!this.gate.claim()) return this.failure('submit', 'Your server request is already being sent.');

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

  private validatePublic(draft: CreateConversationServerDraft, name: string): CreateConversationServerValidationResult {
    const description = this.rules.description(draft.description ?? '');
    if (description === null) {
      return this.failure('description', `Descriptions can be up to ${ ConversationServerProfileRules.DESCRIPTION_LIMIT } characters.`);
    }
    const rawCategory = draft.category;
    const category = rawCategory === '' || rawCategory === undefined || rawCategory === null ? null : this.rules.isCategory(rawCategory) ? rawCategory : undefined;
    if (category === undefined) return this.failure('category', 'Choose a category.');
    const discovery = draft.discoverability ?? 'listed';
    if (!this.rules.isFindability(discovery)) return this.failure('visibility', 'Choose who can find it.');
    const agentPolicy = draft.agentPosting ?? 'mention';
    if (!this.rules.isAgentPolicy(agentPolicy)) return this.failure('submit', 'Choose whether agents can post.');
    if (discovery === 'listed') {
      if (!description) return this.failure('description', 'Add a description so people know what the server is for before it is listed.');
      if (!category) return this.failure('category', 'Choose a category to list the server in Discover.');
    }
    const request: CreateConversationServerRequest = {
      name, visibility: 'public', description, category, discovery, agentPolicy, a2aEnabled: draft.a2aChannel ?? true,
    };
    return { valid: true, request };
  }

  private failure(
    field: CreateConversationServerValidationFailure['field'],
    message: string,
  ): CreateConversationServerValidationFailure {
    return { valid: false, field, message };
  }
}
