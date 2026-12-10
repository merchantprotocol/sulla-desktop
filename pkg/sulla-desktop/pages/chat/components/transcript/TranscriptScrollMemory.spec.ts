// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  TranscriptScrollMemory,
  type TranscriptScrollMemoryStorage,
} from './TranscriptScrollMemory';

class MemoryStorage implements TranscriptScrollMemoryStorage {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

describe('TranscriptScrollMemory', () => {
  // Story: Jonathon can reopen each chat at its previous message so that navigating away does not lose his reading position
  // Asked: 2026-12-10 · Source: ACCEPTANCE-wake-load.md W2 and plans/wake-crash-and-silent-turn-loops.md
  // Catches: remounting forgets a chat's anchor, or retained scroll records grow beyond the 200-chat cap
  it('restores per-chat anchors after remount and evicts the oldest record past 200 chats', () => {
    const storage = new MemoryStorage();
    const firstMount = new TranscriptScrollMemory(storage);

    for (let index = 1; index <= 201; index += 1) {
      firstMount.save(`thread-${index}`, {
        anchorMessageId: `message-${index}`,
        offset: index - 100,
      });
    }

    const remount = new TranscriptScrollMemory(storage);
    expect(remount.get('thread-1')).toBeUndefined();
    expect(remount.get('thread-2')).toEqual({ anchorMessageId: 'message-2', offset: -98 });
    expect(remount.get('thread-201')).toEqual({ anchorMessageId: 'message-201', offset: 101 });

    const retainedThreadKeys = [...storage.values.keys()]
      .filter(key => key.startsWith('sulla:transcript-scroll:') && key !== 'sulla:transcript-scroll:index');
    expect(retainedThreadKeys).toHaveLength(200);
  });
});
