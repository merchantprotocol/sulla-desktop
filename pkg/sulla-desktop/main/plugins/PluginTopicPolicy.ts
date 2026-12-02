// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginPermissionService } from './PluginPermissionService';

import { PLUGIN_TOPIC_PERMISSIONS, type PluginBridgeTopic } from '@pkg/shared/plugins/PluginBridgeProtocol';

/** The identity fields of a bound view that topic decisions need. */
export interface PluginTopicView { pluginId: string; threadId: string }

/**
 * Whether a view may receive a topic right now: the plugin is active, the topic's permission
 * (if any) is granted for its active version, and chat topics only for a view bound to a chat.
 */
export class PluginTopicPolicy {
  constructor(private readonly permissions: PluginPermissionService) {}

  allows(view: PluginTopicView, topic: PluginBridgeTopic): boolean {
    if (!view || !this.permissions.isActive(view.pluginId)) return false;
    if (!Object.hasOwn(PLUGIN_TOPIC_PERMISSIONS, topic)) return false;
    if (topic.startsWith('chat.') && !view.threadId) return false;
    const permission = PLUGIN_TOPIC_PERMISSIONS[topic];
    return permission === null || this.permissions.check(view.pluginId, permission);
  }

  /** Topics a permission covers (to drop on revoke). */
  topicsFor(permission: string): PluginBridgeTopic[] {
    return (Object.keys(PLUGIN_TOPIC_PERMISSIONS) as PluginBridgeTopic[]).filter(topic => PLUGIN_TOPIC_PERMISSIONS[topic] === permission);
  }
}
