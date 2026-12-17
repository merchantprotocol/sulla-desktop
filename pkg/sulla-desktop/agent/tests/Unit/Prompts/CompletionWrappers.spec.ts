// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  buildCompletionWrappersSection,
  CompletionWrappersSectionBuilder,
} from '../../../prompts/sections/completionWrappers';
import type { PromptBuildContext } from '../../../prompts/SystemPromptBuilder';

function buildCtx(overrides: Partial<PromptBuildContext> = {}): PromptBuildContext {
  return {
    mode: 'full',
    agentId: 'sulla-desktop',
    agentConfig: null,
    provider: 'anthropic',
    chatMode: 'text',
    trustLevel: 'trusted',
    ...overrides,
  } as PromptBuildContext;
}

describe('CompletionWrappersSectionBuilder', () => {
  // Story: Non-voice chats and heartbeat wakes never receive <overheard> silent-turn prompt instructions so agents always produce visible replies
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC1)
  // Catches: <overheard> or silent-turn guidance leaking into text, secretary, intake, or unset chatMode prompts in full, minimal, or local modes
  it.each(['full', 'minimal', 'local'] as const)(
    'omits <overheard> silent-turn guidance for non-voice chat modes in %s mode',
    (mode) => {
      for (const chatMode of ['text', 'secretary', 'intake', undefined] as const) {
        const section = buildCompletionWrappersSection(buildCtx({ mode, chatMode: chatMode as any }));
        expect(section).not.toBeNull();
        expect(section!.id).toBe('completion_wrappers');
        expect(section!.content).toContain('<AGENT_DONE>');
        expect(section!.content).toContain('<AGENT_BLOCKED>');
        expect(section!.content).toContain('<AGENT_CONTINUE>');
        expect(section!.content).not.toMatch(/<overheard>/i);
        expect(section!.content).not.toMatch(/silent turn/i);
      }
    },
  );

  // Story: Always-listening voice mode keeps <overheard> silent-turn prompt instructions so background chatter stays suppressed
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC1, AC4)
  // Catches: voice prompts losing <overheard> silent-turn instructions across full, minimal, or local prompt modes
  it.each(['full', 'minimal', 'local'] as const)(
    'preserves <overheard> silent-turn guidance for voice chatMode in %s mode',
    (mode) => {
      const builder = new CompletionWrappersSectionBuilder();
      const section = builder.build(buildCtx({ mode, chatMode: 'voice' }));
      expect(section.id).toBe('completion_wrappers');
      expect(section.content).toContain('<overheard>...</overheard>');
      expect(section.content).toContain('deliberate silent turn');
      expect(section.content).toContain('<AGENT_DONE></AGENT_DONE>');
    },
  );
});
