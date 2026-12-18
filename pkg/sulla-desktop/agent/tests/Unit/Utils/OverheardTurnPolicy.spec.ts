// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { OverheardTurnPolicy } from '../../../utils/OverheardTurnPolicy';

import type { BaseThreadState } from '../../../nodes/Graph';

describe('OverheardTurnPolicy', () => {
  const policy = new OverheardTurnPolicy();
  const makeState = (metadata: Record<string, unknown>): Pick<BaseThreadState, 'metadata'> => ({
    metadata: metadata as unknown as BaseThreadState['metadata'],
  });

  // Story: Always-listening voice turns can stay silent behind <overheard>, while text, secretary, intake, and heartbeat turns never suppress output silently
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, AC4, BK2)
  // Catches: non-voice modes (text/secretary/intake/heartbeat) being treated as silent-overheard eligible, or voice/microphone turns losing silent-overheard eligibility
  it('resolves canonical chat modes and restricts silent overheard strictly to always-listening voice turns', () => {
    expect(policy.resolveChatMode(makeState({ inputSource: 'voice' }))).toBe('voice');
    expect(policy.resolveChatMode(makeState({ inputSource: 'microphone' }))).toBe('voice');
    expect(policy.resolveChatMode(makeState({ inputSource: '  VOICE  ' }))).toBe('voice');
    expect(policy.allowsSilentOverheard(makeState({ inputSource: 'voice' }))).toBe(true);
    expect(policy.allowsSilentOverheard(makeState({ inputSource: 'microphone' }))).toBe(true);

    // Secretary and intake modes must never suppress output via <overheard>.
    expect(policy.resolveChatMode(makeState({ inputSource: 'voice', voiceMode: 'secretary' }))).toBe('secretary');
    expect(policy.resolveChatMode(makeState({ inputSource: 'microphone', voiceMode: 'intake' }))).toBe('intake');
    expect(policy.resolveChatMode(makeState({ inputSource: 'secretary-analysis' }))).toBe('secretary');
    expect(policy.resolveChatMode(makeState({ inputSource: 'keyboard', voiceMode: 'secretary' }))).toBe('secretary');
    expect(policy.resolveChatMode(makeState({ inputSource: 'secretary-wake' }))).toBe('text');
    expect(policy.resolveChatMode(makeState({ inputSource: 'secretary-chat' }))).toBe('text');
    expect(policy.resolveChatMode(makeState({ inputSource: 'keyboard' }))).toBe('text');
    expect(policy.resolveChatMode(makeState({ inputSource: 'system', source: 'agent_heartbeat' }))).toBe('text');
    expect(policy.resolveChatMode(undefined)).toBe('text');

    for (const metadata of [
      { inputSource: 'voice', voiceMode: 'secretary' },
      { inputSource: 'microphone', voiceMode: 'intake' },
      { inputSource: 'secretary-analysis' },
      { inputSource: 'keyboard' },
      { inputSource: 'system', source: 'agent_heartbeat' },
      {},
    ]) {
      expect(policy.allowsSilentOverheard(makeState(metadata))).toBe(false);
    }
  });

  // Story: Desktop chat heartbeat wakes are identified specifically by agent_heartbeat source so generic system turns and delegated manager heartbeats are not misclassified
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, BK2)
  // Catches: generic system turns or delegated orchestrator heartbeats being misclassified as desktop chat heartbeats, or real desktop chat heartbeats going undetected
  it('identifies desktop chat heartbeat turns by source without matching generic system or delegated origin metadata', () => {
    expect(policy.isDesktopChatHeartbeatTurn(
      makeState({ inputSource: 'system' }),
      { metadata: { source: 'agent_heartbeat' } },
    )).toBe(true);
    expect(policy.isDesktopChatHeartbeatTurn(
      makeState({ inputSource: 'system', source: '  AGENT_HEARTBEAT ' }),
      null,
    )).toBe(true);

    // Generic system turns and delegated Coding Manager heartbeats must NOT match.
    expect(policy.isDesktopChatHeartbeatTurn(
      makeState({ inputSource: 'system' }),
      { metadata: { source: 'backend' } },
    )).toBe(false);
    expect(policy.isDesktopChatHeartbeatTurn(
      makeState({ inputSource: 'system', delegatedJobId: 'job-1' }),
      { metadata: { source: 'orchestrator_job_message', origin: 'agent_heartbeat' } },
    )).toBe(false);
    expect(policy.isDesktopChatHeartbeatTurn(
      makeState({ inputSource: 'keyboard' }),
      { metadata: { source: 'keyboard' } },
    )).toBe(false);
  });

  // Story: Non-voice turns that emit <overheard> surface clean status text without raw protocol tags and never duplicate mixed visible prose
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, BK2)
  // Catches: overheard-only replies vanishing, raw XML protocol tags leaking, or mixed visible text + <overheard> duplicating or leaking private blocks
  it('extracts overheard text cleanly and preserves visible prose verbatim on mixed replies', () => {
    expect(policy.extractOverheardText('<overheard>All good</overheard><AGENT_DONE></AGENT_DONE>')).toBe('All good');
    expect(policy.extractOverheardText('<overheard>First check.<AGENT_DONE>ignore</AGENT_DONE></overheard>\n<overheard>Second check.</overheard>'))
      .toBe('First check.\n\nSecond check.');
    expect(policy.extractOverheardText('<overheard>   </overheard><AGENT_DONE></AGENT_DONE>')).toBe('');

    expect(policy.normalizeNonVoiceOverheard('<overheard>All good</overheard><AGENT_DONE></AGENT_DONE>')).toBe('All good');
    expect(policy.normalizeNonVoiceOverheard('<overheard></overheard><AGENT_DONE></AGENT_DONE>')).toBe('');

    const mixed = 'Heartbeat checked: queue is empty.<overheard>private scratch note</overheard><AGENT_DONE>summary</AGENT_DONE>';
    const normalizedMixed = policy.normalizeNonVoiceOverheard(mixed);
    expect(normalizedMixed).toBe('Heartbeat checked: queue is empty.');
    expect(normalizedMixed).not.toContain('<overheard>');
    expect(normalizedMixed).not.toContain('private scratch note');
    expect(normalizedMixed).not.toContain('<AGENT_DONE>');
  });

  // Story: Streaming non-voice segments unwrap overheard-only blocks at segment close and reconcile persisted reply content without duplicating prose or dropping wrappers
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC3, AC4, BK2)
  // Catches: streamed overheard-only heartbeat segments disappearing, voice turns leaking overheard text, or persisted transcript diverging from streamed bubbles
  it('resolves segment flush text by chat mode and materializes unwrapped segments into persisted reply content', () => {
    const heartbeatState = makeState({ inputSource: 'system', source: 'agent_heartbeat' });
    const voiceState = makeState({ inputSource: 'voice' });
    const overheardSegment = '<overheard>All services healthy.</overheard><AGENT_DONE></AGENT_DONE>';

    expect(policy.resolveSegmentFlushText(heartbeatState, overheardSegment)).toEqual({
      text: 'All services healthy.',
      fromOverheard: true,
    });
    expect(policy.resolveSegmentFlushText(voiceState, overheardSegment)).toEqual({
      text: '',
      fromOverheard: false,
    });
    expect(policy.resolveSegmentFlushText(heartbeatState, '<overheard>  </overheard><AGENT_DONE></AGENT_DONE>')).toEqual({
      text: '',
      fromOverheard: false,
    });

    const mixedSegment = 'Checked logs.<overheard>private note</overheard>';
    expect(policy.resolveSegmentFlushText(heartbeatState, mixedSegment)).toEqual({
      text: 'Checked logs.',
      fromOverheard: false,
    });

    // Multi-segment reconciliation: keep earlier mixed segment's private <overheard> untouched
    // so UI stripping removes it, unwrap only the overheard-only segment, and keep <AGENT_DONE>.
    const replyContent = `${ mixedSegment }\n\n<overheard>Still monitoring.</overheard><AGENT_DONE>done</AGENT_DONE>`;
    const materialized = policy.materializeUnwrappedSegments(replyContent, ['<overheard>Still monitoring.</overheard><AGENT_DONE>done</AGENT_DONE>']);
    expect(materialized).toBe(`${ mixedSegment }\n\nStill monitoring.<AGENT_DONE>done</AGENT_DONE>`);

    // Fallback path when displayBuffer has different whitespace between multiple <overheard> blocks.
    const multiBlockReply = 'Intro.\n\n<overheard>Part A</overheard>\n\n<overheard>Part B</overheard><AGENT_DONE></AGENT_DONE>';
    const multiBlockUnwrapped = policy.materializeUnwrappedSegments(
      multiBlockReply,
      ['<overheard>Part A</overheard> <overheard>Part B</overheard>'],
    );
    expect(multiBlockUnwrapped).toBe('Intro.\n\nPart A\n\nPart B<AGENT_DONE></AGENT_DONE>');
  });
});
