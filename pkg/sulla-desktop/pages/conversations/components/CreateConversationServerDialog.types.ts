// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationServerAgentPolicy,
  ConversationServerFindability,
  CreateConversationServerProfileInput,
} from '../../../shared/conversationServerProfileContract';

export interface ConversationOrganizationOption {
  orgId: string;
  name: string;
}

export type ConversationServerVisibility = 'public' | 'organization';

/** Who can find a public server: listed in Discover, or invite link only. */
export type ConversationServerDiscoverability = ConversationServerFindability;

/** Can agents post? No, when @mentioned, or freely (Cloud's agentPolicy). */
export type ConversationServerAgentPosting = ConversationServerAgentPolicy;

export type ConversationServerPreviewChannelKind = 'text' | 'support' | 'a2a';

export interface ConversationServerPreviewChannel {
  readonly name: string;
  readonly kind: ConversationServerPreviewChannelKind;
}

/** Public requests carry every profile choice; organization requests stay name, visibility and org. */
export type CreateConversationServerRequest = CreateConversationServerProfileInput;

export type ConversationDialogDestination = 'server' | 'channel' | 'discover';

export interface CreateConversationServerDialogProps {
  /** Whether the dialog is open. */
  modelValue: boolean;
  /** Organizations the signed-in person belongs to (org-conversations:organizations). */
  organizations: readonly ConversationOrganizationOption[];
  /** Shows the "New channel" tab; only true when a server is selected that the person can add channels to. */
  canCreateChannel?: boolean;
  /** True while the parent's conversation-servers:create request is in flight. */
  busy?: boolean;
  /** The parent's create failure, shown under the form; a new error after busy re-enables confirm. */
  error?: string;
}

export interface CreateConversationServerDialogEmits {
  (event: 'update:modelValue', open: boolean): void;
  (event: 'create', request: CreateConversationServerRequest): void;
  (event: 'navigate', destination: ConversationDialogDestination): void;
}

export interface CreateConversationServerValidationFailure {
  valid: false;
  field: 'name' | 'description' | 'category' | 'visibility' | 'organization' | 'submit';
  message: string;
}

export interface CreateConversationServerValidationSuccess {
  valid: true;
  request: CreateConversationServerRequest;
}

export type CreateConversationServerValidationResult =
  | CreateConversationServerValidationFailure
  | CreateConversationServerValidationSuccess;
