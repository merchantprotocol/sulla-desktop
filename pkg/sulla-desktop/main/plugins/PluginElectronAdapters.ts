// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserWindow, nativeTheme, webContents, type WebContents } from 'electron';

import type { ChatInventoryFile } from './PluginChatDataMapper';
import type { PluginAgentSnapshotSource, PluginChatFilesSource, PluginDecisionSource, PluginResultTrackingSource } from './PluginDataService';
import type { PluginLiveSources } from './PluginEventHub';
import type { PluginGuestCandidate, PluginGuestLookup, PluginHostInvokeEvent, PluginHostSenderTrust } from './PluginIpcController';
import type { PluginChangeNotifier } from './PluginLifecycleService';
import type { PluginThemeModeSource } from './PluginThemeTokens';

import type { AgentStateProjector } from '@pkg/agent/app/Services/AgentStateProjector';
import type { DecisionRecord } from '@pkg/shared/decisions';

/** Only the main frame of a live app window (app:/file:), like sullaApprovalEvents `trusted()`. */
export class ElectronPluginHostTrust implements PluginHostSenderTrust {
  isTrustedHost(event: PluginHostInvokeEvent): boolean {
    try {
      const sender = event.sender as unknown as WebContents;
      return !!BrowserWindow.fromWebContents(sender) && event.senderFrame === sender.mainFrame && /^(file:|app:)/.test(sender.mainFrame?.url || '');
    } catch { return false }
  }
}

export class ElectronPluginGuestLookup implements PluginGuestLookup {
  fromId(id: number): PluginGuestCandidate | null {
    return webContents.fromId(id) ?? null;
  }
}

export class ElectronPluginThemeMode implements PluginThemeModeSource {
  isDark(): boolean { return nativeTheme.shouldUseDarkColors }

  onChange(listener: () => void): () => void {
    nativeTheme.on('updated', listener);
    return () => { nativeTheme.removeListener('updated', listener) };
  }
}

/** `plugins:changed` to trusted app windows only (never to guests or browser tabs). */
export class ElectronPluginChangeNotifier implements PluginChangeNotifier {
  changed(): void {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && /^(file:|app:)/.test(window.webContents.getURL())) window.webContents.send('plugins:changed');
    }
  }
}

/**
 * Main-side chat data. Modules load on first use so wiring plugins does not change the
 * agent runtime's module load order. Agents come from a projector built the same way as
 * CloudAgentStateProjection (agent/tools/agents/cloudProjection).
 */
export class MainPluginChatSources implements PluginAgentSnapshotSource, PluginDecisionSource, PluginResultTrackingSource, PluginChatFilesSource, PluginLiveSources {
  private projector?: Promise<AgentStateProjector>;

  async snapshot(): Promise<{ rows: Awaited<ReturnType<AgentStateProjector['snapshot']>>['rows'] }> {
    return (await this.agentProjector()).snapshot();
  }

  async listForConversation(conversationId: string): Promise<DecisionRecord[]> {
    const { decisionService } = await import('@pkg/agent/services/DecisionService');
    return decisionService.listForConversation(conversationId);
  }

  async resultTrackingForParentThread(owner: string) {
    const { agentJobProvider } = await import('@pkg/agent/app/Providers/AgentJobServiceProvider');
    return agentJobProvider.states.resultTrackingForParentThread(owner);
  }

  async query(input: { threadId: string; runIds: string[] }): Promise<ChatInventoryFile[]> {
    const [{ SullaFilesIpcUploadService }, { getSullaFilesClient }] = await Promise.all([
      import('@pkg/main/SullaFilesIpcUploadService'), import('@pkg/main/sullaFilesClient'),
    ]);
    const files = await new SullaFilesIpcUploadService(getSullaFilesClient()).readyFilesJson<ChatInventoryFile[]>('/v1/agent-files/query', { method: 'POST', body: JSON.stringify(input) });
    return Array.isArray(files) ? files : [];
  }

  onAgentsChanged(listener: () => void): () => void {
    let stop: (() => void) | undefined;
    let stopped = false;
    void import('@pkg/agent/app/Providers/AgentJobServiceProvider').then(({ agentJobProvider }) => {
      if (!stopped) stop = agentJobProvider.states.onChange(() => listener());
    });
    return () => { stopped = true; stop?.() };
  }

  onDecisionChanged(listener: (record: DecisionRecord) => void): () => void {
    let stop: (() => void) | undefined;
    let stopped = false;
    void import('@pkg/agent/services/DecisionService').then(({ decisionService }) => {
      if (!stopped) stop = decisionService.subscribe(listener);
    });
    return () => { stopped = true; stop?.() };
  }

  private agentProjector(): Promise<AgentStateProjector> {
    this.projector ??= (async() => {
      const [{ agentJobProvider }, { AgentStateProjector: Projector }] = await Promise.all([
        import('@pkg/agent/app/Providers/AgentJobServiceProvider'), import('@pkg/agent/app/Services/AgentStateProjector'),
      ]);
      const telemetry = (jobIds: string[]) => agentJobProvider.messaging.latestTelemetryForJobs(jobIds);
      return new Projector(agentJobProvider.states, {
        latest:          async(jobId, taskIndex) => (await telemetry([jobId]))[jobId]?.[taskIndex]?.latestCheckin ?? null,
        latestForJobs:   async jobIds => Object.fromEntries(Object.entries(await telemetry(jobIds)).map(([jobId, tasks]) =>
          [jobId, Object.fromEntries(Object.entries(tasks).map(([index, item]) => [index, item.latestCheckin]))])),
        answeredForJobs: async jobIds => Object.fromEntries(Object.entries(await telemetry(jobIds)).map(([jobId, tasks]) =>
          [jobId, Object.fromEntries(Object.entries(tasks).map(([index, item]) => [index, item.lastMessageDeliveredAt ?? null]))])),
      }, Date.now, {}, agentJobProvider.activity);
    })();
    return this.projector;
  }
}
