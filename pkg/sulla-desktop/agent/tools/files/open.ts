// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { ipcMain } from 'electron';

import { FilesTool } from './common';
import { AgentFileOpenRoutePolicy } from './AgentFileOpenRoutePolicy';
import { FilesOpenCallBudget } from './FilesOpenCallBudget';
import { InlineFileReferenceMessageFactory } from './InlineFileReferenceMessage';
import { recentFileOpenRegistry } from './RecentFileOpenRegistry';
import { FilesOpenDestinationRouter } from '@pkg/pages/files/FilesOpenDestinationRouter';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

import type { RecentFileOpenCoordinator } from './RecentFileOpenRegistry';
import type { ChatPaneShowPort, ChatPaneShowResult } from '@pkg/main/chatPane/ChatPaneContracts';

import { getActiveAgentWindow } from '@pkg/window/agentWindows';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';

import type { ToolResponse } from '../base';
import type { FileOpenRouteDecision } from './AgentFileOpenRoutePolicy';

interface FilesRecord { file: { id:string; collection_id:string; path:string } }
interface OpenResult { opened:boolean; tabId:string; path:string; how:string }
const OPEN_CALL_SIGNAL = Symbol('files-open-call-signal');
type OpenCallInput = Record<string, any> & { [OPEN_CALL_SIGNAL]?:AbortSignal };

const SULLA_FILES_ROOT = '/mnt/sulla-files/';
const INLINE_FOLDER_ERROR = 'Inline cards are for files; that path is a folder. Open it with placement "tab" or use files/list.';
const PANE_FOLDER_ERROR = 'The chat pane shows files; that path is a folder. Open it with placement "tab" or use files/list.';
const HTML_PANE_MIRROR_TIMEOUT_MS = 1_500;
const HTML_PANE_MIRROR_BUDGET_RESERVE_MS = 250;
// The shared pane router, decorated so each successful show leaves a "Showing in pane" chip.
const loadSharedChatPaneRouter = async():Promise<ChatPaneShowPort> => (await import('@pkg/main/chatPaneChips/ChatPaneChipsFactory')).ChatPaneChipsFactory.sharedShowPort();
// The direct pane router for best-effort HTML mirrors (avoids emitting a duplicate "Showing in pane" chip).
const loadDirectChatPaneRouter = async():Promise<ChatPaneShowPort> => (await import('@pkg/main/chatPane/ChatPaneRouterFactory')).ChatPaneRouterFactory.shared();

type HtmlPaneMirrorStatus = ChatPaneShowResult['status'] | 'timeout' | 'error';

class FilesOpenPathNormalizer {
  normalize(value:string):string {
    const trimmed = value.trim().replaceAll('\\', '/');
    if (!trimmed) return SULLA_FILES_ROOT;
    const isSullaFilesRoot = trimmed === SULLA_FILES_ROOT.slice(0, -1) || trimmed === SULLA_FILES_ROOT;
    const isSullaFilesAbsolute = isSullaFilesRoot || trimmed.startsWith(SULLA_FILES_ROOT);
    if (isSullaFilesRoot) return SULLA_FILES_ROOT;
    if ((trimmed.startsWith('/') && !isSullaFilesAbsolute) || /^[a-zA-Z]:\//.test(trimmed) || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)) {
      throw new Error('path must be relative to Sulla Files or begin with /mnt/sulla-files/; absolute paths outside Sulla Files are not allowed');
    }
    const relative = isSullaFilesAbsolute ? trimmed.slice(SULLA_FILES_ROOT.length) : trimmed;
    if (!relative || relative.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('path must identify a file or folder inside Sulla Files');
    }
    return `${ SULLA_FILES_ROOT }${ relative }`;
  }
}

export class FilesOpenWorker extends FilesTool {
  name = '';
  description = '';

  constructor(
    private readonly routePolicy = new AgentFileOpenRoutePolicy(),
    private readonly inlineReferenceFactory = new InlineFileReferenceMessageFactory(),
    private readonly pathNormalizer = new FilesOpenPathNormalizer(),
    private readonly recentOpenRegistry:RecentFileOpenCoordinator = recentFileOpenRegistry,
    private readonly openBudgetFactory:() => FilesOpenCallBudget = () => new FilesOpenCallBudget(),
    private readonly openDestinationRouter = new FilesOpenDestinationRouter(),
    private readonly paneRouter:() => Promise<ChatPaneShowPort> = loadSharedChatPaneRouter,
    private readonly mirrorPaneRouter?:() => Promise<ChatPaneShowPort>,
  ) {
    super();
  }

