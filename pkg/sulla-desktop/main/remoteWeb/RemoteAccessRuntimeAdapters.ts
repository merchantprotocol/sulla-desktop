// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserWindow } from 'electron';

import { agentJobProvider } from '@pkg/agent/app/Providers/AgentJobServiceProvider';
import { chatHeartbeatProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { ConversationThreadStore } from '@pkg/agent/database/models/ConversationThreadStore';
import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { ApprovalService } from '@pkg/agent/services/ApprovalService';
import { getBackendGraphWebSocketService } from '@pkg/agent/services/BackendGraphWebSocketService';
import { getChatHeartbeatService } from '@pkg/agent/services/ChatHeartbeatService';
import { decisionService } from '@pkg/agent/services/DecisionService';
import { stripProtocolTags } from '@pkg/agent/utils/stripProtocolTags';
import { getWebSocketClientService } from '@pkg/agent/services/WebSocketClientService';
import { acquireChatActivity, releaseChatActivity } from '@pkg/main/SleepPreventionService';
import { DEFAULT_CHAT_HEARTBEAT_MESSAGE } from '@pkg/shared/chatHeartbeat';
import type {
  RemoteChatMessage,
  RemoteHeartbeatStatus,
  RemoteHeartbeatUpdateInput,
  RemotePendingDecision,
  RemoteTabCommand,
  RemoteThreadActivityState,
} from '@pkg/shared/remoteAccess';

import type { RemoteAuthState, RemoteAuthStorage } from './RemoteAccessAuth';
import type {
  RemoteAgentChannel,
  RemoteAgentsCatalog,
  RemoteDecisionBroker,
  RemoteHistoryStore,
  RemoteSleepHold,
  RemoteThreadActivityProvider,
} from './RemoteChatBridge';
import type { RemoteTabWindowDispatcher } from './RemoteTabRegistry';

const SETTINGS_KEY = 'remoteWebTailscaleState';

export class SettingsRemoteAuthStorage implements RemoteAuthStorage {
  async load(): Promise<Partial<RemoteAuthState> | null> {
    try {
      const stored = await SullaSettingsModel.get(SETTINGS_KEY, null);
      if (stored && typeof stored === 'object') return stored as Partial<RemoteAuthState>;
      if (typeof stored === 'string' && stored.trim()) return JSON.parse(stored) as Partial<RemoteAuthState>;
      return null;
    } catch {
      return null;
    }
  }

  async save(state: RemoteAuthState): Promise<void> {
    await SullaSettingsModel.set(SETTINGS_KEY, state, 'json');
  }
}

export class ElectronRemoteTabWindowDispatcher implements RemoteTabWindowDispatcher {
  sendCommand(command: RemoteTabCommand): boolean {
    const windows = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed());
    const target = BrowserWindow.getFocusedWindow() ?? windows[0];
    if (!target || target.isDestroyed()) return false;
    target.webContents.send('remote-tabs:command', command);
    return true;
  }
}

export class PostgresRemoteHistoryStore implements RemoteHistoryStore {
  isReady(): boolean {
    return SullaSettingsModel.ready;
  }

  async listRecentChats(limit: number) {
    const rows = await ConversationHistoryModel.list('active', limit, 'chat');
    return rows.map(row => ({
      id:           row.id,
      threadId:     row.thread_id || row.id,
      tabId:        row.tab_id || row.id,
      title:        row.title || 'Untitled chat',
      status:       row.status,
      lastActiveAt: row.last_active_at || row.updated_at || row.created_at,
      messageCount: Number(row.message_count ?? 0),
      pinned:       Boolean(row.pinned),
    }));
  }

  async loadThreadMessages(ids: string[], limit: number): Promise<RemoteChatMessage[]> {
    const conversationKinds = new Set(['user', 'sulla', 'streaming', 'html', 'proactive', 'assistant', 'error', 'notice']);
    for (const id of ids) {
      try {
        const state = await ConversationThreadStore.loadThreadState(id);
        const rawMessages = state?.thread?.messages;
        if (!Array.isArray(rawMessages) || rawMessages.length === 0) continue;
        const active = rawMessages
          .filter((m: any) => m && !m.superseded)
          .map((m: any, idx: number) => this.normalizeMessage(m, idx))
          .filter(m => m.content.trim().length > 0);
        // Preserve full conversation history even on long tool-heavy threads:
        // keep up to 250 conversation turns plus up to 150 recent trace rows in order.
        const maxConv = Math.max(250, Math.min(limit, 400));
        const maxTrace = 150;
        let convSeen = 0;
        let traceSeen = 0;
        const kept: RemoteChatMessage[] = [];
        for (let i = active.length - 1; i >= 0; i--) {
          const msg = active[i];
          const isConv = conversationKinds.has(msg.kind) || msg.role === 'user';
          if (isConv) {
            if (convSeen < maxConv) { kept.push(msg); convSeen++; }
          } else if (traceSeen < maxTrace) {
            kept.push(msg); traceSeen++;
          }
          if (convSeen >= maxConv && traceSeen >= maxTrace) break;
        }
        return kept.reverse();
      } catch {
        continue;
      }
    }
    return [];
  }

