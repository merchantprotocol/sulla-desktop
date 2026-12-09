// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';

import type { BrokerExecuteResponse } from '../contracts.js';

export type BufferedResponseType = 'json' | 'text' | 'base64';

export interface BufferedBrokerResponse {
  headers: BrokerExecuteResponse['headers'];
  body: BrokerExecuteResponse['body'];
}

/** Decodes only the response format requested by the caller; invalid JSON remains available as text. */
export class BufferedBrokerResponseDecoder {
  process(bytes: Buffer, response: IncomingMessage, responseType: BufferedResponseType): BufferedBrokerResponse {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) {
      if (typeof value === 'string') headers[name] = value;
      else if (Array.isArray(value)) headers[name] = value.join(', ');
    }

    if (responseType === 'base64') return { headers, body: bytes.toString('base64') };
    const raw = bytes.toString('utf8');
    if (responseType !== 'json' || !raw) return { headers, body: raw };
    try { return { headers, body: JSON.parse(raw) as unknown }; }
    catch { return { headers, body: raw }; }
  }
}