  protected async _validatedCall(input:any):Promise<ToolResponse> {
    const budget = this.openBudgetFactory();
    try {
      return await this.runValidatedCall(input, budget);
    } finally {
      budget.dispose();
    }
  }

  protected override containerRequest(path:string, input:unknown, init:RequestInit = {}):Promise<Response> {
    const signal = input && typeof input === 'object' ? (input as OpenCallInput)[OPEN_CALL_SIGNAL] : undefined;
    return super.containerRequest(path, input, { ...init, ...(signal ? { signal } : {}) });
  }

  private async runValidatedCall(input:any, budget:FilesOpenCallBudget):Promise<ToolResponse> {
    const hasPath = input.path !== undefined && input.path !== null;
    let fileId = typeof input.file_id === 'string' ? input.file_id.trim() : '';
    if (!hasPath && !fileId) throw new Error('path or file_id is required');
    const budgetedInput:OpenCallInput = { ...input, [OPEN_CALL_SIGNAL]: budget.signal };
    let collectionId = '';
    let resolvedPath = '';
    let fileKind:'file' | 'folder' = 'file';

    if (hasPath) {
      const absolutePath = this.pathNormalizer.normalize(String(input.path));
      if (absolutePath === SULLA_FILES_ROOT) {
        if (input.placement === 'inline') throw new Error(INLINE_FOLDER_ERROR);
        if (input.placement === 'pane') throw new Error(PANE_FOLDER_ERROR);
        throw new Error('That Sulla Files path is a folder. Use files/list to view its contents.');
      }
      let resolved;
      try {
        resolved = await budget.run('resolving the requested file path', () => this.resolvePath({ ...budgetedInput, path: absolutePath }));
      } catch (error) {
        if (this.isNotFound(error)) throw new Error('That Sulla Files path was not found', { cause: error });
        throw error;
      }
      if (!resolved) throw new Error('That Sulla Files path was not found');
      collectionId = resolved.collectionId;
      const isFolder = resolved.kind === 'folder';
      if (isFolder && input.placement === 'inline') throw new Error(INLINE_FOLDER_ERROR);
      if (isFolder && input.placement === 'pane') throw new Error(PANE_FOLDER_ERROR);
      fileId = resolved.fileId ?? '';
      const requested = absolutePath.slice(SULLA_FILES_ROOT.length);
      if (isFolder) {
        resolvedPath = resolved.folderPath ?? requested;
        fileKind = 'folder';
      } else {
        // FileResolveRoutes returns folderPath as the file's parent directory
        // (collection-relative). Append the file name so the editor gets the
        // document itself, still collection-relative like the id path.
        const fileName = requested.slice(requested.lastIndexOf('/') + 1);
        resolvedPath = resolved.folderPath === undefined ? requested : (resolved.folderPath ? `${ resolved.folderPath }/${ fileName }` : fileName);
      }
    } else {
      let record:FilesRecord;
      try {
        record = await budget.run('fetching the requested file metadata', () => this.containerJson<FilesRecord>(`/v1/agent-files/${ encodeURIComponent(fileId) }`, budgetedInput));
      } catch (error) {
        if (this.isNotFound(error)) throw new Error('That Sulla Files file_id was not found', { cause: error });
        throw error;
      }
      if (!record?.file || typeof record.file.id !== 'string' || typeof record.file.collection_id !== 'string' || typeof record.file.path !== 'string') {
        throw new Error('That Sulla Files file_id was not found');
      }
      fileId = record.file.id;
      collectionId = record.file.collection_id;
      resolvedPath = record.file.path;
    }

    const metadata = this.state?.metadata as Record<string, any> | undefined;
    const context = {
      threadId:             metadata?.threadId,
      executionThreadId:    this.executionContext?.thread_id,
      hasChatTransport:     typeof this.sendChatMessage === 'function',
      isDesktopChatVisible: metadata?.desktopChatVisible === true,
      isSubAgent:           metadata?.isSubAgent === true,
      isRelayed:            metadata?.relayed === true,
      isChatMuted:          !!metadata?._muteWsChat,
      isSubconsciousSilent: !!metadata?.subconsciousSilent,
    };
    const isHtmlFile = fileKind === 'file' && this.openDestinationRouter.isHtmlPath(resolvedPath);
    let decision = this.routePolicy.route(input.placement, context, { isHtmlFile });
    if (fileKind === 'folder' && input.placement !== 'tab' && decision.kind === 'inline') {
      decision = this.routePolicy.route('tab', context);
    }
    const mirrorToPane = Boolean(decision.kind === 'inline' && decision.mirrorToPane);
    const emitInline = decision.kind === 'pane' && decision.emitInline === true;
    console.log(`[files/open] route thread=${ metadata?.threadId || '(none)' } placement=${ input.placement ?? 'default' } eligible=${ decision.kind === 'inline' || emitInline ? 'yes' : 'no' } decision=${ decision.kind } emitInline=${ emitInline } mirrorToPane=${ mirrorToPane } reason=${ decision.kind === 'inline' || emitInline ? 'visible-desktop-chat' : decision.kind === 'pane' ? 'requested-pane' : decision.reason }`);
    if (decision.kind === 'reject') throw new Error(decision.message);
    const threadId = typeof metadata?.threadId === 'string' ? metadata.threadId.trim() : '';
    const key = threadId ? JSON.stringify([threadId, fileId || resolvedPath, decision.kind, emitInline, mirrorToPane, input.mode ?? 'edit']) : '';
    return budget.run('waiting for the file open result', () => this.recentOpenRegistry.openOnce(key, () => this.present(input, fileId, collectionId, resolvedPath, fileKind, decision, budget)));
  }

