// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Pool } from 'pg';

import { identityParams, identitySql, type RequestIdentity } from '../identityScope.js';

export interface ManagerWorkflowScheduleRecord {
  id: string;
  name: string;
  definition?: { nodes?: unknown[]; [key: string]: unknown } | null;
  owner_issuer: string;
  owner_subject: string;
  authority_id: string | null;
  organization_id: string | null;
}

/** Keeps schedule inventory and durable-slot reads behind the manager repository boundary. */
export class ManagerWorkflowScheduleRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async listProductionWorkflows(identity?: RequestIdentity): Promise<ManagerWorkflowScheduleRecord[]> {
    if (identity) {
      const result = await this.pool.query<ManagerWorkflowScheduleRecord>(
        `SELECT * FROM workflows
          WHERE status='production' AND enabled=TRUE AND location='desktop' AND ${ identitySql }`,
        identityParams(identity),
      );
      return result.rows;
    }

    const result = await this.pool.query<ManagerWorkflowScheduleRecord>(
      `SELECT * FROM workflows
        WHERE status='production' AND enabled=TRUE AND location='desktop'
          AND owner_issuer IS NOT NULL AND owner_subject IS NOT NULL`,
    );
    return result.rows;
  }

  async findTriggerKeyWorkflowId(triggerKey: string): Promise<string | null> {
    const result = await this.pool.query<{ workflow_id: string }>(
      'SELECT workflow_id FROM workflow_executions WHERE trigger_key=$1', [triggerKey],
    );
    return result.rows[0]?.workflow_id ?? null;
  }
}
