// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { getDesktopDeviceId } from '../../deviceIdentity';
import { getCurrentUserId } from '../../sullaCloudAuth';
import { cloudRequest } from '../cloudFetch';
import { signDeviceMessage } from '../deviceKey';
import { createHash } from 'crypto';

export interface SlackInboundFrame { id: string; eventId: string; apiAppId: string; teamId: string; receivedAt: string; event: Record<string, unknown> }
export type SlackWorkspaceClaimStatus = 'pending' | 'verified' | 'unknown';
export interface SlackWorkspaceRegistrationResponse { ok: true; signingSecretStored: boolean; claimStatus: SlackWorkspaceClaimStatus }

export class SlackCloudClient {
  constructor(
    private readonly requestCloud: typeof cloudRequest = cloudRequest,
    private readonly getDeviceId: typeof getDesktopDeviceId = getDesktopDeviceId,
    private readonly getUserId: typeof getCurrentUserId = getCurrentUserId,
    private readonly signDevice: typeof signDeviceMessage = signDeviceMessage,
  ) {}

  async register(apiAppId: string, teamSlackId: string, signingSecretAccountId: string): Promise<SlackWorkspaceRegistrationResponse> {
    return this.workspaceRequest('POST', apiAppId, teamSlackId, 'register', signingSecretAccountId);
  }

  async registerWorkspace(apiAppId: string, teamSlackId: string, signingSecretAccountId: string): Promise<SlackWorkspaceRegistrationResponse> {
    return this.register(apiAppId, teamSlackId, signingSecretAccountId);
  }

  async unregister(apiAppId: string, teamSlackId: string): Promise<void> {
    await this.workspaceRequest('DELETE', apiAppId, teamSlackId, 'unregister');
  }

  private async workspaceRequest(method: 'POST' | 'DELETE', apiAppId: string, teamSlackId: string, op: 'register' | 'unregister', signingSecretAccountId?: string): Promise<SlackWorkspaceRegistrationResponse> {
    if (method === 'POST' && !signingSecretAccountId) throw new Error('Slack signing-secret account reference is required');
    const deviceId = await this.getDeviceId();
    const userId = await this.getUserId();
    const body = JSON.stringify({ apiAppId, teamSlackId });
    const proof = await this.signDevice('slack-workspace-v1', [userId, deviceId, op, this.hash(body)]);
    const response = await this.requestCloud(method, `/slack/workspaces?deviceId=${encodeURIComponent(deviceId)}`, {
      headers: {
        'Content-Type': 'application/json',
        'X-Sulla-Timestamp': String(proof.ts),
        'X-Sulla-Device-Signature': proof.signature,
      },
      body,
      ...(method === 'POST' ? {
        vaultSlackSigningSecretAccountId: signingSecretAccountId,
        vaultSlackBotTokenAccountId: signingSecretAccountId,
      } : {}),
    });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({})) as { error?: unknown; code?: unknown };
      const cloudReason = typeof errorBody.error === 'string' ? errorBody.error : typeof errorBody.code === 'string' ? errorBody.code : '';
      if (['workspace_claimed', 'ownership_mismatch', 'verification_unavailable', 'slack_verification_unavailable', 'registration_failed'].includes(cloudReason)) {
        throw new Error(cloudReason === 'verification_unavailable' ? 'slack_verification_unavailable' : cloudReason);
      }
      const cloudErrors: Partial<Record<number, string>> = {
        409: 'workspace_claimed',
        403: 'ownership_mismatch',
        502: 'slack_verification_unavailable',
      };
      throw new Error(cloudErrors[response.status] ?? `Slack workspace registration failed (${response.status})`);
    }
    if (method === 'DELETE') return { ok: true, signingSecretStored: false, claimStatus: 'unknown' };
    const result = await response.json().catch(() => ({})) as { ok?: unknown; signingSecretStored?: unknown; claimStatus?: unknown };
    const claimStatus: SlackWorkspaceClaimStatus = result.claimStatus === 'pending' || result.claimStatus === 'verified'
      ? result.claimStatus
      : 'unknown';
    return { ok: true, signingSecretStored: result.signingSecretStored === true, claimStatus };
  }

  async pending(): Promise<SlackInboundFrame[]> {
    const response = await this.request<{ events: SlackInboundFrame[] }>('GET', '/slack/inbound', 'pull');
    return response.events;
  }

  async drain(): Promise<SlackInboundFrame[]> {
    return this.pending();
  }

  async ack(ids: string[]): Promise<void> {
    for (let index = 0; index < ids.length; index += 50) {
      const body = JSON.stringify({ ids: ids.slice(index, index + 50) });
      await this.request('POST', '/slack/inbound/ack', 'ack', body);
    }
  }

  private async request<T>(method: 'GET' | 'POST', path: string, op: 'pull' | 'ack', body?: string): Promise<T> {
    const deviceId = await this.getDeviceId();
    const userId = await this.getUserId();
    const proof = await this.signDevice('slack-inbound-v1', [userId, deviceId, op, this.hash(body ?? '')]);
    const response = await this.requestCloud(method, `${path}?deviceId=${encodeURIComponent(deviceId)}`, {
      headers: {
        'Content-Type': 'application/json',
        'X-Sulla-Timestamp': String(proof.ts),
        'X-Sulla-Device-Signature': proof.signature,
      },
      ...(body ? { body } : {}),
    });
    if (!response.ok) throw new Error(`Slack inbound request failed (${response.status})`);
    return await response.json() as T;
  }

  private hash(body: string): string {
    return createHash('sha256').update(body, 'utf8').digest('hex');
  }
}