  async updateTitle(id: string, title: string): Promise<void> {
    await ConversationHistoryModel.updateTitle(id, title);
  }

  private normalizeMessage(m: any, idx: number): RemoteChatMessage {
    const kind = typeof m?.kind === 'string' && m.kind ? m.kind : (m?.role === 'user' ? 'user' : m?.role === 'tool' ? 'tool' : 'sulla');
    const role: RemoteChatMessage['role'] = kind === 'user'
      ? 'user'
      : (kind === 'tool' || kind === 'thinking')
        ? 'tool'
        : ['sulla', 'streaming', 'html', 'proactive', 'assistant'].includes(kind)
          ? 'assistant'
          : 'system';

    let content = '';
    if (kind === 'proactive') {
      const parts = [m?.headline, m?.body, m?.text, m?.content].filter((v: unknown) => typeof v === 'string' && v.trim());
      if (m?.result && Array.isArray(m.result.items)) {
        const itemsText = m.result.items
          .map((item: any) => [item?.label, item?.report].filter((v: unknown) => typeof v === 'string' && v.trim()).join(': '))
          .filter(Boolean)
          .join('\n');
        content = stripProtocolTags(itemsText || parts.join('\n\n'));
      } else {
        content = stripProtocolTags(parts.join('\n\n'));
      }
    } else if (kind === 'tool') {
      const toolLabel = typeof m?.recordedToolName === 'string' ? m.recordedToolName : (typeof m?.tool === 'string' ? m.tool : 'Tool');
      const desc = typeof m?.desc === 'string' && m.desc.trim() ? m.desc.trim() : '';
      const status = typeof m?.status === 'string' && m.status.trim() ? ` (${ m.status })` : '';
      content = desc ? `${ toolLabel }${ status }: ${ desc }` : `${ toolLabel }${ status }`;
    } else if (kind === 'thinking') {
      if (Array.isArray(m?.thoughts)) content = m.thoughts.filter((t: unknown) => typeof t === 'string').join('\n');
      else if (typeof m?.text === 'string') content = m.text;
    } else if (typeof m?.text === 'string') content = stripProtocolTags(m.text);
    else if (typeof m?.content === 'string') content = stripProtocolTags(m.content);
    else if (typeof m?.message === 'string') content = stripProtocolTags(m.message);
    else if (typeof m?.desc === 'string') content = stripProtocolTags(m.desc);

    return {
      id:        String(m?.id ?? `msg_${ idx }`),
      role,
      kind,
      content,
      createdAt: Number(m?.createdAt ?? m?.timestamp ?? Date.now()),
      ...(typeof m?.recordedToolName === 'string'
        ? { toolName: m.recordedToolName }
        : (typeof m?.tool === 'string' ? { toolName: m.tool } : {})),
      ...(typeof m?.status === 'string' ? { status: m.status } : {}),
      ...(m?.agentReporting === 'brief' || m?.agentReporting === 'standard' ? { agentReporting: m.agentReporting } : {}),
      ...(m?.replyDisposition === 'interim' || m?.replyDisposition === 'final' ? { replyDisposition: m.replyDisposition } : {}),
    };
  }
}

export class DesktopRemoteDecisionBroker implements RemoteDecisionBroker {
  async listPending(): Promise<RemotePendingDecision[]> {
    const list = await decisionService.list();
    const now = Date.now();
    return list
      .filter((item: any) => {
        if (item.status !== 'pending') return false;
        if (item.expiredReason || item.supersededBy) return false;
        if (item.attention === 'dismissed' || item.attention === 'answered') return false;
        if (item.payload?.answeredInChat || item.payload?.autoRetiredByQuestionId) return false;
        if (item.kind === 'approval' && typeof item.expiresAt === 'number' && item.expiresAt > 0 && now >= item.expiresAt) return false;
        return true;
      })
      .map((item: any) => ({
        id:                    String(item.id),
        kind:                  item.kind === 'question' ? 'question' : 'approval',
        conversationId:        String(item.conversationId ?? ''),
        displayConversationId: String(item.cardConversationId ?? item.conversationId ?? ''),
        title:                 String(item.title ?? item.toolName ?? 'Pending decision'),
        description:           typeof item.approvalPresentation?.reason === 'string'
          ? [item.approvalPresentation.reason, item.approvalPresentation.command].filter(Boolean).join('\n')
          : (typeof item.description === 'string' ? item.description : (typeof item.summary === 'string' ? item.summary : undefined)),
        questions:             Array.isArray(item.questions) ? item.questions : undefined,
        createdAt:             item.createdAt !== undefined ? String(item.createdAt) : undefined,
      }));
  }

