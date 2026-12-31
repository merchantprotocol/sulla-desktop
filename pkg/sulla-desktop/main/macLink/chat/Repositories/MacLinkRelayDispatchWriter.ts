// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

type RelayTurn = { conversationId: string; content: string; id: string };
type PairedDispatch = { hostDeviceId: string; peerDeviceId: string; providerId: string; modelId: string; agentId?: string };

/** Persists paired chat dispatch in the same transaction that accepts the user turn. */
export class MacLinkRelayDispatchWriter {
  async enqueue(client: Pick<PoolClient, 'query'>, turn: RelayTurn, dispatch: PairedDispatch): Promise<void> {
    const owner = `mac-link-host:${ dispatch.hostDeviceId }`;
    const metadata = {
      source: 'mobile-relay', inputSource: 'keyboard', conversationId: turn.conversationId,
      providerId: dispatch.providerId, modelId: dispatch.modelId,
      ...(dispatch.agentId ? { agentId: dispatch.agentId } : {}),
      macLinkPeerId: dispatch.peerDeviceId, macLinkHostDeviceId: dispatch.hostDeviceId,
      inputProducerId: `relay:${ turn.conversationId }:${ turn.id }`,
      humanSend: { sendId: turn.id, route: 'idle', path: 'queued', enqueuedAtMs: Date.now() },
    };
    await client.query(`
      INSERT INTO pending_chat_turns (channel_id, thread_id, send_id, trigger_type, message,
        override_agent_id, input_source, metadata, claim_owner)
      VALUES ('mobile-relay', $1, $2, 'sulla-desktop', $3, $4, 'keyboard', $5::jsonb, $6)
      ON CONFLICT (channel_id, thread_id, send_id) DO NOTHING
    `, [turn.conversationId, turn.id, turn.content, dispatch.agentId ?? null, JSON.stringify(metadata), owner]);
  }
}
