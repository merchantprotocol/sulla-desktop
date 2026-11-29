// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  CONVERSATION_CHANNEL_KINDS,
  type ConversationChannelCreateInput,
  type ConversationChannelCreated,
  type ConversationChannelKind,
} from '../shared/conversationChannelAdminContract';
import type { cloudRequest } from './cloud/cloudFetch';

type CloudRequester = typeof cloudRequest;
type CloudClientLogger = Pick<Console, 'warn'>;
type ChannelCreateBody = {
  name: string;
  kind: ConversationChannelKind;
  private: boolean;
  memberUserIds: string[];
};

/** Creates Cloud channels through the authenticated main-process Cloud requester. */
export class ConversationChannelAdminCloudClient {
  constructor(
    private readonly cloud: CloudRequester = (...args) => new LazyCloudRequester().request(...args),
    private readonly logger: CloudClientLogger = console,
  ) {}

  /** Mirrors channel creation from www-sulladesktop js/cloud/conversations/servers-api.js at 07533f4. */
  async createChannel(input: ConversationChannelCreateInput): Promise<ConversationChannelCreated> {
    const request = this.validateInput(input);
    let response: Response;
    try {
      response = await this.cloud('POST', `/conversation-servers/${encodeURIComponent(request.serverId)}/channels`, {
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(request.body),
      });
    } catch (error) {
      this.logger.warn('[ConversationChannelAdminCloudClient] Cloud channel create transport failed:', this.transportErrorDetails(error));
      throw error;
    }
    if (!response.ok) throw new Error(await this.errorMessage(response));

    let value: unknown;
    try { value = await response.json(); }
    catch { throw new Error('Sulla Cloud returned an invalid channel response.'); }
    return this.readCreatedChannel(value, request.serverId, request.body);
  }

  private validateInput(input: ConversationChannelCreateInput): { serverId: string; body: ChannelCreateBody } {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Channel details are required.');
    const values = input as unknown as Record<string, unknown>;
    const serverId = typeof values.serverId === 'string' ? values.serverId.trim() : '';
    if (!serverId) throw new Error('Select a server.');

    const name = typeof values.name === 'string' ? values.name.trim() : '';
    if (!name || name.length > 64) throw new Error('Channel name must be between 1 and 64 characters.');

    const kind = values.kind;
    if (!this.isChannelKind(kind)) throw new Error('Choose a supported channel type.');
    if (values.private !== undefined && typeof values.private !== 'boolean') throw new Error('Private must be a boolean.');
    const privateChannel = values.private === true;

    const rawMemberUserIds = values.memberUserIds;
    if (rawMemberUserIds !== undefined && !Array.isArray(rawMemberUserIds)) {
      throw new Error('Channel member IDs must be a list of unique, non-empty strings.');
    }
    const memberUserIds = (rawMemberUserIds ?? []) as unknown[];
    if (memberUserIds.some((member) => typeof member !== 'string' || !member.trim())) {
      throw new Error('Channel member IDs must be a list of unique, non-empty strings.');
    }
    if (new Set(memberUserIds).size !== memberUserIds.length) {
      throw new Error('Channel member IDs must be unique.');
    }
    if (!privateChannel && memberUserIds.length) {
      throw new Error('Member selection is only allowed for private channels.');
    }
    // The API adds the signed-in creator to private channel membership itself.
    if (privateChannel && memberUserIds.length >= 100) {
      throw new Error('A private channel can include at most 99 selected members.');
    }

    return {
      serverId,
      body: { name, kind, private: privateChannel, memberUserIds: memberUserIds as string[] },
    };
  }

  private isChannelKind(value: unknown): value is ConversationChannelKind {
    return typeof value === 'string' && (CONVERSATION_CHANNEL_KINDS as readonly string[]).includes(value);
  }

