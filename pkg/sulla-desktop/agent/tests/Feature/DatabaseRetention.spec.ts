// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestDatabase } from '../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('database retention with real Postgres', () => {
  const database = new TestDatabase();
  let postgres: typeof import('../../database/PostgresClient').postgresClient;
  let checkpoints: typeof import('../../database/models/WorkflowCheckpointModel').WorkflowCheckpointModel;

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    postgres = (await import('../../database/PostgresClient')).postgresClient;
    await postgres.initialize();
    await postgres.query(`SET search_path TO "${ database.schema }", public`);
    checkpoints = (await import('../../database/models/WorkflowCheckpointModel')).WorkflowCheckpointModel;
  }, 60_000);

  afterAll(async() => database.dispose());

  // Story: Active workflow retention deletes checkpoints on successful completion and expires failed runs after 30 days
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC2)
  // Catches: removing SubjectMemorySentModel breaking workflow checkpoint retention semantics
  it('deletes checkpoints on successful completion and expires failed runs at 30 days only', async() => {
    // risk: resumability/data retention — successful state is discarded, failed state remains until its own 30-day age.
    const prefix = `retention-${ randomUUID() }`;
    const rows = [
      { id: `${prefix}-success`, status: 'running', age: 1 },
      { id: `${prefix}-failed-29`, status: 'failed', age: 29 },
      { id: `${prefix}-failed-31`, status: 'failed', age: 31 },
      { id: `${prefix}-running`, status: 'running', age: 31 },
      { id: `${prefix}-suspended`, status: 'suspended', age: 31 },
    ];
    for (const row of rows) {
      await database.query(`INSERT INTO workflow_executions (execution_id,workflow_id,workflow_name,workflow_slug,status,started_at,completed_at,updated_at)
        VALUES ($1,'retention-test','Retention test','retention-test',$2::text,NOW()-INTERVAL '40 days',
          CASE WHEN $2::text='failed' THEN NOW()-($3::int * INTERVAL '1 day') END,NOW()-INTERVAL '40 days')`, [row.id,row.status,row.age]);
      await database.query(`INSERT INTO workflow_checkpoints (execution_id,workflow_id,workflow_name,node_id,node_label,node_subtype,sequence,playbook_state,created_at)
        VALUES ($1,'retention-test','Retention test','node','Node','test',1,'{}'::jsonb,NOW()-($2::int * INTERVAL '1 day'))`, [row.id,row.age]);
    }
    const { WorkflowExecutionModel } = await import('../../database/models/WorkflowExecutionModel');
    await WorkflowExecutionModel.markCompleted(`${prefix}-success`);
    await checkpoints.deleteExpiredBatch();
    const remaining = await database.query<{ execution_id: string }>(`SELECT execution_id FROM workflow_checkpoints WHERE execution_id LIKE $1 ORDER BY execution_id`, [`${prefix}-%`]);
    expect(remaining.map(row => row.execution_id)).toEqual([`${prefix}-failed-29`,`${prefix}-running`,`${prefix}-suspended`]);
    await database.query('DELETE FROM workflow_checkpoints WHERE execution_id LIKE $1', [`${prefix}-%`]);
    await database.query('DELETE FROM workflow_executions WHERE execution_id LIKE $1', [`${prefix}-%`]);
  });

  // Story: DatabaseRetentionService drains more than one 250-row workflow_checkpoints batch in a single retention pass
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC2)
  // Catches: drainBatches stopping after a single 250-row batch or failing after SubjectMemorySentModel removal
  it('drains more than one workflow_checkpoints batch in a single retention pass', async() => {
    // risk: storage growth — the hourly pass must drain across multiple 250-row pages without removing unexpired rows.
    const executionId = `retention-batch-${ randomUUID() }`;
    try {
      await database.query(`INSERT INTO workflow_executions (execution_id,workflow_id,workflow_name,workflow_slug,status,started_at,completed_at,updated_at)
        VALUES ($1,'retention-test','Retention test','retention-test','failed',NOW()-INTERVAL '40 days',NOW()-INTERVAL '31 days',NOW()-INTERVAL '40 days')`, [executionId]);
      await database.query(`INSERT INTO workflow_checkpoints (execution_id,workflow_id,workflow_name,node_id,node_label,node_subtype,sequence,playbook_state,created_at)
        SELECT $1,'retention-test','Retention test','node-' || n,'Node','test',n,'{}'::jsonb,NOW()-INTERVAL '31 days'
        FROM generate_series(1, 300) n`, [executionId]);
      await database.query(`INSERT INTO workflow_checkpoints (execution_id,workflow_id,workflow_name,node_id,node_label,node_subtype,sequence,playbook_state,created_at)
        VALUES ($1,'retention-test','Retention test','node-recent','Node','test',301,'{}'::jsonb,NOW()-INTERVAL '10 days')`, [executionId]);

      const { DatabaseRetentionService } = await import('../../services/DatabaseRetentionService');
      await (new DatabaseRetentionService() as any).runOnce();

      const remaining = await database.query<{ node_id: string }>('SELECT node_id FROM workflow_checkpoints WHERE execution_id=$1 ORDER BY sequence', [executionId]);
      expect(remaining).toEqual([{ node_id: 'node-recent' }]);
    } finally {
      await database.query('DELETE FROM workflow_checkpoints WHERE execution_id=$1', [executionId]);
      await database.query('DELETE FROM workflow_executions WHERE execution_id=$1', [executionId]);
    }
  });
});
