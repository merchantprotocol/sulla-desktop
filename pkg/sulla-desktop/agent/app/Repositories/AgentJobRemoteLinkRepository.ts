// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PostgresClient } from '../../database/PostgresClient';
import { postgresClient } from '../../database/PostgresClient';

export type RemoteJobRole = 'mirror' | 'executor';
export type RemoteJobLinkState = 'direct' | 'cloud' | 'down';
export interface AgentJobRemoteLink {
  localJobId: string; localTaskIndex: number; role: RemoteJobRole; peerDeviceId: string; peerDeviceName: string;
  remoteJobId: string | null; remoteTaskIndex: number | null; requestId: string; parentThreadId: string;
  requestFingerprint: string | null; peerEpoch: string | null; peerKeyFingerprint: string | null; peerPairedAt: number | null;
  linkState: RemoteJobLinkState; lastCheckinAt: string | null; stopId: string | null; stopSentAt: string | null;
  stopReceipt: { durationMs: number; partial: boolean } | null; createdAt: string; updatedAt: string;
}
export interface AgentJobRemoteLinkInput {
  localJobId: string; localTaskIndex: number; role: RemoteJobRole; peerDeviceId: string; peerDeviceName: string;
  requestId: string; parentThreadId: string; requestFingerprint?: string; peerEpoch?: string; peerKeyFingerprint?: string; peerPairedAt?: number;
  remoteJobId?: string; remoteTaskIndex?: number; linkState?: RemoteJobLinkState;
}
interface LinkRow {
  local_job_id: string; local_task_index: number; role: RemoteJobRole; peer_device_id: string; peer_device_name: string;
  remote_job_id: string | null; remote_task_index: number | null; request_id: string; parent_thread_id: string;
  request_fingerprint: string | null; peer_epoch: string | null; peer_key_fingerprint: string | null; peer_paired_at: Date | string | number | null;
  link_state: RemoteJobLinkState; last_checkin_at: Date | string | null; stop_id: string | null; stop_sent_at: Date | string | null;
  stop_receipt: AgentJobRemoteLink['stopReceipt'] | string | null; created_at: Date | string; updated_at: Date | string;
}
type LinkClient = Pick<PostgresClient, 'query'>;

/** Persistence boundary for the cross-device half of a job task. */
export class AgentJobRemoteLinkRepository {
  constructor(private readonly client: LinkClient = postgresClient) {}

  async create(input: AgentJobRemoteLinkInput): Promise<AgentJobRemoteLink> {
    const rows = await this.client.query<LinkRow>(`
      INSERT INTO agent_job_remote_links (
        local_job_id, local_task_index, role, peer_device_id, peer_device_name, remote_job_id,
        remote_task_index, request_id, parent_thread_id, link_state,
        request_fingerprint, peer_epoch, peer_key_fingerprint, peer_paired_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (local_job_id, local_task_index) DO UPDATE SET
        peer_device_name = EXCLUDED.peer_device_name, remote_job_id = COALESCE(agent_job_remote_links.remote_job_id, EXCLUDED.remote_job_id),
        remote_task_index = COALESCE(agent_job_remote_links.remote_task_index, EXCLUDED.remote_task_index),
        request_fingerprint = COALESCE(agent_job_remote_links.request_fingerprint, EXCLUDED.request_fingerprint),
        peer_epoch = COALESCE(agent_job_remote_links.peer_epoch, EXCLUDED.peer_epoch),
        peer_key_fingerprint = COALESCE(agent_job_remote_links.peer_key_fingerprint, EXCLUDED.peer_key_fingerprint),
        peer_paired_at = COALESCE(agent_job_remote_links.peer_paired_at, EXCLUDED.peer_paired_at), updated_at = now()
      RETURNING *
    `, [input.localJobId, input.localTaskIndex, input.role, input.peerDeviceId, input.peerDeviceName,
      input.remoteJobId ?? null, input.remoteTaskIndex ?? null, input.requestId, input.parentThreadId, input.linkState ?? 'down',
      input.requestFingerprint ?? null, input.peerEpoch ?? null, input.peerKeyFingerprint ?? null, input.peerPairedAt ?? null]);
    return this.toRecord(rows[0]);
  }

  async findByLocalTask(localJobId: string, localTaskIndex: number): Promise<AgentJobRemoteLink | undefined> {
    const rows = await this.client.query<LinkRow>('SELECT * FROM agent_job_remote_links WHERE local_job_id = $1 AND local_task_index = $2', [localJobId, localTaskIndex]);
    return rows[0] ? this.toRecord(rows[0]) : undefined;
  }

  async findByRequest(peerDeviceId: string, requestId: string): Promise<AgentJobRemoteLink | undefined> {
    const rows = await this.client.query<LinkRow>('SELECT * FROM agent_job_remote_links WHERE peer_device_id = $1 AND request_id = $2', [peerDeviceId, requestId]);
    return rows[0] ? this.toRecord(rows[0]) : undefined;
  }

  async findByRemoteJob(peerDeviceId: string, remoteJobId: string): Promise<AgentJobRemoteLink | undefined> {
    const rows = await this.client.query<LinkRow>('SELECT * FROM agent_job_remote_links WHERE peer_device_id = $1 AND remote_job_id = $2 ORDER BY created_at LIMIT 1', [peerDeviceId, remoteJobId]);
    return rows[0] ? this.toRecord(rows[0]) : undefined;
  }

