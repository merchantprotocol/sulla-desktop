// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SULLA_DESKTOP_CHANNEL_ID } from '../services/ChatAgentRouting';

export const ANTIGRAVITY_MODEL = {
  id:          'antigravity' as const,
  name:        'Auto (Antigravity default)',
  description: 'Use the model selected in Google Antigravity',
};

export const ANTIGRAVITY_GUEST_BIN = '$HOME/.local/share/sulla/antigravity/bin/agy';
export const ANTIGRAVITY_MIN_VERSION = '1.6.5';
export const ANTIGRAVITY_CONTAINER_BIN_DIR = '/opt/sulla-provider-clis/antigravity';
export const ANTIGRAVITY_CONTAINER_BIN = `${ ANTIGRAVITY_CONTAINER_BIN_DIR }/agy`;
export const ANTIGRAVITY_CONTAINER_GEMINI_DIR = '/home/sulla/.gemini';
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

/** Coordinates exclusive profile changes against active Desktop Antigravity turns. */
export class AntigravityProfileGuard {
  private profileChanging = false;
  private activeTurns = 0;

  acquireProfileChange(): () => void {
    if (this.profileChanging) throw new Error('An Antigravity connection change is already in progress.');
    if (this.activeTurns) throw new Error('Wait for Antigravity to finish its active chat turns before changing accounts.');
    this.profileChanging = true;
    return () => { this.profileChanging = false };
  }

  async withProfile<T>(run: () => Promise<T>): Promise<T> {
    if (this.profileChanging) throw new Error('Finish changing the Antigravity connection before starting a chat turn.');
    this.activeTurns++;
    try { return await run() } finally { this.activeTurns-- }
  }
}

const antigravityProfileGuard = new AntigravityProfileGuard();

export function acquireAntigravityProfileChange(): () => void {
  return antigravityProfileGuard.acquireProfileChange();
}

export async function withAntigravityProfile<T>(run: () => Promise<T>): Promise<T> {
  return antigravityProfileGuard.withProfile(run);
}
