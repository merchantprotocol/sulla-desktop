// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SubjectMemoryActor } from '../../app/Repositories/SubjectMemoryRecords';
import { MultiDomainObservationRepositoryError } from '../../database/repositories/MultiDomainObservationErrors';
import { MultiDomainObservationValidationError } from '../../memory/MultiDomainObservationValidator';
import type { ToolResponse } from '../base';

/** Shared response shaping for the domain-memory tools: JSON on success, a plain reason on refusal. */
export class DomainMemoryToolResponder {
  writer(context: { agent_id?: string; job_id?: string; thread_id?: string; sub?: string } | undefined, threadId?: string): string {
    return SubjectMemoryActor.describe(context, threadId);
  }

  ok(value: unknown): ToolResponse {
    return { successBoolean: true, responseString: JSON.stringify(value, null, 2) };
  }

  async run(action: string, work: () => Promise<unknown>): Promise<ToolResponse> {
    try {
      return this.ok(await work());
    } catch (err: any) {
      if (err instanceof MultiDomainObservationValidationError) {
        return { successBoolean: false, responseString: `Invalid ${ action } request (${ err.code }): ${ err.message }` };
      }
      if (err instanceof MultiDomainObservationRepositoryError) {
        const retry = err.retryable ? ' Retry after searching again.' : '';
        return { successBoolean: false, responseString: `Could not ${ action } (${ err.code }): ${ err.message }${ retry }` };
      }
      return { successBoolean: false, responseString: `Failed to ${ action }: ${ err?.message ?? String(err) }` };
    }
  }
}
