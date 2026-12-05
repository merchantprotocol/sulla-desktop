// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ScheduledWorkflowRunDispatcher } from './ScheduledWorkflowRunDispatcher.js';
import type {
  ManagerWorkflowRunAdmissionRepository,
  ManagerWorkflowRunAdmissionRepositoryInput,
} from './Repositories/ManagerWorkflowRunAdmissionRepository.js';

export interface ManagerWorkflowRunResult {
  executionId: string;
  runnerId: string;
  deduplicated?: boolean;
}

/** Composes durable admission with the manager's event-before-launch dispatcher. */
export class ManagerWorkflowRunService {
  constructor(
    private readonly admission: Pick<ManagerWorkflowRunAdmissionRepository, 'admit'>,
    private readonly dispatcher: ScheduledWorkflowRunDispatcher,
  ) {}

  async start(input: ManagerWorkflowRunAdmissionRepositoryInput): Promise<ManagerWorkflowRunResult> {
    const admission = await this.admission.admit(input);
    if (!admission.admitted) {
      return {
        executionId: admission.executionId,
        runnerId: admission.runnerId ?? '',
        deduplicated: true,
      };
    }

    return this.dispatcher.dispatch(input.executionId, input.workflowId, input.workflowName);
  }
}
