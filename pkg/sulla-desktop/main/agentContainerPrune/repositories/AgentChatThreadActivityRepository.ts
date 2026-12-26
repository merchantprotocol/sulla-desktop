// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';

/** Durable "is this chat thread still doing work" signal used before its exited container is removed. */
export interface AgentChatThreadActivityPort {
  /** True when the thread owns a delegated job that is not terminal yet (its result will wake the chat). */
  hasActiveChildJob(threadId: string): Promise<boolean>;
}

/**
 * Reads agent_jobs.parent_thread_id (indexed) for one chat thread. Dismissed jobs still count: a
 * dismissed job that is still running can deliver into the thread. A query failure throws, and the
 * caller keeps the container.
 */
export class AgentChatThreadActivityRepository implements AgentChatThreadActivityPort {
  private static readonly TERMINAL_JOB_STATUSES = ['completed', 'failed', 'stopped', 'cancelled', 'canceled'];

  constructor(private readonly connection: Pick<DesktopPostgresConnection, 'select'>) {}

  async hasActiveChildJob(threadId: string): Promise<boolean> {
    const rows = await this.connection.select<{ job_id: string }>(
      'SELECT job_id FROM agent_jobs WHERE parent_thread_id = $1 AND NOT (status = ANY($2::text[])) LIMIT 1',
      [threadId, AgentChatThreadActivityRepository.TERMINAL_JOB_STATUSES as unknown as string],
    );

    return rows.length > 0;
  }
}
