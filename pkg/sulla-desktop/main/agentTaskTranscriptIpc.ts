// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskTranscriptPage } from './AgentTaskTranscriptReader';
import type { AgentTaskTranscriptPageRequest, AgentTaskTranscriptPayloadRequest } from './AgentTaskTranscriptTypes';
import type { IpcController, IpcRegistrar } from './ipc/IpcController';

export interface AgentTaskTranscriptReaderPort {
  page(request: AgentTaskTranscriptPageRequest): Promise<AgentTaskTranscriptPage>;
  page(jobId: string, taskIndex: number, before?: string, limit?: number): Promise<AgentTaskTranscriptPage>;
  payload(request: AgentTaskTranscriptPayloadRequest): Promise<{ args: string; result: string }>;
  payload(jobId: string, taskIndex: number, entryId: string): Promise<{ args: string; result: string }>;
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
      const jobId = input?.jobId;
      const taskIndex = input?.taskIndex;
      if (typeof jobId === 'string' && typeof taskIndex === 'number') return this.reader.page(jobId, taskIndex, input.before, input.limit);
      if (typeof input?.threadId === 'string' && jobId === undefined && taskIndex === undefined) return this.reader.page(input);
      throw new Error('Invalid sub-agent task identity.');
    });

    this.ipc.handle('agents:task-transcript-payload', async(event, input: AgentTaskTranscriptPayloadRequest) => {
      this.trusted(event);
      const jobId = input?.jobId;
      const taskIndex = input?.taskIndex;
      const entryId = input?.entryId;
      if (typeof entryId !== 'string') throw new Error('Invalid sub-agent transcript payload identity.');
      if (typeof jobId === 'string' && typeof taskIndex === 'number') return this.reader.payload(jobId, taskIndex, entryId);
      if (typeof input?.threadId === 'string' && jobId === undefined && taskIndex === undefined) return this.reader.payload(input);
      throw new Error('Invalid sub-agent transcript payload identity.');
    });
  }

  private trusted(event: Electron.IpcMainInvokeEvent): void {
    if (!event?.sender || !this.access.isAppWindow(event.sender) || event.senderFrame !== event.sender.mainFrame ||
        !/^(file:|app:)/.test(event.senderFrame?.url || '')) {
      throw new Error('Only the Desktop application can read sub-agent transcripts.');
    }
  }
}
