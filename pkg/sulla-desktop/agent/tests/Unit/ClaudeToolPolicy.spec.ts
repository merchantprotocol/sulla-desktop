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

  // Story: Domain memory writers and all subconscious agents lose Claude native actor tools (no Bash/Read/Write/Edit bypass)
  // Asked: 2026-12-17 · Source: PR #4105 / 9dcc5f4e3 (Epic B: align domain memory writers with standard subconscious agents, Jonathon; supersedes PR #4057 Bash exception)
  // Catches: any subconscious caller (including domain memory writers or legacy domainMemoryWriter metadata) regaining host shell or file-editing tools
  it('denies native actor tools to all subconscious callers including domain memory writers', () => {
    const callers: Record<string, unknown>[] = [
      { modelSlot: 'subconscious' },
      { modelSlot: 'subconscious', isSubAgent: true },
      { modelSlot: 'subconscious', isSubAgent: true, mcpOnlyTools: true },
      { modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: true },
      { modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: false },
      { modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: 'true' },
      { modelSlot: 'subconscious', isSubAgent: true, domainMemoryWriter: 1 },
    ];
    for (const metadata of callers) {
      const denied = policy.disallowedToolsFor(metadata).split(' ');
      expect(denied).toEqual(expect.arrayContaining(BASE_DISALLOWED_TOOLS.split(' ')));
      expect(denied).toEqual(expect.arrayContaining(SUBCONSCIOUS_NATIVE_TOOL_DENYLIST.split(' ')));
      for (const tool of ['Bash', 'Read', 'Write', 'Edit']) expect(denied).toContain(tool);
    }
  });

  // Story: MCP-only locked-down turns lose all native CLI/shell/file/web tools regardless of model slot
  // Asked: 2026-12-17 · Source: PR #4105 / 9dcc5f4e3 (Story B2 #4116 MCP-only lockdown, Jonathon)
  // Catches: an mcpOnlyTools turn on a non-subconscious slot slipping through with Bash/Read/Write access
  it('denies native actor tools whenever mcpOnlyTools is true', () => {
    const denied = policy.disallowedToolsFor({ modelSlot: 'primary', isSubAgent: true, mcpOnlyTools: true }).split(' ');
    expect(denied).toEqual(expect.arrayContaining(BASE_DISALLOWED_TOOLS.split(' ')));
    expect(denied).toEqual(expect.arrayContaining(SUBCONSCIOUS_NATIVE_TOOL_DENYLIST.split(' ')));
    for (const tool of ['Bash', 'Read', 'Write', 'Edit']) expect(denied).toContain(tool);
  });
});
