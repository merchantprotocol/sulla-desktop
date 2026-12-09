// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';

/** Collects the response body required by the buffered broker API without inspection or size caps. */
export class BufferedBrokerResponseReader {
  read(response: IncomingMessage, hooks: {
    onBody(bytes: Buffer): void;
    onError(error: Error): void;
  }): void {
    const chunks: Buffer[] = [];
    let settled = false;
    response.on('data', (chunk: Buffer) => { if (!settled) chunks.push(chunk); });
    response.once('error', error => {
      if (settled) return;
      settled = true;
      hooks.onError(error);
    });
    response.once('end', () => {
      if (settled) return;
      settled = true;
      hooks.onBody(Buffer.concat(chunks));
    });
  }
}
