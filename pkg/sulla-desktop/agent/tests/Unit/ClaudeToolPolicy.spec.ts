// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { ACTING_NATIVE_TOOL_DENYLIST, BASE_DISALLOWED_TOOLS, ClaudeToolPolicy, DELEGATED_NATIVE_TOOL_DENYLIST, SUBCONSCIOUS_NATIVE_TOOL_DENYLIST, SUPPORT_NATIVE_TOOL_DENYLIST } from '../../languagemodels/claudeToolPolicy';

describe('delegated Claude native-tool policy', () => {
  const policy = new ClaudeToolPolicy();

  it('denies detached-work and direct-human tools while preserving synchronous Sulla CLI tools', () => {
    // risk: permissions — delegated agents must retain the session-bound parent-first decision tool without regaining detached work or direct control.
    const denied = policy.disallowedToolsFor({ isSubAgent: true, modelSlot: 'primary' }).split(' ');
    expect(denied).toEqual(expect.arrayContaining(DELEGATED_NATIVE_TOOL_DENYLIST.split(' ')));
    expect(denied).toEqual(expect.arrayContaining(BASE_DISALLOWED_TOOLS.split(' ')));
    expect(denied).toContain('AskUserQuestion');
    expect(denied).not.toContain('mcp__sulla-native__ask_user_question');
    expect(denied).not.toContain('Bash');
    expect(denied).not.toContain('Read');
    expect(denied).not.toContain('Edit');
    expect(denied).not.toContain('Write');
  });

  it('keeps ordinary primary agents on the existing base policy', () => {
    // risk: primary agents bypass Sulla's graph by directly managing workers
    const denied = policy.disallowedToolsFor({ modelSlot: 'primary' }).split(' ');
    expect(denied).toEqual(expect.arrayContaining(ACTING_NATIVE_TOOL_DENYLIST.split(' ')));
    expect(denied).not.toContain('mcp__sulla-native__ask_user_question');
  });

  it('keeps observers on their unchanged restricted policy', () => {
    // risk: observer memory agents accidentally regain action tools, including the question card now enabled for delegated workers.
    const denied = policy.disallowedToolsFor({ modelSlot: 'subconscious', isSubAgent: true }).split(' ');
    expect(denied).toEqual(expect.arrayContaining(BASE_DISALLOWED_TOOLS.split(' ')));
    expect(denied).toEqual(expect.arrayContaining(SUBCONSCIOUS_NATIVE_TOOL_DENYLIST.split(' ')));
    expect(denied).not.toContain('SendMessage');
    expect(denied).toContain('mcp__sulla-native__ask_user_question');
  });

  it('restricts support chats to the gated Sulla support RPC transport', () => {
    // risk: permissions — remote support must not get the normal filesystem, network, browser, or code-editing tools.
    const denied = policy.disallowedToolsFor({ supportSessionId: 'support-session-12345678' }).split(' ');
    expect(denied).toEqual(expect.arrayContaining(SUPPORT_NATIVE_TOOL_DENYLIST.split(' ')));
    expect(denied).toContain('Bash');
  });

  // Story: The eight domain memory writers can still run `sulla memory/<tool>` through Bash after moving to the subconscious model slot
  // Asked: 2026-12-16 · Source: FEATURE-memory-writers-unblock.md / PR #4057 (AC-3 & Break-It Charter, Jonathon)
  // Catches: the slot move silently stripping Bash/Read/Write from the writers so no memory is ever recorded
  it('does not deny Bash to a domain memory writer on the subconscious slot', () => {
    const denied = policy.disallowedToolsFor({ modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: true }).split(' ');
    for (const tool of ['Bash', 'Read', 'Write', 'Edit']) expect(denied).not.toContain(tool);
    expect(denied).toEqual(expect.arrayContaining(BASE_DISALLOWED_TOOLS.split(' ')));
    expect(denied).toEqual(expect.arrayContaining(DELEGATED_NATIVE_TOOL_DENYLIST.split(' ')));
  });

  // Story: Other subconscious callers (summarizer, digester, dreamer, recall) keep the native-tool denylist; only the writers are exempt
  // Asked: 2026-12-16 · Source: FEATURE-memory-writers-unblock.md / PR #4057 (AC-3 & Break-It Charter, Jonathon)
  // Catches: the writer allowance leaking to every subconscious caller (or a truthy-but-not-true flag), handing them host shell access
  it('still denies native actor tools to subconscious callers without the writer flag', () => {
    const callers: Record<string, unknown>[] = [
      { modelSlot: 'subconscious' },
      { modelSlot: 'subconscious', isSubAgent: true },
      { modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: false },
      { modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: 'true' },
      { modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: 1 },
    ];
    for (const metadata of callers) {
      const denied = policy.disallowedToolsFor(metadata).split(' ');
      expect(denied).toEqual(expect.arrayContaining(SUBCONSCIOUS_NATIVE_TOOL_DENYLIST.split(' ')));
      expect(denied).toContain('Bash');
    }
  });
});
