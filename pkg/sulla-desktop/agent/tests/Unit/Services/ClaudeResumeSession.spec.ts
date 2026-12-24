// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

describe('resuming a Claude session that cannot be resumed', () => {
  // risk: after a restart, a worker retried a session whose transcript was gone until
  // recovery gave up, so the agent failed instead of starting a fresh session
  it('treats a missing session like a locked one, so the turn retries fresh', async() => {
    const { resumeSessionUnusable } = await import('../../../languagemodels/ClaudeCodeService');
    expect(resumeSessionUnusable('No conversation found with session ID: d208e47d-c5fb-40cf-9d9b-d39684cde9fd')).toBe(true);
    expect(resumeSessionUnusable('Error: Session ID abc is already in use')).toBe(true);
  });

  it('does not treat other failures as a session problem', async() => {
    const { resumeSessionUnusable } = await import('../../../languagemodels/ClaudeCodeService');
    expect(resumeSessionUnusable('API Error: 529 overloaded')).toBe(false);
  });

  // risk: stateless helper calls sharing '__default__' cached and resumed each other's dead session IDs.
  it('never caches or resumes a session for stateless __default__ calls while keeping real thread caching', async() => {
    const { ClaudeCodeService } = await import('../../../languagemodels/ClaudeCodeService');
    const { providerSessionStore } = await import('../../../languagemodels/providerSessionStore');
    const durable = new Map<string, string>();
    const getSpy = vi.spyOn(providerSessionStore, 'get').mockImplementation(async key => durable.get(key) ?? 'stale-default-session');
    const setSpy = vi.spyOn(providerSessionStore, 'set').mockImplementation(async(key, value) => { durable.set(key, value) });
    const delSpy = vi.spyOn(providerSessionStore, 'delete').mockImplementation(async key => { durable.delete(key) });
    try {
      const service = new ClaudeCodeService() as any;
      await service.setSession('__default__', 'sess-default');
      expect(await service.getSession('__default__')).toBeUndefined();
      await service.deleteSession('__default__');
      expect(getSpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
      expect(delSpy).not.toHaveBeenCalled();

      await service.setSession('thread_123', 'sess-thread');
      expect(await service.getSession('thread_123')).toBe('sess-thread');
      expect(setSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  // risk: availability — container idle teardown deletes durable session ids; a long-lived ClaudeCodeService must not keep resuming the dead in-memory copy
  it('stops resuming a remembered thread once the durable store drops it (e.g. shared writer container teardown)', async() => {
    const { ClaudeCodeService } = await import('../../../languagemodels/ClaudeCodeService');
    const { providerSessionStore } = await import('../../../languagemodels/providerSessionStore');
    const durable = new Map<string, string>();
    vi.spyOn(providerSessionStore, 'get').mockImplementation(async key => durable.get(key));
    vi.spyOn(providerSessionStore, 'set').mockImplementation(async(key, value) => { durable.set(key, value) });
    vi.spyOn(providerSessionStore, 'delete').mockImplementation(async key => { durable.delete(key) });
    try {
      const service = new ClaudeCodeService() as any;
      await service.setSession('memory-writer:human:1', 'sess-1');
      await expect(service.getSession('memory-writer:human:1')).resolves.toBe('sess-1');

      durable.clear();
      await expect(service.getSession('memory-writer:human:1')).resolves.toBeUndefined();
      expect(service.sessions.has('memory-writer:human:1')).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('falls back to its in-process copy only while the durable store is unavailable', async() => {
    const { ClaudeCodeService } = await import('../../../languagemodels/ClaudeCodeService');
    const { providerSessionStore } = await import('../../../languagemodels/providerSessionStore');
    vi.spyOn(providerSessionStore, 'set').mockResolvedValue(undefined);
    vi.spyOn(providerSessionStore, 'get').mockRejectedValue(new Error('store unavailable'));
    try {
      const service = new ClaudeCodeService() as any;
      await service.setSession('thread_fallback', 'sess-2');
      await expect(service.getSession('thread_fallback')).resolves.toBe('sess-2');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
