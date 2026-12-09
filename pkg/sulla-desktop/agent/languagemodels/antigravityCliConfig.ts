// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SULLA_DESKTOP_CHANNEL_ID } from '../services/ChatAgentRouting';

export const ANTIGRAVITY_MODEL = {
  id:          'antigravity' as const,
  name:        'Auto (Antigravity default)',
  description: 'Use the model selected in Google Antigravity',
};

export const ANTIGRAVITY_GUEST_BIN = '$HOME/.local/share/sulla/antigravity/bin/agy';
export const ANTIGRAVITY_COMMAND = ['env', '-u', 'GEMINI_API_KEY', '-u', 'GOOGLE_API_KEY',
  'sh', '-c', `exec "${ ANTIGRAVITY_GUEST_BIN }" "$@"`, 'agy'] as const;

export function antigravityGuestCommand(...args: string[]): string {
  return [...ANTIGRAVITY_COMMAND, ...args].map(arg => `'${ arg.replaceAll("'", "'\\''") }'`).join(' ');
}

export function isDesktopAntigravityThread(metadata: {
  wsChannel?: string;
  desktopChatVisible?: unknown;
  isSubAgent?: unknown;
  delegatedJobId?: unknown;
  relayed?: unknown;
}): boolean {
  return metadata.wsChannel === SULLA_DESKTOP_CHANNEL_ID && metadata.desktopChatVisible === true &&
    !metadata.isSubAgent && !metadata.delegatedJobId && !metadata.relayed;
}
