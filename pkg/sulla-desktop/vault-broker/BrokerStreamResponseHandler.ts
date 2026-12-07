// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrokerExecuteRequest } from '../../../services/sulla-vault/src/contracts';

export type BrokerStreamDispatch = (
  request: BrokerExecuteRequest,
  signal?: AbortSignal,
  bridgeCallId?: string,
  onRequestSent?: () => void,
) => Promise<Response>;

export type BrokerStreamDenialHandler = (
  response: Response,
  request: BrokerExecuteRequest,
) => Promise<never>;

/** Separates provider-stream response policy from the general broker client. */
export class BrokerStreamResponseHandler {
  constructor(
    private readonly dispatch: BrokerStreamDispatch,
    private readonly rejectVaultDenial: BrokerStreamDenialHandler,
  ) {}

  async execute(
    request: BrokerExecuteRequest,
    signal?: AbortSignal,
    bridgeCallId?: string,
    onRequestSent?: () => void,
  ): Promise<Response> {
    const streamRequest = { ...request, responseType: request.responseType ?? 'stream' } as BrokerExecuteRequest;
    const response = await this.dispatch(streamRequest, signal, bridgeCallId, onRequestSent);
    // Provider errors remain streamed; only Vault's explicit pre-header denial marker is fatal.
    if (!response.ok && response.headers.get('x-sulla-vault-error') &&
        response.headers.get('x-should-retry')?.toLowerCase() === 'false') {
      await this.rejectVaultDenial(response, streamRequest);
    }
    return response;
  }
}