  async setAccepted(localJobId: string, localTaskIndex: number, remoteJobId: string, remoteTaskIndex: number): Promise<void> {
    await this.client.query(`UPDATE agent_job_remote_links SET remote_job_id = COALESCE(remote_job_id,$3), remote_task_index = COALESCE(remote_task_index,$4), updated_at = now() WHERE local_job_id = $1 AND local_task_index = $2`, [localJobId, localTaskIndex, remoteJobId, remoteTaskIndex]);
  }

  /** Bind a parent mirror to the authenticated epoch of its first executor response. */
  async bindPeerEpoch(localJobId: string, localTaskIndex: number, peerEpoch: string): Promise<boolean> {
    const rows = await this.client.query<{ peer_epoch: string }>(`
      UPDATE agent_job_remote_links
         SET peer_epoch = COALESCE(peer_epoch, $3), updated_at = now()
       WHERE local_job_id = $1 AND local_task_index = $2
         AND (peer_epoch IS NULL OR peer_epoch = $3)
      RETURNING peer_epoch
    `, [localJobId, localTaskIndex, peerEpoch]);
    return rows.length > 0;
  }

  async setLinkState(peerDeviceId: string, state: RemoteJobLinkState): Promise<void> {
    await this.client.query('UPDATE agent_job_remote_links SET link_state = $2, updated_at = now() WHERE peer_device_id = $1', [peerDeviceId, state]);
  }

  async recordCheckin(localJobId: string, localTaskIndex: number, at: string): Promise<void> {
    await this.client.query('UPDATE agent_job_remote_links SET last_checkin_at = $3::timestamptz, updated_at = now() WHERE local_job_id = $1 AND local_task_index = $2', [localJobId, localTaskIndex, at]);
  }

  async recordStopSent(localJobId: string, localTaskIndex: number, stopId: string, sentAt: string): Promise<void> {
    await this.client.query(`UPDATE agent_job_remote_links SET stop_id = $3, stop_sent_at = $4::timestamptz, stop_receipt = NULL, updated_at = now() WHERE local_job_id = $1 AND local_task_index = $2`, [localJobId, localTaskIndex, stopId, sentAt]);
  }

  async recordStopReceipt(peerDeviceId: string, remoteJobId: string | undefined, stopId: string, receipt: { durationMs: number; partial: boolean }): Promise<void> {
    await this.client.query(`UPDATE agent_job_remote_links SET stop_receipt = $4::jsonb, updated_at = now() WHERE peer_device_id = $1 AND stop_id = $2 AND ($3::text IS NULL OR remote_job_id = $3)`, [peerDeviceId, stopId, remoteJobId ?? null, JSON.stringify(receipt)]);
  }

  async listForPeer(peerDeviceId: string): Promise<AgentJobRemoteLink[]> {
    const rows = await this.client.query<LinkRow>('SELECT * FROM agent_job_remote_links WHERE peer_device_id = $1 ORDER BY created_at, local_job_id, local_task_index', [peerDeviceId]);
    return rows.map(row => this.toRecord(row));
  }

  async listForJobs(jobIds: readonly string[]): Promise<AgentJobRemoteLink[]> {
    if (!jobIds.length) return [];
    const rows = await this.client.query<LinkRow>('SELECT * FROM agent_job_remote_links WHERE local_job_id = ANY($1::text[]) ORDER BY local_job_id, local_task_index', [[...jobIds]]);
    return rows.map(row => this.toRecord(row));
  }

  async findUnacceptedMirrors(): Promise<AgentJobRemoteLink[]> {
    const rows = await this.client.query<LinkRow>(`SELECT * FROM agent_job_remote_links WHERE role = 'mirror' AND remote_job_id IS NULL ORDER BY created_at`);
    return rows.map(row => this.toRecord(row));
  }

  async listMirrors(): Promise<AgentJobRemoteLink[]> {
    const rows = await this.client.query<LinkRow>(`SELECT * FROM agent_job_remote_links WHERE role = 'mirror' ORDER BY created_at`);
    return rows.map(row => this.toRecord(row));
  }

  private toRecord(row: LinkRow): AgentJobRemoteLink {
    const parseReceipt = (value: LinkRow['stop_receipt']): AgentJobRemoteLink['stopReceipt'] => {
      if (!value) return null;
      return typeof value === 'string' ? JSON.parse(value) as AgentJobRemoteLink['stopReceipt'] : value;
    };
    return {
      localJobId: row.local_job_id, localTaskIndex: row.local_task_index, role: row.role, peerDeviceId: row.peer_device_id,
      peerDeviceName: row.peer_device_name, remoteJobId: row.remote_job_id, remoteTaskIndex: row.remote_task_index,
      requestId: row.request_id, parentThreadId: row.parent_thread_id, linkState: row.link_state,
      requestFingerprint: row.request_fingerprint, peerEpoch: row.peer_epoch, peerKeyFingerprint: row.peer_key_fingerprint,
      peerPairedAt: row.peer_paired_at === null ? null : Number(row.peer_paired_at),
      lastCheckinAt: row.last_checkin_at ? new Date(row.last_checkin_at).toISOString() : null,
      stopId: row.stop_id, stopSentAt: row.stop_sent_at ? new Date(row.stop_sent_at).toISOString() : null,
      stopReceipt: parseReceipt(row.stop_receipt), createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}

export type AgentJobRemoteLinkStore = Pick<AgentJobRemoteLinkRepository,
  'create' | 'findByLocalTask' | 'findByRequest' | 'findByRemoteJob' | 'setAccepted' | 'setLinkState'
  | 'bindPeerEpoch' | 'recordCheckin' | 'recordStopSent' | 'recordStopReceipt' | 'listForPeer' | 'listForJobs' | 'findUnacceptedMirrors' | 'listMirrors'>;
