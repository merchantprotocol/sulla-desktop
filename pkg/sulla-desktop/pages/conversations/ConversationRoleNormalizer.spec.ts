// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationRoleNormalizer } from './ConversationRoleNormalizer';

describe('ConversationRoleNormalizer', () => {
  const roles = new ConversationRoleNormalizer();

  it('grants manage rights to owners and admins whatever the casing or padding Cloud sends', () => {
    // risk: permissions; 'OWNER' or ' Admin ' must not hide an owner's server settings
    for (const role of ['owner', 'OWNER', ' Owner ', 'admin', 'ADMIN', 'Administrator']) expect(roles.canManage(role)).toBe(true);
  });

  it('never grants manage rights to other or unknown roles', () => {
    // risk: permissions; a member, guest or unknown role must not see owner-only controls
    for (const role of ['member', 'MEMBER', 'guest', 'moderator', 'owners', 'superadmin', '', null, undefined, 7]) expect(roles.canManage(role)).toBe(false);
  });

  it('maps known roles to one value and leaves unknown roles undefined', () => {
    // risk: data accuracy; nobody is shown with a role they don't have
    expect(roles.normalize('MOD')).toBe('moderator');
    expect(roles.normalize(' Guest')).toBe('guest');
    expect(roles.normalize('captain')).toBeUndefined();
  });
});
