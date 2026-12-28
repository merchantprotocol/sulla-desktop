// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Cleanup treats a chat as busy for the whole time the chat service owns it, not only while a turn runs
// Asked: 2026-12-28 · Source: Codex review of PR #4513 @ 79300abb (M3)
// Catches: a chat whose last child job just finished (completion wake/handoff in flight, or a dispatched turn still
// waiting for readiness) being reported idle to cleanup, and cleanup reading "idle" before the chat service exists

import { describe, expect, it, vi } from 'vitest';
import '../../../Support/TestHomeEnv';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

async function load() {
  const { BackendGraphWebSocketService } = await import('@pkg/agent/services/BackendGraphWebSocketService');
  const { DesktopAgentOwnerLivenessSources } = await import('@pkg/main/agentContainerPrune/DesktopAgentOwnerLivenessSources');
  return { BackendGraphWebSocketService, DesktopAgentOwnerLivenessSources };
}

describe('BackendGraphWebSocketService cleanup ownership', () => {
  // risk: irreversible side effect — before the chat service exists nothing is proven idle, so cleanup keeps the container
  it('reports every thread owned while the chat service is not initialized, through the cleanup adapter', async() => {
    const { BackendGraphWebSocketService, DesktopAgentOwnerLivenessSources } = await load();
    const adapter = new DesktopAgentOwnerLivenessSources({ hasLiveRun: () => false }, { isRecovering: () => false }, () => false);

    expect(BackendGraphWebSocketService.isThreadOwnedForCleanup('thread-x')).toBe(true);
    await expect(adapter.isExecutionOwned('thread-x')).resolves.toBe(true);
  });

  // risk: irreversible side effect — the window between a child job finishing and the parent's next turn is owned
  it.each([
    ['a dispatched turn waiting for readiness', (service: any) => service.readinessWaits.set('chan|thread-1', new Set([new AbortController()]))],
    ['a completion wake in flight', (service: any) => service.completionWakeFlights.set('chan|thread-1', {})],
    ['a running turn', (service: any) => service.activeAborts.set('chan|thread-1', {})],
  ])('reports the thread owned during %s, and another thread not owned', async(_label, own) => {
    const { BackendGraphWebSocketService } = await load();
    const service = Object.assign(Object.create(BackendGraphWebSocketService.prototype), {
      activeAborts: new Map(), readinessWaits: new Map(), completionWakeFlights: new Map(),
    });

    expect(service.ownsThreadForCleanup('thread-1')).toBe(false);
    own(service);
    expect(service.ownsThreadForCleanup('thread-1')).toBe(true);
    expect(service.ownsThreadForCleanup('thread-2')).toBe(false);
  });

  // risk: irreversible side effect — an empty readiness wait set is not ownership (control: not a blanket keep)
  it('does not count a readiness key with no waiters', async() => {
    const { BackendGraphWebSocketService } = await load();
    const service = Object.assign(Object.create(BackendGraphWebSocketService.prototype), {
      activeAborts: new Map(), readinessWaits: new Map([['chan|thread-1', new Set()]]), completionWakeFlights: new Map(),
    });

    expect(service.ownsThreadForCleanup('thread-1')).toBe(false);
  });
});
