// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ buildFullSystemPrompt: vi.fn() }));
vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } } }));
vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue('OK') } }));
vi.mock('@pkg/agent/prompts/buildFullSystemPrompt', () => ({ buildFullSystemPrompt: fixture.buildFullSystemPrompt }));

import { ClaudeCodeService } from '@pkg/agent/languagemodels/ClaudeCodeService';
import { GraphLocalPromptFileOverride } from '@pkg/agent/prompts/GraphLocalPromptFileOverride';

describe('Claude approved prompt final boundary', () => {
  // risk: prompt integrity — the normal assembled system prompt must reach Claude as the exact provider file bytes.
  it('writes the graph-assembled system message at the provider-file boundary', async() => {
    const service = new ClaudeCodeService() as any;
    const writes: any[] = [];
    const transport = { files: { write: vi.fn(async(input: any) => { writes.push(input); return { path: '/synthetic/prompt.md', dispose: vi.fn() } }) } };
    const normalPrompt = 'SYNTHETIC NORMAL APPROVED PROMPT — fixture only';

    await service.writeSystemPromptFile(transport, { runtime: 'guest' }, [
      { role: 'system', content: normalPrompt }, { role: 'user', content: 'synthetic request' },
    ], { metadata: { agentId: 'coding-manager' } });

    expect(transport.files.write).toHaveBeenCalledTimes(1);
    expect(writes[0]).toMatchObject({ purpose: 'system-prompt', data: normalPrompt });
    expect(fixture.buildFullSystemPrompt).not.toHaveBeenCalled();
    expect(service.getModel()).toBe('claude-code');
  });

  // risk: provider fallback — a Claude call with no system message must carry the same graph-local prompt override.
  it('passes the graph-local prompt into fallback assembly and writes its final bytes', async() => {
    fixture.buildFullSystemPrompt.mockResolvedValue('SYNTHETIC FALLBACK PROMPT OUTPUT — fixture only');
    const service = new ClaudeCodeService() as any;
    const writes: any[] = [];
    const transport = { files: { write: vi.fn(async(input: any) => { writes.push(input); return { path: '/synthetic/fallback.md', dispose: vi.fn() } }) } };
    const state = { metadata: { agentId: 'coding-manager', threadId: 'fallback-thread' } };
    const promptOverride = 'SYNTHETIC APPROVED PROMPT-MD — fixture only';
    new GraphLocalPromptFileOverride().attach(state, {
      agentId: 'coding-manager', fileName: 'prompt.md', content: promptOverride,
      fileId: 'file-fixture', versionId: 'version-fixture', decisionId: 'decision-fixture',
      requestId: 'request-fixture', activeOccurrenceId: 'occurrence-fixture',
    });

    await service.writeSystemPromptFile(transport, { runtime: 'guest' }, [], state);

    expect(fixture.buildFullSystemPrompt).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'coding-manager',
      promptFileOverride: expect.objectContaining({ fileName: 'prompt.md', content: promptOverride }),
    }));
    expect(writes[0]).toMatchObject({ purpose: 'system-prompt', data: 'SYNTHETIC FALLBACK PROMPT OUTPUT — fixture only' });
    expect(service.getModel()).toBe('claude-code');
  });
});