  async resolve(input: {
    id:             string;
    conversationId: string;
    action:         'approved' | 'denied' | 'answered';
    answers?:       Array<{ question?: string; selected: string[] }>;
  }): Promise<{ accepted: boolean; reason?: string }> {
    const decisions = await decisionService.list();
    const match = decisions.find((d: any) => d.id === input.id);
    if (match) {
      const result = await decisionService.resolve({
        id:             input.id,
        conversationId: String((match as any).conversationId ?? input.conversationId ?? ''),
        action:         input.action,
        answers:        input.answers as any,
      }, { kind: 'human' });
      return { accepted: Boolean(result.settled), reason: result.settled ? undefined : (result as any).reason };
    }

    if (input.action === 'approved' || input.action === 'denied') {
      const ok = ApprovalService.getInstance().resolve(input.id, input.action);
      return { accepted: ok, reason: ok ? undefined : 'Approval expired or already resolved' };
    }

    if (input.action === 'answered' && Array.isArray(input.answers)) {
      const formatted = input.answers.map(a => ({
        question: a.question ?? '',
        selected: a.selected,
      }));
      const ok = ApprovalService.getInstance().resolveQuestion(input.id, formatted);
      return { accepted: ok, reason: ok ? undefined : 'Question expired or already answered' };
    }

    return { accepted: false, reason: 'Decision not found' };
  }
}

export class DesktopRemoteAgentsCatalog implements RemoteAgentsCatalog {
  async listAgents(): Promise<Array<{ id: string; name: string }>> {
    try {
      const { agentDefinitionService } = await import('@pkg/agent/services/AgentDefinitionService');
      const list = await agentDefinitionService.list();
      const mapped = list
        .filter((a: any) => a.enabled && a.status !== 'archive')
        .map((a: any) => ({ id: String(a.slug), name: String(a.name || a.slug) }));
      return [{ id: 'sulla-desktop', name: 'Sulla (Default)' }, ...mapped.filter((a: any) => a.id !== 'sulla-desktop')];
    } catch {
      return [{ id: 'sulla-desktop', name: 'Sulla (Default)' }];
    }
  }
}

export class DesktopRemoteSleepHold implements RemoteSleepHold {
  acquire(key: string): void { acquireChatActivity(key); }
  release(key: string): void { releaseChatActivity(key); }
}

export class DesktopRemoteThreadActivityProvider implements RemoteThreadActivityProvider {
  async inspectThread(ids: {
    tabId:           string;
    backendThreadId: string;
    chatThreadId:    string;
  }): Promise<{ state: RemoteThreadActivityState; label: string }> {
    const candidateSet = new Set([ids.backendThreadId, ids.chatThreadId, ids.tabId].filter(Boolean));
    try {
      const row = ids.tabId ? await ConversationHistoryModel.getById(ids.tabId) : null;
      if (row?.thread_id) candidateSet.add(row.thread_id);
      if (row?.session_id) candidateSet.add(row.session_id);
    } catch { /* db unavailable */ }
    const candidates = [...candidateSet];
    if (!candidates.length) return { state: 'idle', label: 'Inactive' };

    try {
      const bg = getBackendGraphWebSocketService() as any;
      for (const id of candidates) {
        const active = typeof bg?.hasActiveOrPendingRun === 'function'
          ? bg.hasActiveOrPendingRun('sulla-desktop', id)
          : (
            (typeof bg?.hasActiveRun === 'function' && bg.hasActiveRun('sulla-desktop', id)) ||
            (typeof bg?.hasActiveRunOnAnotherChannel === 'function' && bg.hasActiveRunOnAnotherChannel('sulla-desktop', id))
          );
        if (active) {
          return { state: 'working', label: 'Working' };
        }
      }
    } catch { /* backend ws service not ready */ }

    try {
      const jobs = await agentJobProvider.states.jobsForProjection(24 * 60 * 60 * 1000, { liveChildren: true });
      const liveJobs = jobs.filter((job: any) => {
        if (job.status !== 'running' && job.status !== 'parked') return false;
        if (candidates.includes(String(job.parentThreadId ?? ''))) return true;
        return Array.isArray(job.tasks) && job.tasks.some((t: any) => candidates.includes(String(t.threadId ?? '')));
      });
      if (liveJobs.length > 0) {
        const activeTasks = liveJobs.reduce((acc: number, job: any) =>
          acc + (Array.isArray(job.tasks)
            ? job.tasks.filter((t: any) => t.status === 'running' || t.status === 'parked').length
            : 0), 0);
        const label = activeTasks > 0
          ? `Waiting on ${ activeTasks } agent${ activeTasks === 1 ? '' : 's' }`
          : 'Waiting on background work';
        return { state: 'waiting', label };
      }
    } catch { /* job states unavailable */ }

    try {
      const hb = getChatHeartbeatService() as any;
      for (const id of candidates) {
        const state = typeof hb?.read === 'function' ? await hb.read(id) : null;
        if (state?.enabled && !state?.paused) {
          const mins = state.intervalMinutes ? ` (${ state.intervalMinutes }m)` : '';
          return { state: 'waiting', label: `Heartbeat armed${ mins }` };
        }
      }
    } catch { /* heartbeat unavailable */ }

    return { state: 'idle', label: 'Inactive' };
  }
}

