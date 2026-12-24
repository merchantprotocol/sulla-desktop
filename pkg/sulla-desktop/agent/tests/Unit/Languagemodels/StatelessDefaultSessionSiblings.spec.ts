// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionStore = vi.hoisted(() => ({
  get:    vi.fn<(_key: string) => Promise<string | undefined>>(async() => undefined),
  set:    vi.fn<(_key: string, _value: string) => Promise<void>>(async() => undefined),
  delete: vi.fn<(_key: string) => Promise<void>>(async() => undefined),
}));

vi.mock('@pkg/agent/languagemodels/providerSessionStore', () => ({
  providerSessionStore: sessionStore,
}));

vi.mock('electron', () => ({
  app:         { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  default:     {
    app:         { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
    safeStorage: { isEncryptionAvailable: () => false },
  },
}));

import { CliAgentService } from '@pkg/agent/languagemodels/CliAgentService';
import { CodexService } from '@pkg/agent/languagemodels/CodexService';

describe('stateless __default__ session guards on CodexService and CliAgentService', () => {
  beforeEach(() => {
    sessionStore.get.mockClear();
    sessionStore.set.mockClear();
    sessionStore.delete.mockClear();
  });

  it('never reads, writes, or deletes providerSessionStore for CodexService __default__ calls', async() => {
    const service = Object.create(CodexService.prototype) as any;

    service.sessions = new Map<string, string>();
    service.SESSION_KEY_PREFIX = 'codex_session:';
    service.launchModel = () => 'gpt-test';
    service.recallDedupe = { reset: vi.fn() };

    expect(await service.getSession('__default__')).toBeUndefined();
    await service.setSession('__default__', 'sess-default');
    await service.deleteSession('__default__');

    expect(sessionStore.get).not.toHaveBeenCalled();
    expect(sessionStore.set).not.toHaveBeenCalled();
    expect(sessionStore.delete).not.toHaveBeenCalled();
    expect(service.sessions.size).toBe(0);
    expect(service.recallDedupe.reset).not.toHaveBeenCalled();

    // Real conversation IDs keep normal durable session persistence.
    await service.setSession('thread-123', 'sess-real');
    expect(sessionStore.set).toHaveBeenCalledWith('codex_session:thread-123@gpt-test', 'sess-real');
    sessionStore.get.mockResolvedValueOnce('sess-real');
    expect(await service.getSession('thread-123')).toBe('sess-real');
    await service.deleteSession('thread-123');
    expect(sessionStore.delete).toHaveBeenCalledWith('codex_session:thread-123@gpt-test');
  });

  it('never reads, writes, or deletes providerSessionStore for CliAgentService __default__ calls', async() => {
    const service = Object.create(CliAgentService.prototype) as any;

    service.sessions = new Map<string, string>();
    service.spec = { id: 'grok' };

    expect(await service.getSession('__default__')).toBeUndefined();
    await service.setSession('__default__', 'sess-default');
    await service.deleteSession('__default__');

    expect(sessionStore.get).not.toHaveBeenCalled();
    expect(sessionStore.set).not.toHaveBeenCalled();
    expect(sessionStore.delete).not.toHaveBeenCalled();
    expect(service.sessions.size).toBe(0);

    // Real conversation IDs keep normal durable session persistence.
    await service.setSession('thread-456', 'sess-grok');
    expect(sessionStore.set).toHaveBeenCalledWith('grok_session:thread-456', 'sess-grok');
    sessionStore.get.mockResolvedValueOnce('sess-grok');
    expect(await service.getSession('thread-456')).toBe('sess-grok');
    await service.deleteSession('thread-456');
    expect(sessionStore.delete).toHaveBeenCalledWith('grok_session:thread-456');
  });
});
