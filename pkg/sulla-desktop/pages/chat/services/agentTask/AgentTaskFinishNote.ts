// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskTranscriptTask } from './AgentTaskTranscriptTypes';

/** The one line a finished sub-agent's tab shows in place of its composer. */
export class AgentTaskFinishNote {
  constructor(private readonly formatTime: (at: Date) => string = at => at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) {}

  format(task: Pick<AgentTaskTranscriptTask, 'status' | 'finishedAt'>): string {
    const status = task.status || 'unknown';
    const at = task.finishedAt ? new Date(task.finishedAt) : null;
    return at && Number.isFinite(at.getTime())
      ? `This agent finished ${ status } at ${ this.formatTime(at) }`
      : `This agent finished ${ status }`;
  }
}
