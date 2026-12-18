// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TwilioClient, type TwilioCaller } from '../../integrations/twilio/TwilioClient';
import { BaseTool, type ToolResponse } from '../base';

/** Tool worker executing all 28 twilio_* tools through the Vault-backed TwilioClient. */
export class TwilioWorker extends BaseTool {
  name = '';
  description = '';
  private twilioCaller?: TwilioCaller;

  constructor(private readonly client: () => TwilioClient = () => TwilioClient.createDesktop()) {
    super();
  }

  bindTwilioCaller(caller: TwilioCaller): void {
    this.twilioCaller = caller;
    this.executionContext = caller.execution;
    this.approvalSignal = caller.signal;
    if (caller.deadlineAt !== undefined) {
      this.deadlineAt = Math.min(this.deadlineAt ?? Infinity, caller.deadlineAt);
    }
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const metadata = this.state?.metadata;
      const signals = Array.from(
        new Set(
          [this.twilioCaller?.signal, this.approvalSignal, metadata?.options?.abort?.signal]
            .filter((s): s is AbortSignal => Boolean(s)),
        ),
      );
      const result = await this.client().named(this.name.replace(/^twilio_/, ''), input, {
        ...this.twilioCaller,
        execution:      this.executionContext,
        deadlineAt:     this.deadlineAt ?? this.twilioCaller?.deadlineAt,
        signal:         signals.length ? AbortSignal.any(signals) : undefined,
        humanWaitScope: this.humanWaitScope ?? this.twilioCaller?.humanWaitScope,
        channel:        metadata?.wsChannel ?? this.twilioCaller?.channel,
        toolName:       this.name || this.twilioCaller?.toolName,
      });
      return { successBoolean: true, responseString: JSON.stringify(result ?? null), result };
    } catch (error) {
      const failure = TwilioClient.mapFailure(error);
      return {
        successBoolean: false,
        responseString: failure.message,
        status:         failure.status,
        ...(failure.retryAfter ? { retryAfter: failure.retryAfter } : {}),
      };
    }
  }
}
