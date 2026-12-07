// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DecisionExpirySweeper } from '@pkg/agent/services/DecisionExpirySweeper';
import { decisionService } from '@pkg/agent/services/DecisionService';
import { toolRegistry } from '@pkg/agent/tools';
import { toolRuntime } from '@pkg/agent/tools/toolRuntime';
import Electron from 'electron';
import { agentWindowFromSender, isDesktopUiFrame } from '@pkg/window/agentWindowTrust';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import { TeamsAgentDraftError, TeamsAgentDraftWriter } from './TeamsAgentDraftWriter';
import { TeamsDraftWriteFlow } from './TeamsDraftWriteFlow';
import { getSullaFilesWatcher } from './sullaFilesWatcher';
import { FilesPublishBatch } from './FilesPublishBatch';
import { getSullaFilesClient } from './sullaFilesClient';
import { FilesPublishDecisionApplier } from './FilesPublishDecisionApplier';
/**
 * Sulla approval IPC handlers.
 *
 *   approval:resolve → settle a pending approval promise in the main
 *                      process. Fired from the renderer when the user
 *                      clicks approve/deny on a ToolApproval card.
 *   question:resolve → settle a pending question promise. Fired from the
 *                      renderer when the user answers a ToolQuestion card.
 *
 * Returns `{ settled: boolean }` — `false` when the id didn't match an
 * outstanding request (already resolved, already timed out, double-clicked,
 * etc.). The renderer should treat either outcome as "decision recorded" —
 * the UI-side flip is authoritative for the transcript; these handlers just
 * release the blocked backend tool.
 */
import { ApprovalService, type UserQuestionAnswerItem } from '@pkg/agent/services/ApprovalService';
import { getIpcMainProxy } from '@pkg/main/ipcMain';
import Logging from '@pkg/utils/logging';

const console = Logging.background;
const ipcMainProxy = getIpcMainProxy(console);

