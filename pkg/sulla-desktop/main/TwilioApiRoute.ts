// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TwilioClient, TwilioError, type TwilioCaller } from '@pkg/agent/integrations/twilio/TwilioClient';
import { TWILIO_ACCOUNT_ID_PATTERN, TwilioEndpoints } from '@pkg/agent/integrations/twilio/TwilioEndpoints';
import { TwilioRawRequestEnvelope } from '@pkg/agent/integrations/twilio/TwilioRawRequestEnvelope';

import type { Request, Response } from 'express';

/** Guarded Desktop integration and proxy route handler for Twilio. */
export class TwilioApiRoute {
  private readonly endpoints = new TwilioEndpoints();
  private readonly envelope = new TwilioRawRequestEnvelope();

  constructor(
    private readonly client: () => TwilioClient,
    private readonly caller: (request: Request, name: string, signal: AbortSignal, accountId?: string) => Promise<TwilioCaller>,
  ) {}

  async handle(request: Request, response: Response, endpoint?: string): Promise<void> {
    const disconnect = new AbortController();
    const cancel = () => { if (!response.writableEnded) disconnect.abort(); };
    response.once('close', cancel);
    try {
      const accountId = typeof request.params.accountId === 'string' ? request.params.accountId : '';
      if (!TWILIO_ACCOUNT_ID_PATTERN.test(accountId)) {
        throw new TwilioError(400, 'Twilio accountId must be 1–128 characters of letters, numbers, ".", "_", or "-".');
      }
      const name = endpoint?.replace(/^twilio_/, '') ?? 'raw_request';
      const resolvedCaller = await this.caller(request, `twilio_${ name }`, disconnect.signal, accountId);
      const caller: TwilioCaller = {
        ...resolvedCaller,
        toolName: resolvedCaller.toolName ?? `twilio_${ name }`,
      };
      if (name !== 'get_config' && name !== 'raw_request' && !this.endpoints.get(name)) {
        throw new TwilioError(404, 'Unknown Twilio tool.');
      }
      const input = request.body ?? {};
      if (name === 'raw_request') {
        const refusal = this.envelope.refusal(input, endpoint === undefined ? 'proxy' : 'tool');
        if (refusal) throw new TwilioError(400, refusal);
      }
      caller.signal?.throwIfAborted();
      const twilio = this.client();
      if (endpoint !== undefined) {
        // Raw requests have one flat envelope shared with /v1/proxy; never
        // unwrap `params` before TwilioClient rejects unsupported fields.
        const rawArgs = name === 'raw_request'
          ? input
          : (input && typeof input === 'object' && !Array.isArray(input) &&
              'params' in input && (input as Record<string, unknown>).params !== undefined
            ? (input as Record<string, unknown>).params
            : input);
        if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
          throw new TwilioError(400, 'Twilio tool arguments must be a JSON object.');
        }
        const argsRecord = rawArgs as Record<string, unknown>;
        if (argsRecord.accountId !== undefined && argsRecord.accountId !== accountId) {
          throw new TwilioError(400, 'Twilio request body accountId must match the route accountId.');
        }
        const result = await twilio.named(name, { ...argsRecord, accountId }, caller);
        response.json({ success: true, result });
      } else {
        const result = await twilio.raw({ ...(input as Record<string, unknown>), accountId }, caller, 'raw_request');
        response.status(result.status === 204 ? 200 : result.status).json({ success: true, status: result.status, result: result.body ?? null });
      }
    } catch (error) {
      const failure = TwilioClient.mapFailure(error);
      if (!disconnect.signal.aborted) {
        if (failure.retryAfter) response.setHeader('Retry-After', failure.retryAfter);
        response.status(failure.status).json({ success: false, error: failure.message });
      }
    } finally {
      response.off('close', cancel);
    }
  }
}
