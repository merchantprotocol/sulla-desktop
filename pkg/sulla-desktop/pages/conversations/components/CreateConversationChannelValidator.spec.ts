// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CreateConversationChannelValidator } from './CreateConversationChannelValidator';

const members = [
  { userId: 'user-a', name: 'Member A' },
  { userId: 'user-b', name: 'Member B' },
];

describe('CreateConversationChannelValidator', () => {
  it('trims names and rejects empty, whitespace-only, and overlong values', () => {
    // risk: data integrity; channel names must match the 1–64 trimmed-character IPC contract
    const validator = new CreateConversationChannelValidator();
    const draft = { serverId: 'server-a', kind: 'text', private: false, memberUserIds: [] };
    expect(validator.validate({ ...draft, name: '' }, members)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate({ ...draft, name: '  ' }, members)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate({ ...draft, name: 'x'.repeat(65) }, members)).toMatchObject({ valid: false, field: 'name' });
    expect(validator.validate({ ...draft, name: '  release notes  ' }, members)).toMatchObject({ valid: true, request: { name: 'release notes' } });
  });

  it('accepts emoji names and only supported channel kinds', () => {
    // risk: data integrity; Unicode names and API-supported mockup kinds must remain valid
    const validator = new CreateConversationChannelValidator();
    expect(validator.validate({ serverId: 'server-a', name: '🧪-lab', kind: 'text', private: false, memberUserIds: [] }, members)).toMatchObject({ valid: true });
    expect(validator.validate({ serverId: 'server-a', name: 'forum', kind: 'support', private: false, memberUserIds: [] }, members)).toMatchObject({ valid: false, field: 'kind' });
  });

  it('requires a server and accepts private membership only from the current member list', () => {
    // risk: permissions; private channel access must not include stale or foreign member ids
    const validator = new CreateConversationChannelValidator();
    expect(validator.validate({ serverId: '  ', name: 'team', kind: 'text', private: false, memberUserIds: [] }, members)).toMatchObject({ valid: false, field: 'server' });
    expect(validator.validate({ serverId: 'server-a', name: 'team', kind: 'text', private: true, memberUserIds: ['user-a'] }, members)).toMatchObject({
      valid: true,
      request: { serverId: 'server-a', private: true, memberUserIds: ['user-a'] },
    });
    expect(validator.validate({ serverId: 'server-a', name: 'team', kind: 'text', private: true, memberUserIds: ['foreign-user'] }, members)).toMatchObject({ valid: false, field: 'members' });
  });

  it('rejects repeated members, members on public channels, and selections over the API limit', () => {
    // risk: permissions and data integrity; duplicate or unauthorized identities cannot be sent in a create request
    const validator = new CreateConversationChannelValidator();
    expect(validator.validate({ serverId: 'server-a', name: 'team', kind: 'text', private: true, memberUserIds: ['user-a', 'user-a'] }, members)).toMatchObject({ valid: false, field: 'members' });
    expect(validator.validate({ serverId: 'server-a', name: 'team', kind: 'text', private: false, memberUserIds: ['user-a'] }, members)).toMatchObject({ valid: false, field: 'members' });
    const overLimit = Array.from({ length: 100 }, (_value, index) => ({ userId: `user-${index}`, name: `Member ${index}` }));
    const ids = overLimit.slice(0, 100).map((member) => member.userId);
    expect(validator.validate({ serverId: 'server-a', name: 'team', kind: 'text', private: true, memberUserIds: ids }, overLimit)).toMatchObject({ valid: false, field: 'members' });
  });

  it('emits one create request when confirm is triggered repeatedly before the dialog closes', () => {
    // risk: duplicate creation; a rapid double click must create exactly one channel
    const validator = new CreateConversationChannelValidator();
    const create = vi.fn();
    const draft = { serverId: 'server-a', name: 'one-channel', kind: 'text', private: false, memberUserIds: [] };

    validator.submit(draft, members, create);
    validator.submit(draft, members, create);

    expect(create).toHaveBeenCalledTimes(1);
    expect(validator.isSubmitting).toBe(true);
  });
});
