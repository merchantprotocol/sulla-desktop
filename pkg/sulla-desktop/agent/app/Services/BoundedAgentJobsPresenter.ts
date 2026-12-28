// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BoundedJsonOutput } from '../Formatters/BoundedJsonOutput';
import type { FleetJobView } from './AgentFleetTypes';

export interface BoundedAgentJobsInput {
  jobId?: string;
  /** Response byte budget (default 256 KiB, clamped to 16–768 KiB). */
  maxBytes?: number;
  /** Decimal offset into the list/tree from a prior page's nextCursor. */
  cursor?: string | number;
  /** JSON Pointer into the job detail (by-id) to read one field in full, e.g. `/tasks/0/result`. */
  fieldPath?: string;
  fieldOffset?: number;
}

/**
 * Shapes check_agent_jobs responses so none can exceed the relay's 1 MiB per-result cap:
 * list mode caps every string field and pages jobs; by-id detail shrinks oversized fields
 * (results, completions, check-ins, errors) with markers naming the exact fieldPath to read;
 * fieldPath reads return a field's full value in byte windows.
 */
export class BoundedAgentJobsPresenter {
  /** List mode stays compact: long fields belong in the by-id read. */
  static readonly LIST_FIELD_BYTES = 2 * 1024;
  /** Detail mode starts here and halves only when the job still does not fit. */
  static readonly DETAIL_FIELD_BYTES = 64 * 1024;
  private static readonly PAGE_RESERVE_BYTES = 8 * 1024;

  constructor(private readonly output: BoundedJsonOutput = new BoundedJsonOutput()) {}

  budget(input: BoundedAgentJobsInput): number {
    return this.output.budget(input.maxBytes);
  }

  serialize(value: unknown): string {
    return this.output.serialize(value);
  }

  /** By-id detail, or one field of it when `fieldPath` is given. */
  detail(job: FleetJobView, input: BoundedAgentJobsInput): Record<string, unknown> {
    const maxBytes = this.budget(input);
    if (input.fieldPath !== undefined) {
      return { jobId: job.jobId, maxBytes, ...this.output.slice(job, input.fieldPath, input.fieldOffset, maxBytes) };
    }
    const fitted = this.output.fit(
      job,
      maxBytes - BoundedAgentJobsPresenter.PAGE_RESERVE_BYTES,
      path => this.fieldHint(job.jobId, path),
      BoundedAgentJobsPresenter.DETAIL_FIELD_BYTES,
    );
    if (fitted.truncated.length === 0) return fitted.value;
    return this.output.attachSummary({ ...fitted.value, maxBytes }, fitted.truncated, maxBytes);
  }

  /** One page of the job list, every string field capped at LIST_FIELD_BYTES. */
  list(jobs: FleetJobView[], input: BoundedAgentJobsInput): Record<string, unknown> {
    const maxBytes = this.budget(input);
    const offset = this.offset(input.cursor, jobs.length);
    const remaining = jobs.slice(offset);
    const packed = this.output.pack(
      remaining,
      maxBytes - BoundedAgentJobsPresenter.PAGE_RESERVE_BYTES,
      (index, path) => this.fieldHint(remaining[index].jobId, path),
      index => `/jobs/${ index }`,
      BoundedAgentJobsPresenter.LIST_FIELD_BYTES,
    );
    return this.output.attachSummary({
      count: packed.count,
      jobs: packed.items,
      ...this.paging(offset, packed.count, jobs.length, maxBytes),
    }, packed.truncated, maxBytes);
  }

  /** One page of tree lines (each line is already bounded by the tree formatter). */
  tree(tree: { count: number; tasks: unknown[] }, input: BoundedAgentJobsInput): Record<string, unknown> {
    const maxBytes = this.budget(input);
    const offset = this.offset(input.cursor, tree.tasks.length);
    const remaining = tree.tasks.slice(offset);
    const packed = this.output.pack(
      remaining,
      maxBytes - BoundedAgentJobsPresenter.PAGE_RESERVE_BYTES,
      () => 'use check_agent_jobs {"jobId":"<job>"} for full task detail',
      index => `/tasks/${ index }`,
    );
    return { ...tree, count: packed.count, tasks: packed.items, ...this.paging(offset, packed.count, tree.tasks.length, maxBytes) };
  }

  private paging(offset: number, count: number, total: number, maxBytes: number): Record<string, unknown> {
    const next = offset + count;
    const hasMore = next < total;
    return { total, offset, hasMore, nextCursor: hasMore ? String(next) : null, maxBytes };
  }

  private offset(cursor: unknown, total: number): number {
    if (cursor === undefined || cursor === null || cursor === '') return 0;
    const value = Number(cursor);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('cursor must be the nextCursor value from a prior check_agent_jobs page.');
    return Math.min(value, total);
  }

  private fieldHint(jobId: string, path: string): string {
    return `read in full with check_agent_jobs ${ JSON.stringify({ jobId, fieldPath: path }) }`;
  }
}