export function initSullaApprovalEvents(): void {
  const trustedShell = (event: Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean => {
    const { sender, senderFrame } = event;
    if (!senderFrame || senderFrame !== sender.mainFrame || agentWindowFromSender(sender)?.webContents !== sender) return false;
    try {
      const url = new URL(senderFrame.url);
      return url.protocol === 'app:' && url.host === '.' && url.pathname === '/agent.html' && !url.searchParams.has('tabHost');
    } catch { return false }
  };
  decisionService.subscribe(record => {
    InternalTabViewManager.getInstance().broadcastDecisionChanged(record);
    for (const window of Electron.BrowserWindow.getAllWindows()) {
      const sender = window.webContents;
      if (trustedShell({ sender, senderFrame: sender.mainFrame })) sender.send('decisions:count-changed');
    }
  });
  // Agent file publish requests: once the human decides in Decide or chat,
  // apply that same decision to Files as the human (agents cannot publish).
  const files = getSullaFilesClient();
  const batches = new FilesPublishBatch(decisionService, files);
  const teamsDrafts = new TeamsDraftWriteFlow(
    async slug => (await import('@pkg/agent/services/AgentDefinitionService')).agentDefinitionService.findBySlug(slug),
    async fileId => {
      const file = await files.json<{ access?: { role?: string } }>(`/v1/files/${ encodeURIComponent(fileId) }`);
      return file.access?.role === 'manage';
    },
    new TeamsAgentDraftWriter(files, endpoint => getSullaFilesWatcher().requestNativeFiles(endpoint)),
    error => ({
      status: 'failed',
      message: error instanceof TeamsAgentDraftError ? error.message : 'Could not confirm the Teams draft. Retry the same edit.',
      retryable: !(error instanceof TeamsAgentDraftError) || error.code === 'files-unavailable',
    }),
  );
  const filePublishApplier = new FilesPublishDecisionApplier(
    decisionService,
    async() => {
      const { getSullaFilesClient } = await import('@pkg/main/sullaFilesClient');
      return getSullaFilesClient();
    },
    (message, error) => error === undefined ? console.error(message) : console.error(message, error),
    undefined, batches,
  );
  filePublishApplier.start();
  // Both listeners must be subscribed before the first sweep: an approval that expired while the
  // app was closed is announced once, and that announcement rejects it in Files and tells its asker.
  toolRuntime.start();
  new DecisionExpirySweeper(decisionService, undefined, (message, error) => console.error(message, error)).start();
  const trusted = (event: Electron.IpcMainInvokeEvent) => {
    // Chat tabs live in WebContentsViews, which BrowserWindow.fromWebContents does not resolve.
    if (!isDesktopUiFrame(event.sender, event.senderFrame)) throw new Error('Only the Desktop application can decide.');
  };
  ipcMainProxy.handle('decisions:pending-count', async(event) => {
    if (!trustedShell(event)) throw new Error('Only the Desktop application can read the decision count.');
    return new DecisionActionability({ now: () => Date.now() }).filterHumanActionable(await decisionService.list()).length;
  });
  ipcMainProxy.handle('decisions:list', async(event) => { trusted(event); return decisionService.list(); });
  ipcMainProxy.handle('decisions:conversation', async(event, conversationId, before) => { trusted(event); return decisionService.listForConversation(conversationId, before); });
  ipcMainProxy.handle('decisions:transcript', (event, conversationId, ids) => { trusted(event); return decisionService.listTranscriptDecisions(conversationId, ids); });
  ipcMainProxy.handle('decisions:transcript-history', (event, conversationId) => { trusted(event); return decisionService.listTranscriptHistory(conversationId); });
  ipcMainProxy.handle('decisions:dismiss', async(event, id, conversationId) => { trusted(event); return decisionService.dismiss(id, conversationId) });
  ipcMainProxy.handle('decisions:resolve', async(event, response) => {
    trusted(event);
    if (typeof response?.id === 'string' && response.id.startsWith('teams-publish:')) await batches.authorize(response.id);
    return decisionService.resolve(response, { kind: 'human' });
  });
  const trustedTeams = (event: Electron.IpcMainInvokeEvent) => {
    const url = new URL(event.senderFrame?.url || 'about:blank');
    if (event.senderFrame !== event.sender.mainFrame || !agentWindowFromSender(event.sender)
        || url.protocol !== 'app:' || url.host !== '.' || url.pathname !== '/agent.html') {
      throw new Error('Only the local Desktop application can edit Teams.');
    }
  };
  ipcMainProxy.handle('teams:write-draft', (event, input) => {
    trustedTeams(event);
    return teamsDrafts.write(input);
  });
  ipcMainProxy.handle('decisions:request-publish-batch', (event, items) => {
    trustedTeams(event);
    return batches.request(items);
  });
  ipcMainProxy.handle('decisions:retry-publish-batch', async(event, id) => {
    trusted(event);
    if (typeof id !== 'string' || !/^teams-publish:[a-f0-9]{64}$/.test(id)) throw new Error('A Teams publish decision is required.');
    await batches.apply(id, true);
  });
  ipcMainProxy.handle('decisions:policies', async(event) => {
    trusted(event);
    const required = new Set(await decisionService.policies());
    return toolRegistry.getCategories().flatMap(category => toolRegistry.getToolNamesForCategory(category)
      .filter(name => name !== 'ask_user_question')
      .map(name => ({ name, category, description: toolRegistry.getToolDescription(name), required: required.has(name) })));
  });
  ipcMainProxy.handle('decisions:set-policy', async(event, name, required) => {
    trusted(event);
    if (typeof required !== 'boolean' || name === 'ask_user_question' || !toolRegistry.getCategories().some(c => toolRegistry.getToolNamesForCategory(c).includes(name))) throw new Error('Unknown tool or invalid policy');
    await decisionService.setPolicy(name, required);
    return { saved: true };
  });

  ipcMainProxy.handle('approval:resolve', async(event, payload: { approvalId?: string; decision?: string; note?: string }) => {
    trusted(event);
    const approvalId = typeof payload?.approvalId === 'string' ? payload.approvalId.trim() : '';
    const decision = payload?.decision;
    const note = typeof payload?.note === 'string' ? payload.note : undefined;

    if (!approvalId) return { settled: false, reason: 'missing approvalId' };
    if (decision !== 'approved' && decision !== 'denied') {
      return { settled: false, reason: `invalid decision "${ String(decision) }"` };
    }

    const record = await decisionService.find(approvalId);
    if (record) throw new Error('Use decisions:resolve');
    const settled = ApprovalService.getInstance().resolve(approvalId, decision, note);
    return { settled };
  });

  ipcMainProxy.handle('question:resolve', async(event, payload: { questionId?: string; answers?: unknown }) => {
    trusted(event);
    const questionId = typeof payload?.questionId === 'string' ? payload.questionId.trim() : '';
    if (!questionId) return { settled: false, reason: 'missing questionId' };

    // Sanitize the answers array — { question, selected[] } items only.
    const rawAnswers = Array.isArray(payload?.answers) ? payload.answers : [];
    const answers: UserQuestionAnswerItem[] = rawAnswers
      .map((a: any) => ({
        question: typeof a?.question === 'string' ? a.question : '',
        selected: Array.isArray(a?.selected)
          ? a.selected.filter((s: any) => typeof s === 'string' && s.trim()).map((s: string) => s.trim())
          : [],
      }))
      .filter((a: UserQuestionAnswerItem) => a.selected.length > 0);

    const record = await decisionService.find(questionId);
    if (record) return decisionService.resolve({ id: questionId, conversationId: record.conversationId, action: 'answered', answers }, { kind: 'human' });
    const settled = ApprovalService.getInstance().resolveQuestion(questionId, answers);
    return { settled };
  });
}
