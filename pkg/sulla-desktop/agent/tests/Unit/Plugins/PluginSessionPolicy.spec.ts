/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { PluginPartition } from '@pkg/main/plugins/PluginPartition';
import { PluginNetworkPolicy, type PluginNetworkGrants } from '@pkg/main/plugins/PluginNetworkPolicy';
import { PrivateNetworkGuard, type HostResolver } from '@pkg/main/plugins/PrivateNetworkGuard';
import { PluginProtocolHandler, type PluginVersionDirectory } from '@pkg/main/plugins/PluginProtocolHandler';
import { PluginWebviewGuard } from '@pkg/main/plugins/PluginWebviewGuard';
import { PluginSessionPolicy, type PluginSessionPolicyLogger } from '@pkg/main/plugins/PluginSessionPolicy';

class FakeGrants implements PluginNetworkGrants {
  constructor(readonly origins: string[]) {}
  allowedOrigins(_pluginId: string) { return this.origins; }
}
class FakeResolver implements HostResolver {
  constructor(private readonly addresses: string[] = ['93.184.216.34']) {}
  async resolveHost() { return { endpoints: this.addresses.map(address => ({ address })) }; }
}
class FakeLogger implements PluginSessionPolicyLogger {
  readonly messages: string[] = [];
  warn(message: string) { this.messages.push(message); }
}

describe('PluginSessionPolicy sandbox behavior', () => {
  // risk: policy — plugin identity must round-trip without ever sharing a session partition.
  it('round-trips plugin ids through persistent partition names', () => {
    const partition = PluginPartition.forPlugin('com.example.notes');
    expect(partition).toBe('persist:sulla-plugin-com.example.notes');
    expect(PluginPartition.pluginIdOf(partition)).toBe('com.example.notes');
  });
  // risk: policy — ordinary or malformed partitions must not gain a plugin identity.
  it('rejects names that are not valid plugin partitions', () => {
    expect(PluginPartition.pluginIdOf('persist:default')).toBeNull();
    expect(PluginPartition.pluginIdOf('persist:sulla-plugin-')).toBeNull();
    expect(PluginPartition.pluginIdOf(undefined)).toBeNull();
  });
  // risk: policy — a plugin may read only files from its active version directory.
  it('serves a file from the requested plugin version directory', async() => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-session-policy-'));
    try {
      await fs.writeFile(path.join(root, 'index.html'), '<h1>plugin</h1>');
      const versions: PluginVersionDirectory = { activeVersionDir: id => id === 'com.example.notes' ? root : null };
      const handler = new PluginProtocolHandler('com.example.notes', versions, new FakeGrants([]));
      const response = await handler.handle({ url: 'sulla-plugin://com.example.notes/index.html' });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<h1>plugin</h1>');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
