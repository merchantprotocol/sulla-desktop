// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type ConversationMemberRole = 'owner' | 'admin' | 'moderator' | 'member' | 'guest';

/**
 * Reads a role string from Cloud ("OWNER", " Admin ", "administrator") as one known role, or undefined for
 * roles this build doesn't know. Every permission check and role label goes through here, so casing or
 * whitespace in Cloud's data can never hide an owner or admin, or invent one.
 */
export class ConversationRoleNormalizer {
  normalize(role: unknown): ConversationMemberRole | undefined {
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

  /** Owners and admins may manage a server (settings, channels, defaults). */
  canManage(role: unknown): boolean {
    const normalized = this.normalize(role);
    return normalized === 'owner' || normalized === 'admin';
  }
}
