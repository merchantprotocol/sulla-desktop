// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkEnvelope } from '../../../../main/macLink/MacLinkContract';
import { MAC_LINK_JOBS_REPLY_CHANNEL } from '../../../../main/macLink/MacLinkChannelNames';

/**
 * Binds each remote-job message type to the link channel whose grant protects it.
 * Requests (asking this Mac to work) arrive on 'jobs', gated by useThisMac; replies to this Mac's own
 * requests arrive on jobs.reply, gated by thisMacCanUse. A type on the wrong channel would skip the
 * grant that should apply, so it is never persisted.
 */
export class RemoteJobChannelPolicy {
  private static readonly REQUEST_TYPES = new Set(['job.spawn', 'job.message', 'job.stop', 'job.sync']);
  private static readonly REPLY_TYPES = new Set(['job.accepted', 'job.rejected', 'job.state', 'job.checkin', 'job.stopped', 'job.result', 'job.sync']);

  allows(envelope: Pick<LinkEnvelope, 'channel' | 'type' | 'body'>): boolean {
    if (envelope.channel === 'jobs') {
      return RemoteJobChannelPolicy.REQUEST_TYPES.has(envelope.type) && (envelope.type !== 'job.sync' || !this.isSyncReply(envelope.body));
    }
    if (envelope.channel === MAC_LINK_JOBS_REPLY_CHANNEL) {
      return RemoteJobChannelPolicy.REPLY_TYPES.has(envelope.type) && (envelope.type !== 'job.sync' || this.isSyncReply(envelope.body));
    }
    return false;
  }

  /** A job.sync probe from the requester carries no `known`; the executor's answer always sets it. */
  isSyncReply(body: unknown): boolean {
    return !!body && typeof body === 'object' && (body as { known?: unknown }).known !== undefined;
  }
}