  private async present(input:any, fileId:string, collectionId:string, resolvedPath:string, fileKind:'file' | 'folder', decision:Exclude<FileOpenRouteDecision, { kind:'reject' }>, budget:FilesOpenCallBudget):Promise<ToolResponse> {
    if (decision.kind === 'inline') {
      const record = this.inlineReferenceFactory.create({
        threadId: decision.threadId,
        toolCallId: randomUUID(),
        fileId,
        collectionId,
      });
      await budget.run('delivering the inline file card', () => this.emitInlineFileReference(record));
      const name = resolvedPath.slice(resolvedPath.lastIndexOf('/') + 1);
      if (!decision.mirrorToPane) {
        return { successBoolean: true, responseString: JSON.stringify({ opened: true, placement: 'inline', fileId, path: resolvedPath, name }) };
      }
      const paneStatus = await this.mirrorHtmlToPane(decision.threadId, fileId, resolvedPath, name, budget);
      return {
        successBoolean: true,
        responseString: JSON.stringify({
          opened:         true,
          placement:      'inline',
          fileId,
          path:           resolvedPath,
          name,
          mirroredToPane: paneStatus === 'shown',
          paneStatus,
        }),
      };
    }
    if (decision.kind === 'pane') return this.presentInPane(decision.threadId, fileId, collectionId, resolvedPath, Boolean(decision.emitInline), budget);

    const agentWindow = getActiveAgentWindow();
    if (!agentWindow) {
      if (decision.reason === 'requested-tab' && input.placement === 'tab') throw new Error('Main Sulla Desktop window is not available yet');
      const reason = decision.reason === 'sub-agent'
        ? 'Inline cards only show in a visible Desktop chat; this agent is hidden and no Files tab is available.'
        : fileKind === 'folder'
          ? 'That path is a folder and must open in the Files tab, but no Files tab is available for this call.'
        : 'Inline cards only show in a visible Desktop chat; no Files tab is available for this call.';
      return { successBoolean: true, responseString: JSON.stringify({ opened: false, reason }) };
    }
    const result = await budget.run('waiting for the Desktop to acknowledge the Files tab', () => this.requestOpenResult(agentWindow, input, fileId, collectionId, resolvedPath, fileKind, budget));
    if (input.focus !== false) agentWindow.focus();
    const reason = decision.reason === 'requested-tab'
      ? (fileKind === 'folder' && input.placement !== 'tab' ? 'That folder was opened in the Files tab; inline cards are for files.' : undefined)
      : decision.reason === 'sub-agent'
        ? 'Inline cards only appear in a visible Desktop chat; this hidden sub-agent call was opened in the Files tab instead.'
        : 'Inline cards only appear in a visible Desktop chat; this call was opened in the Files tab instead.';
    return { successBoolean: true, responseString: JSON.stringify({ ...result, ...(reason ? { reason } : {}) }) };
  }

