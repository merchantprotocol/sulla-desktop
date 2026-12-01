// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { SullaCloudDesktopRoutePolicy } from '../src/localAuthority/SullaCloudDesktopRoutePolicy.js';

describe('SullaCloudDesktopRoutePolicy agent-DM human messages', () => {
  it('lets Desktop POST a human message into one agent DM', () => {
    // risk: permissions; the human composer's only Cloud route must pass the vault proxy
    expect(SullaCloudDesktopRoutePolicy.allowsSullaCloudDesktopRequest('POST', '/conversation-servers/agent-dms/dm_123-abc/human-messages')).toBe(true);
  });

  it('refuses other methods and path shapes on the human-messages route', () => {
    // risk: permissions; the allowlist stays exact (no GET/DELETE, no traversal, no nested ids)
    const policy = SullaCloudDesktopRoutePolicy;
    expect(policy.allowsSullaCloudDesktopRequest('GET', '/conversation-servers/agent-dms/dm-1/human-messages')).toBe(false);
    expect(policy.allowsSullaCloudDesktopRequest('DELETE', '/conversation-servers/agent-dms/dm-1/human-messages')).toBe(false);
    expect(policy.allowsSullaCloudDesktopRequest('POST', '/conversation-servers/agent-dms/dm-1/x/human-messages')).toBe(false);
    expect(policy.allowsSullaCloudDesktopRequest('POST', '/conversation-servers/agent-dms//human-messages')).toBe(false);
  });
});
