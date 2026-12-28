// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Acceptance tests for "heartbeats as self-given contracts" through the entry points agents and
// remote callers actually use: the installed chat/set_heartbeat tool and the remote web adapter.
// Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic brief)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import type { ChatHeartbeatDeliver } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { chatToolManifests } from '@pkg/agent/tools/chat/manifests';
import type { SetChatHeartbeatWorker } from '@pkg/agent/tools/chat/set_heartbeat';
import { ToolRegistry } from '@pkg/agent/tools/registry';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';

const mocks = vi.hoisted(() => ({
  scheduler: vi.fn(), route: vi.fn(async(_threadId: string, channel: string) => ({ channel })),
}));
vi.mock('@pkg/agent/app/Providers/ChatHeartbeatServiceProvider', () => ({
  chatHeartbeatProvider: { scheduler: mocks.scheduler, route: mocks.route },
}));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: { getById: async() => null, getByThread: async() => null },
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = 1_800_000_000_000;

class Fixture {
  readonly store = new MemoryChatHeartbeatStore();
  readonly deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  service = this.restart();

  restart(): ChatHeartbeatAuthority {
    this.service = new ChatHeartbeatAuthority(this.store, {
      now: Date.now, isBusy: () => false, deliver: this.deliver, legacy: async() => [],
      pendingWait: async() => false, setActive: () => undefined,
    });
    mocks.scheduler.mockReturnValue(this.service);
    return this.service;
  }
}

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.registerManifests(chatToolManifests.filter(manifest => manifest.name === 'set_heartbeat'));
  return tools;
}

/** The set_heartbeat tool exactly as agents get it: registered from its manifest, bound to a chat thread. */
async function installedSetHeartbeat(threadId = 'tool-chat'): Promise<SetChatHeartbeatWorker> {
  const worker: SetChatHeartbeatWorker = await registry().createTool('set_heartbeat');
  worker.setState({ metadata: { threadId, wsChannel: 'sulla-desktop' } } as any);
  return worker;
}

describe('heartbeat contracts through set_heartbeat and remote web', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks() });

  // Story: an agent can only turn on a heartbeat by saying what must be true for its job to be done
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: an agent heartbeat with no stop condition, or the contract dropped before it is saved
  it('rejects set_heartbeat without a contract and saves the contract when given', async() => {
    const f = new Fixture();
    const tool = await installedSetHeartbeat();

    const refused = await tool.call({ intervalMinutes: 5 });
    expect(refused.success).toBe(false);
    expect(refused.error ?? '').toMatch(/needs a contract/i);
    expect(await f.service.read('tool-chat')).toMatchObject({ enabled: false });

    const blank = await tool.call({ intervalMinutes: 5, contract: { done: '   ' } });
    expect(blank.success).toBe(false);
    expect(blank.error ?? '').toMatch(/contract\.done/);

    const accepted = await tool.call({ intervalMinutes: 5, contract: { done: 'PR #12 merged and CI green' } });
    expect(accepted, JSON.stringify(accepted)).toMatchObject({ success: true });
    const contract = { done: 'PR #12 merged and CI green', maxMinutes: 360 };
    expect(await f.service.read('tool-chat')).toMatchObject({ enabled: true, contract, expiresAt: START + 6 * HOUR });
    expect((await f.store.all()).find(record => record.threadId === 'tool-chat')?.contract).toEqual(contract);

    // The saved contract survives a restart (normalize must not strip it).
    vi.clearAllTimers();
    f.restart();
    expect(await f.service.read('tool-chat')).toMatchObject({ enabled: true, contract });
  });

  // Story: an agent can only turn on a heartbeat by saying what must be true for its job to be done
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: the model is never offered the contract fields, so it cannot send them
  it('offers contract and contractMet in the set_heartbeat schema the model sees', async() => {
    const offered = Object.keys((await registry().convertToolToLLM('set_heartbeat')).function.parameters.properties ?? {});
    expect(offered).toEqual(expect.arrayContaining(['intervalMinutes', 'contract', 'contractMet']));
  });

  // Story: a heartbeat ends as soon as the agent reports its contract met
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: an agent keeps getting woken after its work finished, or the stop reason/evidence is lost
  it('turns off when the agent reports contractMet, keeping the evidence', async() => {
    const f = new Fixture();
    const tool = await installedSetHeartbeat();
    const on = await tool.call({ intervalMinutes: 5, contract: { done: 'PR merged' } });
    expect(on, JSON.stringify(on)).toMatchObject({ success: true });
    expect((await tool.call({ contractMet: 'PR #12 merged' })).success).toBe(true);
    expect(await f.service.read('tool-chat')).toMatchObject({ enabled: false, stopReason: 'contract_met', stopNote: 'PR #12 merged' });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  // Story: a heartbeat runs 6 h by default and can never run longer than 24 h, whoever sets it
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: a phone/remote-web heartbeat that never ends because the caller sent its own expiry
  it('applies the default contract window to the remote web adapter', async() => {
    const f = new Fixture();
    const { DesktopRemoteHeartbeatController } = await import('@pkg/main/remoteWeb/RemoteHeartbeatAdapter');
    const status = await new DesktopRemoteHeartbeatController()
      .set('remote-chat', { intervalMinutes: 5, expiresAt: START + 100 * HOUR } as any);
    expect(status).toMatchObject({ enabled: true, expiresAt: START + 6 * HOUR });
    expect(await f.service.read('remote-chat')).toMatchObject({ contract: { done: 'Set by you in this chat', maxMinutes: 360 } });
  });
});
