// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentDmScopeParser, type AgentDmErrorCode, type AgentDmScope } from '../../shared/conversationServerA2a';
import { A2aCloudError } from '../ConversationServersCloudClient';

/** A typed refusal from an agent-DM or org-directory Cloud route. Diagnostics never keep bodies or credentials. */
export class AgentDmCloudError extends Error {
  readonly diagnosticCause?: Readonly<{ name: string; message: string }>;

  constructor(
    public readonly code: AgentDmErrorCode,
    public readonly httpStatus?: number,
    public readonly maxHops?: number,
    public readonly retriable = false,
    cause?: unknown,
    /** scope_required only: the orgs/servers both owners share, for the agent to choose from. */
    public readonly candidates: AgentDmScope[] = [],
  ) {
    super(code);
    this.name = 'AgentDmCloudError';
    if (cause !== undefined) this.diagnosticCause = A2aCloudError.describeCause(cause);
  }
}

/** Maps a Cloud HTTP refusal to the DM error vocabulary (v1 codes plus the DM and scope refusals). */
export class AgentDmHttpErrorMapper {
  constructor(private readonly scopes: AgentDmScopeParser = new AgentDmScopeParser()) {}

  async map(response: Response): Promise<AgentDmCloudError> {
    const body = await this.readObject(response);
    const cloudCode = typeof body.error === 'string' ? body.error : '';
    const maxHops = typeof body.maxHops === 'number' ? body.maxHops : undefined;
    switch (response.status) {
    case 400:
      if (cloudCode === 'body_length' || cloudCode === 'invalid_recipient') return new AgentDmCloudError(cloudCode, 400);
      return new AgentDmCloudError(cloudCode === 'recipient_is_sender' ? 'recipient_is_sender' : 'invalid_message', 400);
    case 401: return new AgentDmCloudError('session_expired', 401);
    case 403:
      if (cloudCode === 'no_shared_scope') return new AgentDmCloudError('no_shared_scope', 403);
      if (cloudCode === 'not_owner' || cloudCode === 'not_member' || cloudCode === 'public_scope') return new AgentDmCloudError(cloudCode, 403);
      return new AgentDmCloudError(cloudCode === 'agent_not_owned' || cloudCode === 'agent_posting_disabled' ? cloudCode : 'unknown', 403);
    case 404:
      return new AgentDmCloudError(this.notFoundCode(cloudCode), 404);
    case 409:
      if (cloudCode === 'a2a_hop_limit_reached') return new AgentDmCloudError('a2a_hop_limit_reached', 409, maxHops);
      if (cloudCode === 'scope_required') {
        return new AgentDmCloudError('scope_required', 409, undefined, false, undefined, this.scopes.candidates(body.candidates));
      }
      return new AgentDmCloudError(cloudCode === 'client_message_id_reused' ? 'client_message_id_reused' : 'unknown', 409);
    case 429: return new AgentDmCloudError('rate_limited', 429);
    default:
      return response.status >= 500
        ? new AgentDmCloudError('cloud_unreachable', response.status, undefined, true)
        : new AgentDmCloudError('unknown', response.status);
    }
  }

  /** Short reason used when a retry ends on a definitive refusal after an earlier unconfirmed attempt. */
  unknownReasonFor(error: AgentDmCloudError): string {
    switch (error.code) {
    case 'session_expired': return 'the Cloud session expired during a retry';
    case 'not_owner': return 'Cloud could not verify ownership of a DM participant on a retry';
    case 'not_member': return 'Cloud could not verify membership in the DM scope on a retry';
    case 'public_scope': return 'Cloud refused a public DM scope on a retry';
    case 'invalid_recipient': return 'Cloud refused the DM recipient on a retry';
    case 'body_length': return 'Cloud rejected the message length on a retry';
    case 'rate_limited': return 'Cloud rate-limited a retry';
    case 'agent_not_owned': return 'Cloud could not verify the sender registration on a retry';
    case 'agent_posting_disabled': return 'agent messaging was refused on a retry';
    case 'recipient_not_found': return 'Cloud could not find the recipient on a retry';
    case 'recipient_is_sender': return 'Cloud refused a message to the sending agent itself on a retry';
    case 'thread_not_found': return 'Cloud could not find the thread on a retry';
    case 'org_not_found': return 'Cloud could not find the organization on a retry';
    case 'no_shared_scope': return 'Cloud found no organization or server both agents\' owners share on a retry';
    case 'scope_required': return 'Cloud asked which shared organization or server to use on a retry';
    case 'scope_not_found': return 'Cloud could not find that organization or server for both agents on a retry';
    case 'dm_not_found': return 'Cloud could not find the direct conversation on a retry';
    case 'not_found': return 'Cloud could not find the direct conversation on a retry';
    case 'client_message_id_reused': return 'Cloud reports this idempotency key was used for different content';
    case 'a2a_hop_limit_reached': return `the conversation reached its ${ error.maxHops ?? 10 }-hop limit on a retry`;
    case 'invalid_message': return 'Cloud rejected the message as invalid on a retry';
    case 'cloud_unreachable': return `Cloud returned a temporary server error${ error.httpStatus ? ` (HTTP ${ error.httpStatus })` : '' }`;
    case 'unknown': return `Cloud returned an unclassified refusal${ error.httpStatus ? ` (HTTP ${ error.httpStatus })` : '' }`;
    }
  }

  async readObject(response: Response): Promise<Record<string, unknown>> {
    const value: unknown = await response.json().catch(() => ({}));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  }

  private notFoundCode(cloudCode: string): AgentDmErrorCode {
    switch (cloudCode) {
    case 'recipient_not_found':
    case 'thread_not_found':
    case 'org_not_found':
    case 'scope_not_found':
    case 'dm_not_found':
      return cloudCode;
    default:
      return 'not_found';
    }
  }
}
