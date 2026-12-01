// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { reactive } from 'vue';
import type {
  ConversationServerProfileChanges,
  ConversationServerProfileSaveOutcome,
  ConversationServerProfileUpdateFailure,
} from '../../shared/conversationServerProfileContract';
import type { ConversationServerProfileIpc } from './ConversationServerProfileGateway';
import type { ConversationServersController } from './ConversationServersController';

export type ConversationServerProfileSupport = 'unknown' | 'checking' | 'supported' | 'unsupported' | 'unreachable';

export interface ConversationServerProfileState {
  support: ConversationServerProfileSupport;
  saving: boolean;
  error: string;
}

/**
 * Server settings' profile editing for owners and admins. Cloud makes the real decision (403 for anyone else);
 * this class only keeps the editor away from members, keeps "who can find it" to the owner (Cloud's rule), and
 * never reports a save Cloud did not confirm.
 */
export class ConversationServerProfileController {
  readonly state: ConversationServerProfileState = reactive({ support: 'unknown', saving: false, error: '' });

  private static readonly FAILURES: Readonly<Record<ConversationServerProfileUpdateFailure, string>> = {
    invalid:              'Sulla Cloud rejected these settings. Check the description and category, then try again.',
    forbidden:            'Only the server owner or an admin can change its profile.',
    not_found:            'This server is no longer available to you.',
    unsupported:          'This Sulla Cloud does not store server profiles yet. Nothing was changed.',
    unconfirmed:          'Sulla Cloud did not confirm the change, so it may not have been saved. Reopen settings to check.',
    session_expired:      'Your Sulla Cloud session expired. Sign in again, then retry.',
    unavailable:          'Sulla Cloud is unreachable. Nothing was saved; try again.',
    conflict:             'Someone else changed this server. Reopen settings and try again.',
    listing_required:     'Add a description and category before listing this server.',
    invalid_transition:   'An invite-only server can\'t be made joinable by ID.',
    discovery_owner_only: 'Only the server owner can change who can find it.',
  };

  constructor(private readonly ipc: ConversationServerProfileIpc | null, private readonly servers: Pick<ConversationServersController, 'server' | 'canManage' | 'load'>) {}

  /** Owners and admins of the open server, when this build can reach the profile IPC. */
  canEdit(currentUserId: string): boolean {
    return !!this.ipc && !!this.servers.server && this.servers.canManage(currentUserId);
  }

  /** Only the owner may change a public server's discovery; admins see it read-only (sulla-workers #434). */
  canChangeDiscovery(currentUserId: string): boolean {
    const server = this.servers.server;
    return !!currentUserId && !!server && server.visibility === 'public' && server.ownerUserId === currentUserId;
  }

  async checkSupport(): Promise<void> {
    if (!this.ipc) {
      this.state.support = 'unsupported';
      return;
    }
    if (this.state.support === 'supported' || this.state.support === 'checking') return;
    this.state.support = 'checking';
    try {
      this.state.support = await this.ipc.support();
    } catch {
      this.state.support = 'unreachable';
    }
  }

  resetError(): void { this.state.error = ''; }

  /** Saves the changed fields. Returns true only when Cloud confirmed every value. */
  async save(changes: ConversationServerProfileChanges, currentUserId: string): Promise<boolean> {
    const server = this.servers.server;
    if (!this.ipc || !server || this.state.saving) return false;
    if (!this.servers.canManage(currentUserId)) {
      this.state.error = ConversationServerProfileController.FAILURES.forbidden;
      return false;
    }
    if (changes.discovery !== undefined && !this.canChangeDiscovery(currentUserId)) {
      this.state.error = ConversationServerProfileController.FAILURES.discovery_owner_only;
      return false;
    }
    this.state.saving = true;
    this.state.error = '';
    try {
      const result = await this.ipc.update({ serverId: server.id, changes });
      if (!result.ok) {
        this.state.error = ConversationServerProfileController.FAILURES[result.code] ?? ConversationServerProfileController.FAILURES.unavailable;
        if (result.code === 'unsupported') this.state.support = 'unsupported';
        return false;
      }
      await this.servers.load();
      return true;
    } catch {
      this.state.error = ConversationServerProfileController.FAILURES.unavailable;
      return false;
    } finally {
      this.state.saving = false;
    }
  }

  /** The honest follow-up for a create whose profile Cloud did not store; empty when nothing needs saying. */
  createNotice(outcome: ConversationServerProfileSaveOutcome | undefined): string {
    if (outcome === 'not_supported') return 'Server created. This Sulla Cloud does not store server profiles yet, so the description, category, who can find it and agent settings were not saved.';
    if (outcome === 'unconfirmed') return 'Server created, but Sulla Cloud did not confirm its profile settings. Check them in Server settings.';
    return '';
  }
}
