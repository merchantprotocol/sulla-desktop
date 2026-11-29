// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The container (Claude Code / Codex run in an agent container) live bubble
// must never show agent-to-agent channel syntax or its private body.
import '../../Support/TestHomeEnv';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } }, app: { getVersion: () => 'test', getPath: () => '/tmp', isPackaged: false } }));

import { AgentContainerChannelTagStream } from '../../../services/AgentContainerLauncher';
import { CHANNEL_TAG_OVERSIZED_MESSAGE } from '../../../controllers/ChannelTagExtractor';

const context = { state: { metadata: {} }, threadId: 't', channel: 'sender' } as any;

describe('container provider stream channel filter', () => {
  // risk: private A2A data — Claude text_delta chunks split a tag across a tool (segment) boundary.
  it('hides a Claude-style block split over deltas and a segment boundary, keeping the prose', () => {
    const stream = new AgentContainerChannelTagStream(context);
    const shown: string[] = [];
    stream.append('Handing off. <channel:account-manager#thr');
    shown.push(stream.currentText());
    stream.closeSegment();
    stream.append('_1>private body');
    shown.push(stream.currentText());
    stream.append('</channel:account-manager> Done.<channel:heartbeat>two</channel:heartbeat>');
    shown.push(stream.currentText());
    stream.finish();
    shown.push(stream.currentText());

    expect(shown.join('|')).not.toMatch(/<\/?channel:|private body|two/);
    expect(shown[0]).toBe('Handing off. ');
    expect(stream.currentText()).toBe(' Done.');
  });

  // risk: private A2A data — Codex delivers whole agent_message items; a tag-only item must leave no visible text.
  it('leaves no visible text for a Codex tag-only agent message', () => {
    const stream = new AgentContainerChannelTagStream(context);
    stream.append('<channel:coding-manager#job-1>status ok</channel:coding-manager#job-1>');
    stream.finish();
    expect(stream.currentText().trim()).toBe('');
  });

  // risk: private A2A data — an oversized block must not leak at overflow or final flush.
  it('replaces an oversized block with the safe notice and releases nothing at finish', () => {
    const stream = new AgentContainerChannelTagStream(context);
    stream.append('<channel:heartbeat>');
    for (let i = 0; i < 70; i++) stream.append('s'.repeat(1024));
    stream.finish();
    expect(stream.currentText()).toBe(CHANNEL_TAG_OVERSIZED_MESSAGE);
  });

  // risk: data accuracy — malformed, never-closed syntax is ordinary text and is released at the terminal flush.
  it('releases an unclosed candidate literally only at finish', () => {
    const stream = new AgentContainerChannelTagStream(context);
    stream.append('See <channel:x> without a closer');
    expect(stream.currentText()).toBe('See ');
    stream.finish();
    expect(stream.currentText()).toBe('See <channel:x> without a closer');
  });
});