export interface RemoteHeartbeatController {
  get(threadId: string, fallbackIds?: string[]): Promise<RemoteHeartbeatStatus>;
  set(threadId: string, input: RemoteHeartbeatUpdateInput): Promise<RemoteHeartbeatStatus>;
}

export class DesktopRemoteHeartbeatController implements RemoteHeartbeatController {
  async get(threadId: string, fallbackIds: string[] = []): Promise<RemoteHeartbeatStatus> {
    const scheduler = chatHeartbeatProvider.scheduler();
    const candidates = [...new Set([threadId, ...fallbackIds].filter(Boolean))];
    for (const id of candidates) {
      const status = await scheduler.read(id);
      if (status.enabled || status.revision) return this.formatStatus(status);
    }
    const primary = await this.resolveCanonicalThreadId(threadId);
    return this.formatStatus(await scheduler.read(primary));
  }

  async set(threadId: string, input: RemoteHeartbeatUpdateInput): Promise<RemoteHeartbeatStatus> {
    const canonical = await this.resolveCanonicalThreadId(threadId);
    const scheduler = chatHeartbeatProvider.scheduler();
    const status = await scheduler.configure(
      canonical,
      {
        intervalMinutes: input.intervalMinutes,
        ...(typeof input.message === 'string' ? { message: input.message } : {}),
        ...(Object.prototype.hasOwnProperty.call(input, 'expiresAt') ? { expiresAt: input.expiresAt ?? null } : {}),
        setBy:           'human',
      },
      async() => ({ ...await chatHeartbeatProvider.route(canonical, 'sulla-desktop'), minimumMinutes: 0.1 }),
    );
    return this.formatStatus(status);
  }

  private async resolveCanonicalThreadId(threadId: string): Promise<string> {
    try {
      const row = await ConversationHistoryModel.getById(threadId);
      if (row?.thread_id) return row.thread_id;
    } catch { /* ignore */ }
    return threadId;
  }

  private formatStatus(status: any): RemoteHeartbeatStatus {
    return {
      threadId:        String(status.threadId ?? ''),
      enabled:         Boolean(status.enabled),
      intervalMinutes: typeof status.intervalMinutes === 'number' ? status.intervalMinutes : null,
      message:         typeof status.message === 'string' && status.message.trim() ? status.message : DEFAULT_CHAT_HEARTBEAT_MESSAGE,
      nextAt:          typeof status.nextAt === 'number' ? status.nextAt : null,
      startedAt:       typeof status.startedAt === 'number' ? status.startedAt : null,
      expiresAt:       typeof status.expiresAt === 'number' ? status.expiresAt : null,
      paused:          Boolean(status.paused),
      actor:           typeof status.actor === 'string' ? status.actor : null,
      defaultMessage:  DEFAULT_CHAT_HEARTBEAT_MESSAGE,
    };
  }
}

export class DesktopRemoteAgentChannelAdapter implements RemoteAgentChannel {
  private readonly ws = getWebSocketClientService();

  connect(channel: string): void { this.ws.connect(channel); }
  onMessage(channel: string, handler: (msg: { type: string; data?: unknown }) => void): void {
    this.ws.onMessage(channel, handler as any);
  }
  send(channel: string, payload: Record<string, unknown>): void {
    this.ws.send(channel, payload as any);
  }
  isConnected(channel: string): boolean {
    const anyWs = this.ws as any;
    if (typeof anyWs.isConnected === 'function') return Boolean(anyWs.isConnected(channel));
    return true;
  }
}
