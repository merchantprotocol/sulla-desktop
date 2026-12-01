// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationDialogDestination } from './CreateConversationServerDialog.types';

export type CreateConversationChannelKind = 'text' | 'a2a' | 'announcement';

export interface ConversationChannelServerOption {
  id: string;
  name: string;
  visibility: 'public' | 'organization';
}

export interface ConversationChannelMemberOption {
  userId: string;
  name: string;
  role?: string;
}

export interface CreateConversationChannelRequest {
  serverId: string;
  name: string;
  kind: CreateConversationChannelKind;
  private: boolean;
  memberUserIds: string[];
}

export interface CreateConversationChannelDialogProps {
  /** Whether the dialog is open. */
  modelValue: boolean;
  /** The server the channel will be created in. */
  server: ConversationChannelServerOption;
  /** Real members of that server, for private-channel membership (conversation-servers members / org memberships). */
  members: readonly ConversationChannelMemberOption[];
  /** True while the parent's conversation-servers:create-channel request is in flight. */
  busy?: boolean;
  /** The parent's create failure, shown under the form; a new error after busy re-enables confirm. */
  error?: string;
}

export interface CreateConversationChannelDialogEmits {
  (event: 'update:modelValue', open: boolean): void;
  (event: 'create', request: CreateConversationChannelRequest): void;
  (event: 'navigate', destination: ConversationDialogDestination): void;
}

export interface CreateConversationChannelValidationFailure {
  valid: false;
  field: 'server' | 'name' | 'kind' | 'members' | 'submit';
  message: string;
}

export interface CreateConversationChannelValidationSuccess {
  valid: true;
  request: CreateConversationChannelRequest;
}

export type CreateConversationChannelValidationResult =
  | CreateConversationChannelValidationFailure
  | CreateConversationChannelValidationSuccess;
