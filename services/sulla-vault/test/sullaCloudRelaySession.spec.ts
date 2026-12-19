// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import NodeWebSocket from 'ws';
import { describe, expect, it } from 'vitest';

import { SULLA_CLOUD_HOST } from '../src/sullaCloudRelay.js';
import { SullaCloudRelaySession } from '../src/relays/SullaCloudRelaySession.js';
import type { SullaCloudSocketFactory } from '../src/relays/RelayContracts.js';

class SyntheticCloudSocket extends EventEmitter {
  readyState: number = NodeWebSocket.OPEN;
  bufferedAmount = 0;

  send(_data: string): void {}

  close(): void {
    this.readyState = NodeWebSocket.CLOSED;
  }

  terminate(): void {
    this.readyState = NodeWebSocket.CLOSED;
  }
}

describe('Sulla Cloud relay frames', () => {
  it('passes a frame containing the synthetic relay credential through unchanged', async() => {
    // risk: data integrity — relay output must not redact credential values from FULL ACCESS responses.
    const credential = 'synthetic-cloud-relay-credential';
    const frame = JSON.stringify({ access_token: credential, note: `Bearer ${ credential }` });
    const socket = new SyntheticCloudSocket();
    const socketFactory: SullaCloudSocketFactory = () => socket as unknown as NodeWebSocket;
    const session = new SullaCloudRelaySession(
      'synthetic-relay-id',
      credential,
      `wss://${ SULLA_CLOUD_HOST }/relay/synthetic-room`,
      new AbortController().signal,
      socketFactory,
    );
    const iterator = session.events(new AbortController().signal)[Symbol.asyncIterator]();

    try {
      const opening = session.start();
      socket.emit('open');
      await opening;
      socket.emit('message', Buffer.from(frame), false);

      const event = await iterator.next();
      expect(event.value).toMatchObject({ type: 'sulla-cloud.frame', payload: { data: frame } });
    } finally {
      session.close();
    }
  });
});
