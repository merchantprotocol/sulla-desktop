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
  // Story: Heartbeat has the same tools as a chat agent, including asking the human a question
  // Asked: 2026-12-30 · Source: heartbeat-pacer-removal brief, criterion 8 (no reduced toolset)
  // Catches: interactive decision tools, or an assigned agent's normal tools, being stripped from Heartbeat
  it('applies the agent allowlist plus chat meta tools with nothing removed', async() => {
    const result = await new HeartbeatToolResolver(registry()).resolve({ tools: ['search', 'answer_decision'] } as any);
    expect(result.allowedToolNames).toEqual(['search', 'answer_decision', 'report_progress', 'ask_user_question']);
    expect(result.llmTools.map(t => t.function.name)).toEqual(result.allowedToolNames);
  });

  // Story: A Heartbeat agent without an allowlist receives chat's slim tool set
  // Asked: 2026-12-30 · Source: heartbeat-pacer-removal brief, criterion 8
  // Catches: an empty allowlist producing no tools, or a reduced set
  it('uses the chat slim set when the agent has no allowlist', async() => {
    const result = await new HeartbeatToolResolver(registry()).resolve({} as any);
    expect(result.allowedToolNames).toEqual(['search', 'ask_user_question', 'answer_decision', 'files']);
  });
});
