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
    // Any trusted Vault marker is a local denial. The response body discriminator
    // lets the caller distinguish the fixed non-retryable guard denial from other local errors.
    if (!response.ok && response.headers.get('x-sulla-vault-error')) {
      await this.rejectVaultDenial(response, streamRequest);
    }
    return response;
  }
}