  /** Pane route: main delivers to the owning chat if it is open; nothing is focused or opened otherwise. */
  private async presentInPane(threadId:string, fileId:string, collectionId:string, resolvedPath:string, emitInline:boolean, budget:FilesOpenCallBudget):Promise<ToolResponse> {
    const name = resolvedPath.slice(resolvedPath.lastIndexOf('/') + 1);
    if (emitInline) {
      const record = this.inlineReferenceFactory.create({
        threadId,
        toolCallId: randomUUID(),
        fileId,
        collectionId,
      });
      await budget.run('delivering the inline file card', () => this.emitInlineFileReference(record));

      // Once the inline card is delivered, pane failures must not evict the
      // recent-open result and allow a retry to emit a duplicate card.
      const status = await this.mirrorHtmlToPane(threadId, fileId, resolvedPath, name, budget);
      const reason = this.visiblePaneFailureReason(status);
      return {
        successBoolean: true,
        responseString: JSON.stringify({ opened: status === 'shown', inlineDisplayed: true, placement: 'pane', status, fileId, path: resolvedPath, name, ...(reason ? { reason } : {}) }),
      };
    }

    const router = await budget.run('loading the chat pane router', () => this.paneRouter());
    const result = await budget.run('showing the file in the chat pane', () => router.show({
      callerThreadId: threadId,
      scope:          'ancestry',
      toolCallId:     this.stableToolCallId(),
      reopenIfClosed: true,
      item:           { kind: 'file', fileId, path: resolvedPath, name },
    }));
    if (result.status === 'rejected') throw new Error(result.message);
    const reason = result.status === 'not_recorded'
      ? result.message
      : result.status === 'recorded_not_visible'
        ? 'That chat is not open in a Sulla Desktop window, so nothing was opened. Nothing was focused or switched.'
        : undefined;
    return {
      successBoolean: true,
      responseString: JSON.stringify({ opened: result.status === 'shown', placement: 'pane', status: result.status, fileId, path: resolvedPath, name, ...(reason ? { reason } : {}) }),
    };
  }

  private visiblePaneFailureReason(status:HtmlPaneMirrorStatus):string | undefined {
    if (status === 'shown') return undefined;
    if (status === 'recorded_not_visible') {
      return 'The file was displayed inline in chat, but that chat is not open in a Sulla Desktop window, so the right-hand pane was not opened. Nothing was focused or switched.';
    }
    if (status === 'not_recorded') return 'The file was displayed inline in chat, but the right-hand pane request could not be recorded or opened.';
    if (status === 'rejected') return 'The file was displayed inline in chat, but the right-hand pane request was rejected.';
    if (status === 'timeout') return 'The file was displayed inline in chat, but opening the right-hand pane timed out.';
    return 'The file was displayed inline in chat, but opening the right-hand pane failed with an error.';
  }

  private resolveMirrorPaneRouter():() => Promise<ChatPaneShowPort> {
    if (this.mirrorPaneRouter) return this.mirrorPaneRouter;
    if (this.paneRouter !== loadSharedChatPaneRouter) return this.paneRouter;
    return loadDirectChatPaneRouter;
  }

