// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

// The projection's payload repository imports the renderer bridge at module load; this test never reads tool payloads.
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => ({ success: false })) } }));

import type { A2aInboundEnvelope } from '../../../../shared/conversationServerA2a';
import { DetailedTraceProjection } from '../../../../pages/chat/components/transcript/DetailedTraceProjection';
import { TranscriptReporting } from '../../../../pages/chat/components/transcript/toolGroups';
import type { Message } from '../../../../pages/chat/models/Message';
import { asMessageId } from '../../../../pages/chat/types/chat';

const scopedDm: A2aInboundEnvelope = {
  cloudMessageId: 'cloud-dm-1', serverId: 'agent-dm', channelId: 'dm-1', threadRootId: 'root-1',
  localThreadId: 'default-sulla-thread', seq: 1, body: 'Can you check the build?', hopCount: 1,
  sender: { registrationId: 'reg-remote', displayName: 'Remote Agent', ownerDisplayName: 'Remote Person', deviceId: 'device-remote', deviceLabel: null },
  recipientRegistrationId: 'reg-sulla', recipientLocalAgentId: 'sulla', receivedAt: '2026-12-01T17:21:00.000Z',
  scope: { scopeType: 'org', scopeId: 'org-1', scopeName: "Jonathon's Org" },
};

function remoteDmMessage(): Message {
  return {
    id: asMessageId('remote-a2a-1'), kind: 'channel', createdAt: 1,
    agent: 'Remote Agent', channel: 'agent-dm', text: '', metadata: { remoteA2a: scopedDm },
  };
}

function localChannelMessage(): Message {
  return {
    id: asMessageId('local-channel-1'), kind: 'channel', createdAt: 2,
    agent: 'Heartbeat', channel: 'heartbeat', text: 'Are you online?',
  };
}

describe('remote A2A card visibility in the default chat', () => {
  const reporting = new TranscriptReporting();

  it('keeps an inbound agent DM as an essential card in Brief, Standard and Detailed', () => { // risk: message delivery; a remote DM stored in the chat but hidden from the human is lost
    const message = remoteDmMessage();
    const reportingLevels = [
      { view: 'Brief', level: 'fatal' },
      { view: 'Standard', level: 'info' },
      { view: 'Detailed', level: 'debug' },
    ] as const;

    for (const { view, level } of reportingLevels) {
      expect(reporting.entries([message], level), view).toEqual([
        expect.objectContaining({
          kind: 'card', label: 'Agent message', level: 'fatal', essential: true, sourceId: message.id,
        }),
      ]);
    }
  });

  it('keeps ordinary local channel messages at their existing debug classification', () => { // risk: message visibility; remote-DM handling must not promote local agent chatter into Brief or Standard
    const message = localChannelMessage();

    expect(reporting.entries([message], 'debug')).toEqual([
      expect.objectContaining({ kind: 'card', label: 'Agent message', level: 'debug', sourceId: message.id }),
    ]);
    expect(reporting.entries([message], 'fatal')).toEqual([]);
    expect(reporting.entries([message], 'info')).toEqual([]);
  });

  it('does not project a body-less Received row for the remote DM in Detailed', () => { // risk: message delivery; Detailed must not replace the visible DM card with an empty trace row
    const message = remoteDmMessage();
    const detailed = new DetailedTraceProjection().project([message], reporting.entries([message], 'info'));

    expect(detailed.flatMap(turn => turn.rows).some(row => row.verb === 'Received')).toBe(false);
  });
});
