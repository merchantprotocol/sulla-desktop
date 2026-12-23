// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { HeartbeatToolResolver } from '../../../services/HeartbeatToolResolver';

const tool = (name: string) => ({ function: { name } });
function registry() {
  return {
    getSlimPrimaryLLMTools: vi.fn(async() => ['search', 'ask_user_question', 'answer_decision', 'files'].map(tool)),
    getToolNamesForCategory: vi.fn(() => ['report_progress', 'ask_user_question']),
    getToolNames: vi.fn(() => ['search', 'files', 'report_progress', 'ask_user_question', 'answer_decision']),
    convertToolToLLM: vi.fn(async(name: string) => tool(name)),
  };
}

describe('Heartbeat tool parity', () => {
  // Story: Heartbeat gives an allowlisted agent the same chat tools, excluding only interactive decision tools.
  // Asked: 2026-12-23 · Source: Jonathon binding tool-parity direction
  // Catches: a forced Heartbeat inventory stripping an assigned agent's normal tools.
  it('applies the agent allowlist plus chat meta tools, minus only interactive tools', async() => {
    const result = await new HeartbeatToolResolver(registry()).resolve({ tools: ['search', 'ask_user_question'] } as any);
    expect(result.allowedToolNames).toEqual(['search', 'report_progress']);
    expect(result.llmTools.map(t => t.function.name)).toEqual(result.allowedToolNames);
  });

  // Story: A Heartbeat agent without an allowlist receives chat's slim tool set minus interactive tools.
  // Asked: 2026-12-23 · Source: Jonathon binding tool-parity direction
  // Catches: an empty allowlist producing no tools or the old forced full inventory.
  it('uses the chat slim set when the agent has no allowlist', async() => {
    const result = await new HeartbeatToolResolver(registry()).resolve({} as any);
    expect(result.allowedToolNames).toEqual(['search', 'files']);
  });
});
