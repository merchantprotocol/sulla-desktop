// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RemoteJobMessageRouter } from './RemoteJobExecutor';

/** Uses the existing local job-message queue and wake route for authenticated remote messages. */
export class LocalSendJobMessageRouter implements RemoteJobMessageRouter {
  async route(input: { jobId: string; taskIndex?: number; messageId: string; text: string; fromLabel: string }): Promise<void> {
    const { sendJobMessage } = await import('../../../tools/agents/send_job_message');
    const outcome = await sendJobMessage({
      jobId: input.jobId,
      taskIndex: input.taskIndex,
      message: input.text,
      messageId: input.messageId,
      waitForWake: false,
    });
    if (!outcome.successBoolean) {
      console.warn(`[LocalSendJobMessageRouter] message ${ input.messageId } was not accepted for ${ input.jobId }#${ input.taskIndex ?? 'all' }.`);
    }
  }
}
