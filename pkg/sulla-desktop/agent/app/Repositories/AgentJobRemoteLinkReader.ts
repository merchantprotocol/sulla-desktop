// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresClient } from '../../database/PostgresClient';

export type AgentRemoteLinkState = 'direct' | 'cloud' | 'down';

export interface AgentRemoteStopReceipt {
  durationMs: number;
  partial: boolean;
}

export interface AgentJobRemoteLinkSnapshot {
  device: { id: string; name: string };
  linkState: AgentRemoteLinkState;
  routeRttMs?: number;
  stopReceipt?: AgentRemoteStopReceipt;
  stopPending?: boolean;
}

export interface AgentRemotePeerReader {
  peer(deviceId: string): { route: 'direct' | 'cloud' | 'offline'; rttMs?: number } | undefined;
}

interface AgentJobRemoteLinkRecord {
  local_job_id: string;
  local_task_index: number | string;
  peer_device_id: string;
  peer_device_name: string;
  link_state: string;
  stop_sent_at: Date | string | null;
  stop_receipt: unknown;
}

/** Reads the renderer-safe remote metadata for the projected mirror jobs. */
export class AgentJobRemoteLinkReader {
  constructor(private readonly database: Pick<PostgresClient, 'query'>,
    private readonly peerSource?: AgentRemotePeerReader | (() => AgentRemotePeerReader)) {}

  async forJobs(jobIds: readonly string[]): Promise<ReadonlyMap<string, AgentJobRemoteLinkSnapshot>> {
    if (!jobIds.length) return new Map();
    const rows = await this.database.query<AgentJobRemoteLinkRecord>(`
      SELECT local_job_id, local_task_index, peer_device_id, peer_device_name, link_state, stop_sent_at, stop_receipt
      FROM agent_job_remote_links
      WHERE local_job_id = ANY($1::text[]) AND role = 'mirror'
    `, [jobIds]);
    const peers = typeof this.peerSource === 'function' ? this.peerSource() : this.peerSource;
    const links = new Map<string, AgentJobRemoteLinkSnapshot>();
    for (const row of rows) {
      const jobId = String(row.local_job_id ?? '').trim();
      const taskIndex = Number(row.local_task_index);
      const deviceId = String(row.peer_device_id ?? '').trim();
      if (!jobId || !Number.isInteger(taskIndex) || taskIndex < 0 || !deviceId) continue;
      const stopReceipt = this.readStopReceipt(row.stop_receipt);
      const peer = peers?.peer(deviceId);
      links.set(`${ jobId }:${ taskIndex }`, {
        device: { id: deviceId, name: String(row.peer_device_name ?? '').trim() || 'Remote Mac' },
        linkState: peer ? (peer.route === 'offline' ? 'down' : peer.route) : this.readLinkState(row.link_state),
        ...(peer && typeof peer.rttMs === 'number' && Number.isFinite(peer.rttMs) && peer.rttMs >= 0 ? { routeRttMs: peer.rttMs } : {}),
        ...(stopReceipt ? { stopReceipt } : {}),
        ...(row.stop_sent_at && !stopReceipt ? { stopPending: true } : {}),
      });
    }
    return links;
  }

  private readLinkState(value: unknown): AgentRemoteLinkState {
    if (value === 'direct' || value === 'cloud') return value;
    return 'down';
  }

  private readStopReceipt(value: unknown): AgentRemoteStopReceipt | undefined {
    let receipt = value;
    if (typeof receipt === 'string') {
      try { receipt = JSON.parse(receipt) as unknown }
      catch { return undefined }
    }
    if (!receipt || typeof receipt !== 'object') return undefined;
    const record = receipt as Record<string, unknown>;
    const durationMs = Number(record.durationMs);
    if (!Number.isFinite(durationMs) || durationMs < 0 || typeof record.partial !== 'boolean') return undefined;
    return { durationMs, partial: record.partial };
  }
}
