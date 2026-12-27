// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { hostname } from 'node:os';

import { BaseTool, type ToolResponse } from '../base';
import { PlaybookPublisher } from './playbook/PlaybookPublisher';

import type { FilesCallerContext } from '../../files/containerClient';
import type { ToolResult } from '../../types';

/**
 * chat/publish_playbook: thin tool adapter that delegates rendering,
 * DOMPurify verification, human-edit protection, Sulla Files writing, chat pane
 * display, and sidebar artifact fallback to PlaybookPublisher.
 */
export class PublishPlaybookWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly publisher = new PlaybookPublisher()) {
    super();
  }

  override async call(rawInput: unknown): Promise<ToolResult> {
    try {
      return await super.call(rawInput);
    } catch (error) {
      return {
        toolName: this.name,
        success:  false,
        error:    error instanceof Error ? error.message : String(error),
      };
    }
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    const metadata = (this.state?.metadata ?? {}) as Record<string, any>;
    const threadId = String(metadata.threadId ?? '').trim();
    const executionThreadId = this.executionContext?.thread_id;

    const result = await this.publisher.publish(input, {
      threadId,
      executionThreadId,
      toolCallId:   this.stableToolCallId(),
      filesContext: this.buildFilesContext(metadata),
    });

    return {
      successBoolean: true,
      responseString: result.summaryText,
    };
  }

  private buildFilesContext(metadata: Record<string, any>): FilesCallerContext {
    if (this.executionContext) return this.executionContext;
    const userId = metadata.userId ?? metadata.ownerUserId;
    return {
      sub:       userId ? String(userId) : undefined,
      org_id:    metadata.orgId,
      agent_id:  metadata.agentId,
      job_id:    metadata.jobId,
      thread_id: metadata.threadId,
      device_id: metadata.deviceId ?? hostname(),
    };
  }
}
