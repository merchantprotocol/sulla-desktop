// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';
import https from 'node:https';
import type { Agent } from 'node:http';

export interface MacPairingHttpResponse {
  status: number;
  body: unknown;
}

/** Small bounded HTTP client for pairing and health probes; HTTPS can use Sulla's userspace Tailscale agent. */
export class MacPairingHttpClient {
  static readonly MAX_RESPONSE_BYTES = 256 * 1024;

  request(url: string, method: 'GET' | 'POST', body?: unknown, agent?: Agent, timeoutMs = 8_000): Promise<MacPairingHttpResponse> {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return Promise.reject(new Error('Unsupported device pairing address scheme.'));
    const client = target.protocol === 'https:' ? https : http;
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = client.request(target, {
        method,
        ...(agent ? { agent } : {}),
        headers: {
          Accept: 'application/json',
          ...(serialized !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(serialized) } : {}),
          Origin: target.origin,
        },
      }, response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', chunk => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buffer.length;
          if (size > MacPairingHttpClient.MAX_RESPONSE_BYTES) {
            request.destroy(new Error('Device pairing response exceeded the size limit.'));
            return;
          }
          chunks.push(buffer);
        });
        response.once('error', reject);
        response.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) as unknown : null });
          } catch { reject(new Error('The selected device returned an unreadable JSON response.')) }
        });
      });
      request.setTimeout(timeoutMs, () => request.destroy(new Error('Device pairing request timed out.')));
      request.once('error', reject);
      request.end(serialized);
    });
  }
}
