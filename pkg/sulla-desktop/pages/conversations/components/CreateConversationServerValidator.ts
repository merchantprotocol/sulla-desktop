// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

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
}

/** Validates the server-create fields the current IPC contract can persist. */
export class CreateConversationServerValidator {
  constructor(
    private readonly gate: ConversationCreateSubmitGate = new ConversationCreateSubmitGate(),
    private readonly maximumNameLength = 100,
  ) {}

  validate(
    draft: CreateConversationServerDraft,
    organizations: readonly ConversationOrganizationOption[],
  ): CreateConversationServerValidationResult {
    const name = draft.name.trim();
    if (!name) return this.failure('name', 'Enter a server name.');
    if (name.length > this.maximumNameLength) {
      return this.failure('name', `Server names can be up to ${this.maximumNameLength} characters.`);
    }

    if (draft.visibility === 'public') {
      const request: CreateConversationServerRequest = { name, visibility: 'public' };
      return { valid: true, request };
    }

    if (draft.visibility !== 'organization') {
      return this.failure('visibility', 'Choose a server type.');
    }

    const orgId = draft.orgId.trim();
    if (!orgId || !organizations.some((organization) => organization.orgId === orgId)) {
      return this.failure('organization', 'Choose an organization you belong to.');
    }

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

  private failure(
    field: CreateConversationServerValidationFailure['field'],
    message: string,
  ): CreateConversationServerValidationFailure {
    return { valid: false, field, message };
  }
}
