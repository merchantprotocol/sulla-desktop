// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import paths from '@pkg/utils/paths';

/** Persists the current Antigravity profile generation so account switches get a fresh session namespace. */
export class AntigravityProfileStore {
  private generationFile(): string {
    return path.join(paths.appHome, 'antigravity-profile-generation');
  }

  async accountId(): Promise<string> {
    try {
      const generation = (await readFile(this.generationFile(), 'utf8')).trim();
      if (!/^[0-9a-f-]{36}$/.test(generation)) throw new Error('Invalid Antigravity connection state.');
      return generation;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'default';
      throw error;
    }
  }

  async conversationKey(threadId: string): Promise<string> {
    const accountId = await this.accountId();
    return accountId === 'default' ? threadId : `${ accountId }:${ threadId }`;
  }

  /** Start a fresh provider-session namespace without deleting Sulla conversations. */
  async rotate(): Promise<void> {
    const generation = randomUUID();
    const file = this.generationFile();
    const temporary = `${ file }.${ generation }`;
    await writeFile(temporary, generation, { mode: 0o600, flag: 'wx' });
    try { await rename(temporary, file) } finally { await unlink(temporary).catch(() => {}) }
  }
}

const antigravityProfileStore = new AntigravityProfileStore();

export async function antigravityProfileAccountId(): Promise<string> {
  return antigravityProfileStore.accountId();
}

export async function antigravityConversationKey(threadId: string): Promise<string> {
  return antigravityProfileStore.conversationKey(threadId);
}

/** Start a fresh provider-session namespace without deleting Sulla conversations. */
export async function rotateAntigravityProfile(): Promise<void> {
  return antigravityProfileStore.rotate();
}
