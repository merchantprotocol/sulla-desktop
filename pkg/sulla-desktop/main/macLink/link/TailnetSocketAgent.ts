// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Agent } from 'node:http';
import type { ClientRequestArgs } from 'node:http';
import type { Socket } from 'node:net';

/** Gives Node HTTP/WebSocket clients one socket already opened by a tailnet provider. */
export class TailnetSocketAgent extends Agent {
  constructor(private readonly socket: Socket) {
    super({ keepAlive: false, maxSockets: 1 });
  }

  override createConnection(_options: ClientRequestArgs): Socket {
    return this.socket;
  }
}