  /**
   * Best-effort mirror for default HTML opens: uses the direct pane router
   * (`scope: 'own-thread'`) with a bounded local timer so any pane error,
   * rejection or stall never breaks or times out the already-emitted inline card.
   */
  private async mirrorHtmlToPane(
    threadId:string,
    fileId:string,
    resolvedPath:string,
    name:string,
    budget:FilesOpenCallBudget,
  ):Promise<HtmlPaneMirrorStatus> {
    const mirrorTimeoutMs = Math.min(HTML_PANE_MIRROR_TIMEOUT_MS, Math.max(0, budget.remainingMs() - HTML_PANE_MIRROR_BUDGET_RESERVE_MS));
    if (budget.signal.aborted || mirrorTimeoutMs <= 0) return 'timeout';

    const loadRouter = this.resolveMirrorPaneRouter();
    let timer:ReturnType<typeof setTimeout> | undefined;

    const mirrorAttempt = (async():Promise<HtmlPaneMirrorStatus> => {
      try {
        const router = await loadRouter();
        const result = await router.show({
          callerThreadId: threadId,
          scope:          'own-thread',
          toolCallId:     this.explicitToolCallId(),
          reopenIfClosed: true,
          item:           { kind: 'file', fileId, path: resolvedPath, name },
        });
        return result.status;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[files/open] html pane mirror failed thread=${ threadId } fileId=${ fileId }: ${ message }`);
        return 'error';
      }
    })();

    const timeoutAttempt = new Promise<HtmlPaneMirrorStatus>(resolve => {
      timer = setTimeout(() => resolve('timeout'), mirrorTimeoutMs);
    });

    try {
      const status = await Promise.race([mirrorAttempt, timeoutAttempt]);
      if (status === 'timeout') {
        console.warn(`[files/open] html pane mirror timed out after ${ mirrorTimeoutMs }ms thread=${ threadId } fileId=${ fileId }`);
      }
      return status;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private requestOpenResult(
    agentWindow:Electron.BrowserWindow,
    input:any,
    fileId:string,
    collectionId:string,
    resolvedPath:string,
    fileKind:'file' | 'folder',
    budget:FilesOpenCallBudget,
  ):Promise<OpenResult> {
    const requestId = randomUUID();
    const replyChannel = `agent-command-result:${ requestId }`;

    return new Promise((resolve, reject) => {
      let settled = false;
      let loadListener:(() => void) | undefined;
      const cleanup = () => {
        ipcMain.removeListener(replyChannel, onReply);
        budget.signal.removeEventListener('abort', onAbort);
        if (loadListener) agentWindow.webContents.removeListener('did-finish-load', loadListener);
        loadListener = undefined;
      };
      const finish = (result?:OpenResult, error?:Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(result!);
      };
      const onReply = (event:Electron.IpcMainEvent, reply:OpenResult & { error?:string }) => {
        // Non-editor files reply from the File Manager tab, which renders in an
        // internal tab-host view owned by the window; resolve it to its owner.
        if (event.sender !== agentWindow.webContents && agentWindowFromSender(event.sender) !== agentWindow) {
          finish(undefined, new Error('Rejected an untrusted file open acknowledgement'));
          return;
        }
        if (reply?.error) {
          finish(undefined, new Error(reply.error));
          return;
        }
        if (reply?.opened !== true) {
          finish(undefined, new Error('Sulla Desktop did not select the requested Files item'));
          return;
        }
        finish(reply);
      };
      const onAbort = () => finish(undefined, new Error('Sulla Files open was aborted before the Desktop Files tab opened'));
      const dispatch = () => {
        if (settled || budget.signal.aborted) return;
        loadListener = undefined;
        try {
          const requestedMode = input.mode ?? 'edit';
          const mode = fileKind === 'file' ? this.openDestinationRouter.resolve(resolvedPath, requestedMode).mode : requestedMode;
          agentWindow.webContents.send('agent-command', { command: 'open-files-item', requestId, fileId, path: resolvedPath, collectionId, kind: fileKind, mode, focus: input.focus !== false, openedBy: this.openerId() });
        } catch (error) {
          finish(undefined, error instanceof Error ? error : new Error(String(error)));
        }
      };

      ipcMain.once(replyChannel, onReply);
      budget.signal.addEventListener('abort', onAbort, { once: true });
      if (budget.signal.aborted) {
        onAbort();
      } else if (agentWindow.webContents.isLoading()) {
        loadListener = dispatch;
        agentWindow.webContents.once('did-finish-load', loadListener);
      } else {
        // Install the unique reply listener before dispatch so synchronous or
        // same-tick renderer acknowledgements cannot beat the subscription.
        dispatch();
      }
    });
  }

  /** Per-task custody id, matching jobId#taskIndex used for agent contracts. */
  private openerId():string {
    const caller = TabCaller.fromToolState(this.state as any);
    if (caller.jobId && Number.isSafeInteger(caller.taskIndex) && caller.taskIndex! >= 0) return `${ caller.jobId }#${ caller.taskIndex }`;
    const thread = caller.executionThreadId || caller.threadId;
    if (!thread || thread === 'default') throw new Error('files/open requires a caller with a job task or thread identity; refusing the shared default identity');
    return thread;
  }

  private isNotFound(error:unknown):boolean {
    return error instanceof Error && /not found/i.test(error.message);
  }

  private explicitToolCallId():string | undefined {
    return typeof this.toolCallId === 'string' && this.toolCallId.trim() ? this.toolCallId.trim() : undefined;
  }
}
