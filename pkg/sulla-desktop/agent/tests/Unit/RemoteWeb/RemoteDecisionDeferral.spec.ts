// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { DesktopRemoteDecisionBroker } from '@pkg/main/remoteWeb/RemoteAccessRuntimeAdapters';

const approvals = vi.hoisted(() => ({ resolve: vi.fn(() => true), resolveQuestion: vi.fn(() => true) }));

vi.mock('electron', () => ({ BrowserWindow: class {}, Notification: class {}, app: {}, default: {} }));
vi.mock('@pkg/agent/services/DecisionService', () => ({
  decisionService: { list: async() => [{ id: 'saved-1', conversationId: 'thread_1' }], resolve: async() => ({ settled: true }) },
}));
vi.mock('@pkg/agent/services/ApprovalService', () => ({ ApprovalService: { getInstance: () => approvals } }));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {} }));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({ ConversationHistoryModel: {} }));
vi.mock('@pkg/agent/database/models/ConversationThreadStore', () => ({ ConversationThreadStore: {} }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: {} }));
vi.mock('@pkg/agent/services/BackendGraphWebSocketService', () => ({ getBackendGraphWebSocketService: vi.fn() }));
vi.mock('@pkg/agent/services/ChatHeartbeatService', () => ({ getChatHeartbeatService: vi.fn() }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({ getWebSocketClientService: vi.fn() }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));

describe('deferring a decision from the phone', () => {
  // Story: A saved decision can be deferred from the phone; a legacy in-memory one is left untouched
  // Asked: 2026-12-30 · Source: Epic D asks (PR #4855)
  // Catches: deferred refused for a saved decision, or a legacy approval resolved by a defer
  it('accepts a persisted decision and refuses a legacy one without resolving it', async() => {
    const broker = new DesktopRemoteDecisionBroker();

    await expect(broker.resolve({ id: 'saved-1', conversationId: 'thread_1', action: 'deferred' })).resolves.toMatchObject({ accepted: true });
    await expect(broker.resolve({ id: 'legacy-1', conversationId: 'thread_1', action: 'deferred' })).resolves.toMatchObject({ accepted: false });
    expect(approvals.resolve).not.toHaveBeenCalled();
    expect(approvals.resolveQuestion).not.toHaveBeenCalled();
  });
});
