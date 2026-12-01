// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerProfileUpdateFailure } from '../shared/conversationServerProfileContract';

/** Turns Cloud's `{ error }` refusals on server create and profile PATCH (sulla-workers #434) into honest outcomes. */
export class ConversationServerProfileCloudErrors {
  /** The message a failed POST /conversation-servers shows in the Create dialog. */
  createMessage(status: number, code: unknown): string {
    if (status === 409 && code === 'organization_owner_required') {
      return 'This organization has no server yet, and only an organization owner can create it. Ask an owner to open Conversations first.';
    }
    if (status === 400 && code === 'listing_profile_required') return 'Add a description and category before listing this server.';
    if (status === 400) return 'Sulla Cloud rejected these server details.';
    if (status === 401) return 'Your Sulla Cloud session expired. Sign in again, then retry.';
    return `Conversation servers unavailable (${ status })`;
  }

  /** The failure code for a refused PATCH; `discoveryChanged` marks a 403 as the owner-only discovery rule. */
  updateFailure(status: number, code: unknown, discoveryChanged: boolean): ConversationServerProfileUpdateFailure {
    if (status === 409 && code === 'server_profile_conflict') return 'conflict';
    if (status === 400 && code === 'listing_profile_required') return 'listing_required';
    if (status === 400 && code === 'invalid_discovery_transition') return 'invalid_transition';
    if (status === 403 && discoveryChanged) return 'discovery_owner_only';
    switch (status) {
    case 400: return 'invalid';
    case 401: return 'session_expired';
    case 403: return 'forbidden';
    case 404: return 'not_found';
    default: return 'unavailable';
    }
  }
}
