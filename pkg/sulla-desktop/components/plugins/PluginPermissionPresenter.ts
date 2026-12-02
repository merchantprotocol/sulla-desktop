// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

export interface PluginPermissionDescription {
  label:       string;
  description: string;
}

const PERMISSION_COPY: Readonly<Record<PluginPermission, PluginPermissionDescription>> = Object.freeze({
  'chat.agents.read': {
    label: 'See who’s working in this chat',
    description: 'Agents in this chat and their check-ins.',
  },
  'chat.results.read': {
    label: 'See this chat’s results',
    description: 'What agents hand back in this chat.',
  },
  'chat.decisions.read': {
    label: 'See decisions waiting on you',
    description: 'Read-only. It can show a decision, but cannot answer, approve or deny it.',
  },
  'chat.files.read': {
    label: 'See this chat’s files',
    description: 'File names and metadata only; it cannot change or delete files.',
  },
  'chat.artifacts.read': {
    label: 'See this chat’s artifacts',
    description: 'Artifacts in this chat, without a way to change or delete them.',
  },
  'chat.navigate': {
    label: 'Take you to a chat item',
    description: 'Open a message, decision, file or artifact in Sulla; you handle decisions yourself.',
  },
  storage: {
    label: 'Save plugin data',
    description: 'Plugin-local key/value storage, capped at 1 MB.',
  },
  network: {
    label: 'Connect to listed websites',
    description: 'HTTPS origins listed below, only while this permission is enabled.',
  },
});

/** Plain-language explanations for the closed, validated v1 permission catalog. */
export class PluginPermissionPresenter {
  describe(permission: PluginPermission): PluginPermissionDescription {
    return PERMISSION_COPY[permission];
  }
}
