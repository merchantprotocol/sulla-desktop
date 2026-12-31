// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PostgresClient } from '../../database/PostgresClient';
import { postgresClient } from '../../database/PostgresClient';

export interface RemoteJobInboxInput { envelopeId: string; peerDeviceId: string; peerEpoch: string; peerKeyFingerprint: string; peerPairedAt: number; sequence: number; type: string; body: unknown; receivedAt: number }
export interface RemoteJobInboxRecord { envelopeId: string; peerDeviceId: string; peerEpoch: string | null; peerKeyFingerprint: string | null; peerPairedAt: number | null; sequence: number; type: string; body: unknown; receivedAt: string; attempts: number; error?: string | null }
interface InboxRow { envelope_id: string; peer_device_id: string; peer_epoch: string | null; peer_key_fingerprint: string | null; peer_paired_at: string | number | null; sequence_no: string | number; type: string; body: unknown; received_at: Date | string; attempts: number; error: string | null }
type InboxClient = Pick<PostgresClient, 'query'>;

/** Durable, idempotent staging area for jobs-channel envelopes. */
export class RemoteJobInboxRepository {
  constructor(private readonly client: InboxClient = postgresClient) {}

  async insert(input: RemoteJobInboxInput): Promise<boolean> {
    const inserted = await this.client.query<{ envelope_id: string }>(`
      INSERT INTO remote_job_inbox (envelope_id, peer_device_id, peer_epoch, peer_key_fingerprint, peer_paired_at, sequence_no, type, body, received_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,to_timestamp($9 / 1000.0))
      ON CONFLICT (envelope_id) DO NOTHING RETURNING envelope_id
    `, [input.envelopeId, input.peerDeviceId, input.peerEpoch, input.peerKeyFingerprint, input.peerPairedAt, input.sequence, input.type, JSON.stringify(input.body), input.receivedAt]);
    return inserted.length > 0;
  }

  /** The first unprocessed envelope from each peer, so one bad peer cannot block others. */
  async nextPerPeer(urgent: boolean, excludedPeers: readonly string[] = []): Promise<RemoteJobInboxRecord[]> {
    const rows = await this.client.query<InboxRow>(`
      SELECT envelope_id, peer_device_id, peer_epoch, peer_key_fingerprint, peer_paired_at, sequence_no, type, body, received_at, attempts, error
      FROM (
        SELECT inbox.*, row_number() OVER (PARTITION BY peer_device_id ORDER BY sequence_no, received_at, envelope_id) AS peer_order
        FROM remote_job_inbox inbox
        WHERE processed_at IS NULL AND (type IN ('job.stop','job.stopped')) = $1
          AND NOT (peer_device_id = ANY($2::text[]))
      ) pending
      WHERE peer_order = 1
      ORDER BY peer_device_id
    `, [urgent, [...excludedPeers]]);
    return rows.map(row => this.toRecord(row));
  }

  async markProcessed(envelopeId: string): Promise<void> {
    await this.client.query('UPDATE remote_job_inbox SET processed_at = now(), error = NULL WHERE envelope_id = $1 AND processed_at IS NULL', [envelopeId]);
  }

  async findResultParts(peerDeviceId: string, peerEpoch: string, peerKeyFingerprint: string, peerPairedAt: number, remoteJobId: string, taskIndex: number, resultHash?: string): Promise<RemoteJobInboxRecord[]> {
    const rows = await this.client.query<InboxRow>(`
      SELECT envelope_id, peer_device_id, peer_epoch, peer_key_fingerprint, peer_paired_at, sequence_no, type, body, received_at, attempts, error
      FROM remote_job_inbox
      WHERE peer_device_id = $1 AND type = 'job.result' AND processed_at IS NULL
        AND peer_epoch = $2 AND peer_key_fingerprint = $3 AND peer_paired_at = $4
        AND body->>'remoteJobId' = $5 AND (body->>'taskIndex')::integer = $6
        AND ($7::text IS NULL OR body->>'resultHash' = $7)
      ORDER BY (body->'part'->>'index')::integer, sequence_no
    `, [peerDeviceId, peerEpoch, peerKeyFingerprint, peerPairedAt, remoteJobId, taskIndex, resultHash ?? null]);
    return rows.map(row => this.toRecord(row));
  }

  async markProcessedMany(envelopeIds: readonly string[]): Promise<void> {
    if (!envelopeIds.length) return;
    await this.client.query('UPDATE remote_job_inbox SET processed_at = now(), error = NULL WHERE envelope_id = ANY($1::text[]) AND processed_at IS NULL', [[...envelopeIds]]);
  }

  async markFailedMany(envelopeIds: readonly string[], error: string): Promise<RemoteJobInboxRecord[]> {
    if (!envelopeIds.length) return [];
    const rows = await this.client.query<InboxRow>(`
      UPDATE remote_job_inbox
         SET attempts = LEAST(attempts + 1, 5), error = $2
       WHERE envelope_id = ANY($1::text[]) AND processed_at IS NULL
       RETURNING envelope_id, peer_device_id, peer_epoch, peer_key_fingerprint, peer_paired_at, sequence_no, type, body, received_at, attempts, error
    `, [[...envelopeIds], error.slice(0, 2_000)]);
    return rows.filter(row => row.attempts >= 5).map(row => this.toRecord(row));
  }

  async markDeadLetterProcessed(envelopeIds: readonly string[], error: string): Promise<void> {
    if (!envelopeIds.length) return;
    await this.client.query('UPDATE remote_job_inbox SET processed_at = now(), error = $2 WHERE envelope_id = ANY($1::text[]) AND processed_at IS NULL', [[...envelopeIds], error.slice(0, 2_000)]);
  }

  async markFailed(envelopeId: string, error: string): Promise<void> {
    await this.client.query('UPDATE remote_job_inbox SET attempts = LEAST(attempts + 1, 5), error = $2 WHERE envelope_id = $1 AND processed_at IS NULL', [envelopeId, error.slice(0, 2_000)]);
  }

  private toRecord(row: InboxRow): RemoteJobInboxRecord {
    let body = row.body;
    if (typeof body === 'string') body = JSON.parse(body) as unknown;
    return { envelopeId: row.envelope_id, peerDeviceId: row.peer_device_id, peerEpoch: row.peer_epoch,
      peerKeyFingerprint: row.peer_key_fingerprint, peerPairedAt: row.peer_paired_at === null ? null : Number(row.peer_paired_at),
      sequence: Number(row.sequence_no), type: row.type, body, receivedAt: new Date(row.received_at).toISOString(), attempts: row.attempts, error: row.error };
  }
}