  private async errorMessage(response: Response): Promise<string> {
    let code: string | undefined;
    try {
      const body: unknown = await response.json();
      const error = this.asObject(body)?.error;
      if (typeof error === 'string') code = error;
    } catch { /* Use the status-only message below for non-JSON responses. */ }

    switch (code) {
      case 'forbidden': return 'You do not have permission to create channels in this server.';
      case 'invalid_channel': return 'Channel details are invalid. Check the name, type, and access settings.';
      case 'invalid_channel_members': return 'One or more selected members are no longer available.';
      case 'duplicate_channel':
      case 'channel_exists':
      case 'duplicate': return 'A channel with that name already exists in this server.';
      case 'not_found': return 'This server is unavailable in the selected organization.';
    }

    if (response.status === 401 && !code) return 'Sign in to Sulla Cloud again to create a channel.';
    if (response.status === 403 && !code) return 'You do not have permission to create channels in this server.';
    if (response.status === 404 && !code) return 'This server is unavailable in the selected organization.';
    if (response.status === 409 && !code) return 'A channel with that name already exists in this server.';
    if (response.status === 400 && !code) return 'Channel details were rejected by Sulla Cloud.';

    const safeCode = this.safeErrorCode(code);
    const reason = safeCode ? `: ${ safeCode }` : '';
    return `Sulla Cloud rejected channel creation (HTTP ${ response.status }${ reason }).`;
  }

  private transportErrorDetails(error: unknown): Record<string, unknown> {
    const record = this.asObject(error);
    const cause = this.asObject(record?.cause);
    const name = this.safeErrorName(record?.name ?? (error instanceof Error ? error.name : undefined));
    const message = this.redactErrorMessage(typeof record?.message === 'string' ? record.message : String(error));
    const code = this.safeErrorCode(record?.code);
    return {
      name,
      message,
      ...(code ? { code } : {}),
      ...(cause ? {
        cause: {
          name: this.safeErrorName(cause.name),
          message: this.redactErrorMessage(typeof cause.message === 'string' ? cause.message : String(record?.cause)),
          ...(this.safeErrorCode(cause.code) ? { code: this.safeErrorCode(cause.code) } : {}),
        },
      } : {}),
    };
  }

  private safeErrorName(value: unknown): string {
    return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : 'Error';
  }

  private safeErrorCode(value: unknown): string | undefined {
    const code = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined;
    if (!code || code.length > 64) return undefined;
    return /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
      || /^[a-z][a-z0-9_-]{0,63}$/.test(code)
      ? code
      : undefined;
  }

  private redactErrorMessage(message: string): string {
    return message
      .replace(/\b(?:proxy-)?authorization\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi, 'authorization=[redacted]')
      .replace(/\bbearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
      .replace(/\b(access[_-]?token|refresh[_-]?token|password|client[_-]?secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
      .replace(/([?&](?:access[_-]?token|refresh[_-]?token|token|secret|key)=)[^&\s]+/gi, '$1[redacted]')
      .slice(0, 500);
  }

  private readCreatedChannel(value: unknown, serverId: string, requested: ChannelCreateBody): ConversationChannelCreated {
    const result = this.asObject(value);
    const membersValid = !!result && Array.isArray(result.memberUserIds);
    const members: unknown[] = membersValid ? (result?.memberUserIds as unknown[]) : [];
    if (!result || typeof result.id !== 'string' || !result.id.trim()
      || result.serverId !== serverId || typeof result.name !== 'string' || !result.name.trim()
      || result.name !== requested.name || result.kind !== requested.kind || result.private !== requested.private
      || !membersValid
      || members.some((member) => typeof member !== 'string')
      || new Set(members).size !== members.length
      || !requested.memberUserIds.every((member) => members.includes(member))) {
      throw new Error('Sulla Cloud returned an invalid channel response.');
    }
    return {
      id: result.id,
      serverId,
      name: result.name,
      kind: requested.kind,
      private: requested.private,
      memberUserIds: [...members] as string[],
    };
  }

  private asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  }
}

/** Loads cloudFetch on demand so importing IPC controllers does not eagerly load the Cloud transport. */
class LazyCloudRequester {
  async request(...args: Parameters<typeof cloudRequest>): Promise<Response> {
    return (await import('./cloud/cloudFetch')).cloudRequest(...args);
  }
}
