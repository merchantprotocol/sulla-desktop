// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationAgentDmCursorRepository } from '../../../services/ConversationAgentDmCursorRepository';
import type { ConversationServerA2aCursorSettings } from '../../../services/ConversationServerA2aCursorRepository';

class MemorySettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> { return this.values.has(property) ? this.values.get(property) : defaultValue }
  async set(property: string, value: unknown): Promise<void> { this.values.set(property, value) }
  async delete(property: string): Promise<void> { this.values.delete(property) }
}

describe('ConversationAgentDmCursorRepository', () => {
  it('starts pre-existing DMs at their latest sequence and DMs first seen later at 0', async() => { // risk: data accuracy; no history replay, no lost first message
    const repository = new ConversationAgentDmCursorRepository(new MemorySettings());
    expect(await repository.load('agent-dm', 'dm-old')).toBeNull();

    await repository.primeBaseline([{ dmId: 'dm-old', latestSeq: 7 }]);

    expect(await repository.load('agent-dm', 'dm-old')).toBe(7);
    expect(await repository.load('agent-dm', 'dm-new')).toBe(0);
  });

  it('never rewinds or jumps a cursor on later listings and only moves forward', async() => { // risk: duplicate execution or silent skips after reconnect
    const settings = new MemorySettings();
    const repository = new ConversationAgentDmCursorRepository(settings);
    await repository.primeBaseline([]);
    await repository.advance('agent-dm', 'dm-1', 3);

    await repository.primeBaseline([{ dmId: 'dm-1', latestSeq: 9 }, { dmId: 'dm-2', latestSeq: 5 }]);
    await repository.advance('agent-dm', 'dm-1', 2);

    expect(await repository.load('agent-dm', 'dm-1')).toBe(3);
    expect(await repository.load('agent-dm', 'dm-2')).toBe(0);
    expect(settings.values.get('conversationServersA2aCursor:agent-dm:dm-1')).toBe(3);
  });

  it('refuses keys outside the agent-dm scope so channel cursors cannot be touched', async() => { // risk: data accuracy; DM state must not collide with a2a channel cursors
    const repository = new ConversationAgentDmCursorRepository(new MemorySettings());
    await expect(repository.load('server-1', 'channel-1')).rejects.toThrow('agent DM scope');
    await expect(repository.advance('server-1', 'channel-1', 1)).rejects.toThrow('agent DM scope');
  });
});
