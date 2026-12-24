// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { HeartbeatInboxPromptSection } from '../../../services/HeartbeatInboxPromptSection';

// Story: A message sent to <channel:heartbeat> actually reaches the Heartbeat run's prompt, not just the queue
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton, "nothing lost")
// Catches: stored channel messages never being shown to the leased run, so they are acked unseen
describe('Heartbeat inbox prompt section', () => {
  const section = new HeartbeatInboxPromptSection(items => items.map((i: any) => i.id).join(','));
  const message = { id: 'm1', type: 'channel-message', message: { envelope: { kind: 'peer', from: 'coding-manager', senderChannel: 'coding-manager', body: 'status please' }, queuedAtMs: 0 } } as any;
  const completion = { id: 'completion:j:0', jobId: 'j' } as any;

  it('renders both channel messages and completions from one batch', () => {
    const out = section.render([completion, message]);
    expect(out).toContain('completion:j:0');
    expect(out).toContain('status please');
    expect(out).toContain('m1');
  });

  it('renders nothing for an empty batch', () => {
    expect(section.render([])).toBe('');
  });
});
