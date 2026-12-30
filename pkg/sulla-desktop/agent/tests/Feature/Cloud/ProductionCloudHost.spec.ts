// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../../../../../../services/sulla-files/src/config';
import {
  SULLA_CLOUD_LOGOUT_URL, SULLA_CLOUD_REFRESH_URL, sullaCloudRelayUrl,
} from '../../../../../../services/sulla-vault/src/sullaCloudRelay';

// Story: the vault relay, vault session and Files sync reach Sulla Cloud at cloud.sulladesktop.com
// Asked: 2026-12-30 (Epic C freeze) · Source: Epic C brief, story C4
// Catches: a bundled service still connecting to another Cloud host after the move
describe('production Sulla Cloud host in the bundled services', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('opens the vault relay, refresh and logout on cloud.sulladesktop.com', () => {
    const token = ['{"alg":"none"}', '{"sub":"synthetic-room"}', 'sig']
      .map(part => Buffer.from(part).toString('base64url')).join('.');
    const relay = sullaCloudRelayUrl({ room: 'synthetic-room', deviceId: 'desk-1' }, token);

    expect(relay.origin).toBe('wss://cloud.sulladesktop.com');
    expect(SULLA_CLOUD_REFRESH_URL).toBe('https://cloud.sulladesktop.com/auth/refresh');
    expect(SULLA_CLOUD_LOGOUT_URL).toBe('https://cloud.sulladesktop.com/auth/logout');
  });

  it('syncs Files with cloud.sulladesktop.com when no override is set', () => {
    vi.stubEnv('SULLA_CLOUD_API_URL', undefined);
    vi.stubEnv('SULLA_FILES_DATABASE_URL', 'postgres://synthetic.invalid/files');
    vi.stubEnv('SULLA_FILES_CAPABILITY_SIGNING_KEY', 'synthetic-signing-key-of-at-least-32-bytes');
    vi.stubEnv('SULLA_FILES_ROOTS_JSON', undefined);

    expect(loadConfig().cloudUrl).toBe('https://cloud.sulladesktop.com');
  });
});
