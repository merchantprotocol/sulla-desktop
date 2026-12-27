// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { CapabilityRevocationDetector, CapabilityRevocationStreamObserver } from '../../../services/CapabilityRevocationDetector';

/** The body sulla-tools returns once a lifecycle's live key is gone (services/sulla-tools/src/index.ts). */
const REVOKED = JSON.stringify({
  success: false,
  error:   { code: 'revoked', message: 'Capability token belongs to an agent container lifecycle that is no longer live' },
  request_id: 'fixture-request',
});

const claudeToolResult = (content: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content }] } });
const claudeAssistant = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const codexCommand = (output: string) => JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'sulla agents/check_agent_jobs', aggregated_output: output, exit_code: 1 } });
const codexMessage = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });

function watch(lines: string[], chunkSize?: number) {
  const detected = vi.fn();
  const observer = new CapabilityRevocationStreamObserver(new CapabilityRevocationDetector(), detected);
  const stream = lines.map(line => `${ line }\n`).join('');
  if (chunkSize) for (let at = 0; at < stream.length; at += chunkSize) observer.observeChunk(Buffer.from(stream.slice(at, at + chunkSize)));
  else observer.observeChunk(stream);
  observer.flush();
  return detected;
}

// Story: A container chat or worker whose sulla CLI call comes back "revoked" mid-turn is interrupted and recovered silently in that turn
// Asked: 2026-12-26 · Source: Feature Brief "Chats keep their Sulla tools after a reset", ACCEPTANCE R2; root cause (4) "a 401 revoked comes back as plain output"
// Catches: a revoked CLI result inside Claude/Codex tool output not being noticed (turn stays stuck), or one turn triggering more than one recovery
describe('revoked sulla CLI output in a provider stream', () => {
  it.each([
    ['Claude tool_result', claudeToolResult(REVOKED)],
    ['Claude tool_result with the CLI output around the body', claudeToolResult(`$ sulla agents/check_agent_jobs\n${ REVOKED }\nexit 1`)],
    ['Claude tool_result made of text blocks', JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: REVOKED }] }] } })],
    ['Codex command output', codexCommand(`${ REVOKED }\n`)],
  ])('detects it in a %s, once per process', (_case, line) => {
    expect(watch([line, line])).toHaveBeenCalledTimes(1);
  });

  it('detects it when the line arrives split across stdout chunks', () => {
    expect(watch([claudeAssistant('working'), claudeToolResult(REVOKED)], 7)).toHaveBeenCalledTimes(1);
  });

  // Story: Quoted or discussed revoked text never tears down a healthy turn
  // Asked: 2026-12-26 · Source: ACCEPTANCE R7; manager review ask (a)
  // Catches: assistant prose, a Codex message, or the human pasting the error being treated as a live revocation
  it('ignores the same text in assistant prose, agent messages and user prompts', () => {
    const detected = watch([
      claudeAssistant(`The CLI said ${ REVOKED } earlier`),
      codexMessage(`Earlier output: ${ REVOKED }`),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: REVOKED }] } }),
      claudeToolResult('{"success":true,"result":{"jobs":[]}}'),
    ]);
    expect(detected).not.toHaveBeenCalled();
  });
});

// Story: A revoked-looking tool result that turns out not to be this chat's own loss does not blind the watcher for the rest of the turn
// Asked: 2026-12-26 · Source: PR #4670 review (observer re-arms after a detection that was only a hint); ACCEPTANCE R2
// Catches: a replayed old token using up the one detection, so a real mid-turn pass loss later in the same turn goes unnoticed
describe('re-arming the observer', () => {
  it('stays quiet after a detection until re-armed, then detects the next revoked result', () => {
    const detected = vi.fn();
    const observer = new CapabilityRevocationStreamObserver(new CapabilityRevocationDetector(), detected);
    const line = `${ claudeToolResult(REVOKED) }\n`;

    observer.observeChunk(line);
    observer.observeChunk(line);
    expect(detected).toHaveBeenCalledTimes(1);

    observer.rearm();
    observer.observeChunk(line);
    expect(detected).toHaveBeenCalledTimes(2);
  });
});
