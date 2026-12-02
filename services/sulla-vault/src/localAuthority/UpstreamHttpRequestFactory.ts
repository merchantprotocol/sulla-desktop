// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';

/** Construction seam for upstream HTTPS requests. */
export interface UpstreamHttpRequestFactory {
  request(options: https.RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest;
}

/** Production HTTPS implementation; tests inject a deterministic request factory. */
export class NodeHttpsUpstreamRequestFactory implements UpstreamHttpRequestFactory {
  request(options: https.RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
    return https.request(options, callback);
  }
}
