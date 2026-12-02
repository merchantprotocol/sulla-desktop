// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';

import type { PluginNetworkGrants } from './PluginNetworkPolicy';
import { PluginPartition } from './PluginPartition';
import type { PluginVersionDirectory, PluginVersionIntegrity } from './PluginProtocolHandler';
import type { PluginPartitionCleaner } from './PluginStore';
import { PluginSessionPolicy, type PluginSessionLike, type PluginSessionPolicyLogger } from './PluginSessionPolicy';

/** Opens a session by partition name (Electron `session.fromPartition`). */
export interface PluginSessionFactory {
  fromPartition(partition: string): PluginSessionLike;
}

/** Deletes a directory tree (fs.rm). Behind an interface so tests can observe it. */
export interface PluginDirectoryRemover {
  remove(directory: string): Promise<void>;
}

export class NodeDirectoryRemover implements PluginDirectoryRemover {
  async remove(directory: string): Promise<void> {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/**
 * Owns one locked-down session per plugin. The session is the plugin's
 * identity in main: `pluginIdForSession` maps a sender's session back to the
 * plugin it was created for, so nothing a plugin says about itself is needed.
 */
export class PluginSessionManager implements PluginPartitionCleaner {
  private readonly policies = new Map<string, PluginSessionPolicy>();

  constructor(
    private readonly sessions: PluginSessionFactory,
    private readonly versions: PluginVersionDirectory,
    private readonly grants: PluginNetworkGrants,
    private readonly integrity: PluginVersionIntegrity,
    private readonly userDataDir: string,
    private readonly logger: PluginSessionPolicyLogger,
    private readonly remover: PluginDirectoryRemover = new NodeDirectoryRemover(),
  ) {}

  /** The installed, locked-down session for a plugin (created and secured on first use). */
  sessionFor(pluginId: string): PluginSessionLike {
    return this.policyFor(pluginId).session;
  }

  policyFor(pluginId: string): PluginSessionPolicy {
    const existing = this.policies.get(pluginId);
    if (existing) return existing;

    const partition = PluginPartition.forPlugin(pluginId);
    const policy = new PluginSessionPolicy(pluginId, this.sessions.fromPartition(partition), this.versions, this.grants, this.integrity, this.logger);
    policy.install();
    this.policies.set(pluginId, policy);

    return policy;
  }

  /** Plugin id whose session this is, or null for any non-plugin (or not yet opened) session. */
  pluginIdForSession(session: unknown): string | null {
    if (!session) return null;
    for (const [pluginId, policy] of this.policies) {
      if (policy.session === session) return pluginId;
    }

    return null;
  }

  /** PluginPartitionCleaner: the store calls this on uninstall (clearStorageData + delete the partition dir). */
  async clean(pluginId: string): Promise<void> {
    const directory = PluginPartition.directory(this.userDataDir, pluginId);
    const session = this.sessionFor(pluginId);
    try {
      await session.clearStorageData();
    } catch (error) {
      this.logger.warn(`[PluginSession:${ pluginId }] clearStorageData failed: ${ error instanceof Error ? error.message : String(error) }`);
    }
    await this.remover.remove(directory);
  }
}
