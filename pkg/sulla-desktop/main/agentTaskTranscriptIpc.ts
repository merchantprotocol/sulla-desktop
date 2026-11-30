// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskTranscriptPage } from './AgentTaskTranscriptReader';
import type { AgentTaskTranscriptPageRequest, AgentTaskTranscriptPayloadRequest } from './AgentTaskTranscriptTypes';
import type { IpcController, IpcRegistrar } from './ipc/IpcController';

export interface AgentTaskTranscriptReaderPort {
  page(request: AgentTaskTranscriptPageRequest): Promise<AgentTaskTranscriptPage>;
  payload(request: AgentTaskTranscriptPayloadRequest): Promise<{ args: string; result: string }>;
}

export interface AgentTaskTranscriptAccess {
  isAppWindow(sender: Electron.WebContents): boolean;
}

/** agents:task-transcript:* — status-independent, read-only transcript access for sub-agent tasks. */
export class AgentTaskTranscriptIpcController implements IpcController {
  constructor(private readonly ipc: IpcRegistrar, private readonly reader: AgentTaskTranscriptReaderPort, private readonly access: AgentTaskTranscriptAccess) {}

  register(): void {
    this.ipc.handle('agents:task-transcript', async(event, input: AgentTaskTranscriptPageRequest) => {
      this.trusted(event);
      const identity = this.identity(input, 'Invalid sub-agent task identity.');
      return this.reader.page({ ...identity, before: typeof input.before === 'string' ? input.before : undefined, limit: typeof input.limit === 'number' ? input.limit : undefined });
    });

    this.ipc.handle('agents:task-transcript-payload', async(event, input: AgentTaskTranscriptPayloadRequest) => {
      this.trusted(event);
      if (typeof input?.entryId !== 'string') throw new Error('Invalid sub-agent transcript payload identity.');
      const identity = this.identity(input, 'Invalid sub-agent transcript payload identity.');
      return this.reader.payload({ ...identity, entryId: input.entryId });
    });
  }

  /** jobId + taskIndex (optionally with threadId as the pruned-job fallback), or threadId alone. */
  private identity(input: { jobId?: unknown; taskIndex?: unknown; threadId?: unknown } | undefined, message: string): { jobId?: string; taskIndex?: number; threadId?: string } {
    const threadId = typeof input?.threadId === 'string' ? input.threadId : undefined;
    if (input?.threadId !== undefined && threadId === undefined) throw new Error(message);
    if (typeof input?.jobId === 'string' && typeof input.taskIndex === 'number') {
      return threadId === undefined ? { jobId: input.jobId, taskIndex: input.taskIndex } : { jobId: input.jobId, taskIndex: input.taskIndex, threadId };
    }
    if (threadId !== undefined && input?.jobId === undefined && input?.taskIndex === undefined) return { threadId };
    throw new Error(message);
  }

  private trusted(event: Electron.IpcMainInvokeEvent): void {
    if (!event?.sender || !this.access.isAppWindow(event.sender) || event.senderFrame !== event.sender.mainFrame ||
        !/^(file:|app:)/.test(event.senderFrame?.url || '')) {
      throw new Error('Only the Desktop application can read sub-agent transcripts.');
    }
  }
}
