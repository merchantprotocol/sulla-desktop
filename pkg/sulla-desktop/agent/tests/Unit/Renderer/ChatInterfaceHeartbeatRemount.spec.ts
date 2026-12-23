// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/chat-interface-remount', getVersion: () => '0.0.0-test', isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  ipcRenderer: { invoke: vi.fn(async () => []), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  safeStorage: {}, session: { fromPartition: () => ({}) }, shell: { openExternal: vi.fn() },
}));
vi.mock('@pkg/utils/logging', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() },
}));
vi.mock('@pkg/agent/controllers/ToolExecutor', () => ({ ToolExecutor: class {} }));
vi.mock('@pkg/main/firstRun/pendingCredentials', () => ({
  getPendingCredential: vi.fn(() => undefined), hasPendingCredential: vi.fn(() => false),
  queuePendingCredential: vi.fn(),
}));

const ws = vi.hoisted(() => {
  const handlers = new Map<string, (message: any) => void>();
  return {
    handlers,
    connect: vi.fn(),
    onMessage: vi.fn((channel: string, handler: (message: any) => void) => {
      handlers.set(channel, handler);
      return () => { if (handlers.get(channel) === handler) handlers.delete(channel); };
    }),
    send: vi.fn(async () => true),
  };
});
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({ getWebSocketClientService: () => ws }));

import { ChatInterface } from '@pkg/pages/agent/ChatInterface';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import { getAgentPersonaRegistry } from '@pkg/agent/database/registry/AgentPersonaRegistry';

function installBrowserGlobals(): void {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal('window', new EventTarget());
}

afterEach(() => vi.unstubAllGlobals());

describe('ChatInterface heartbeat listener remount', () => {
  // Story: Jonathon can reopen or switch back to a Standard chat and keep getting live replies
  // Asked: 2026-12-22 · Source: heartbeat-replies-standard/BUG.md H1b; made explicit by PO 2026-12-23
  // Catches: disposing a reused persona listener and never re-subscribing it when Standard remounts
  it('re-subscribes a reused persona once and projects its next WebSocket reply into Standard once', async () => {
    installBrowserGlobals();
    const channel = `heartbeat-remount-${ Date.now() }`;
    const tab = `stable-tab-${ Date.now() }`;

    const first = new ChatInterface(channel, tab, { restoreLegacyMessages: false });
    expect(ws.onMessage).toHaveBeenCalledTimes(1);
    expect(ws.handlers.size).toBe(1);
    first.dispose();
    expect(ws.handlers.size).toBe(0);

    const reopened = new ChatInterface(channel, tab, { restoreLegacyMessages: false });
    expect(ws.onMessage).toHaveBeenCalledTimes(2);
    expect(ws.handlers.size).toBe(1);
    const controller = new ChatController();
    const adapter = new PersonaAdapter(controller, {}, reopened);
    const threadId = getAgentPersonaRegistry().getOrCreatePersonaService(channel, tab).getThreadId();

    ws.handlers.get(channel)?.({
      id: 'heartbeat-after-remount', type: 'assistant_message', timestamp: 200,
      data: { id: 'heartbeat-after-remount', thread_id: threadId, kind: 'text', content: 'Still here after switching back.' },
    });
    await Promise.resolve();

    expect(controller.messages.value.map(message => message.id)).toEqual(['heartbeat-after-remount']);
    expect(controller.messages.value[0]).toMatchObject({ text: 'Still here after switching back.' });
    expect(ws.onMessage).toHaveBeenCalledTimes(2);
    expect(ws.handlers.size).toBe(1);

    adapter.dispose();
    reopened.dispose();
  });
});
