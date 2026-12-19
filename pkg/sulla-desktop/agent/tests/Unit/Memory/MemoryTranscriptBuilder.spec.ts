// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { describe, expect, it } from 'vitest';

import { MemoryTranscriptBuilder } from '../../../utils/MemoryTranscriptBuilder';

// Story: Domain memory writers learn only from what was said in a turn, never from recalled memory or agent protocol text
// Asked: 2026-12-16 · Source: ACCEPTANCE-v7-code-removal.md (domain writers keep receiving turn-finished work)
// Catches: recalled <brain_memory> / wrapper tags leaking into the writer transcript, so old memory is re-recorded as new evidence
describe('memory writer transcript', () => {
  const build = (context: any[]) => new MemoryTranscriptBuilder().build(context, 'Extract durable memory.');

  it('drops injected recall blocks and completion-wrapper protocol, keeps the conversation and the instruction', () => {
    const out = build([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'I prefer short updates.\n<brain_context>RECALLED ROW</brain_context>' },
      { role: 'user', content: 'carrier', metadata: { source: 'subconscious_context' } },
      { role: 'assistant', content: '<AGENT_DONE>Noted.\nNeeds user input: no</AGENT_DONE>' },
    ]);

    expect(out).toContain('User: I prefer short updates.');
    expect(out).toContain('Assistant: Noted.');
    expect(out).toContain('Extract durable memory.');
    expect(out).not.toContain('RECALLED ROW');
    expect(out).not.toContain('carrier');
    expect(out).not.toContain('system prompt');
    expect(out).not.toContain('AGENT_DONE');
    expect(out).not.toContain('Needs user input: no');
  });

  it('renders tool calls and results as prose, not live structures', () => {
    const out = build([
      { role: 'assistant', content: [{ type: 'tool_use', name: 'episodic_search', input: { q: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: 'found it' }] },
    ]);

    expect(out).toContain('[called tool episodic_search');
    expect(out).toContain('[tool result] found it');
  });

  // Story: Post-turn domain writers ignore auto-injected <file_memory_index> blocks so MEMORY.md pointers are never re-recorded as new conversation observations
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4)
  // Catches: <file_memory_index> leaking into writer transcripts and causing feedback-loop observations
  it('excludes injected <file_memory_index> blocks while keeping surrounding conversation text', () => {
    const out = build([
      {
        role: 'user',
        content: [
          'Check the deploy checklist.',
          '<file_memory_index>',
          'Source: /mnt/sulla-files/Memory/MEMORY.md',
          '- [Memory/sulla/deploy.md](Memory/sulla/deploy.md) — synthetic deploy pointer',
          '</file_memory_index>',
        ].join('\n'),
      },
      { role: 'assistant', content: 'Checked the deploy checklist.' },
    ]);

    expect(out).toContain('User: Check the deploy checklist.');
    expect(out).toContain('Assistant: Checked the deploy checklist.');
    expect(out).not.toContain('file_memory_index');
    expect(out).not.toContain('synthetic deploy pointer');
  });
});
