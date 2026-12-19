// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TwilioClient, type TwilioCaller } from '../../integrations/twilio/TwilioClient';
import { BaseTool, type ToolResponse } from '../base';
import { TwilioVoiceToolHandler } from './TwilioVoiceToolHandler';

/** Tool worker executing all 32 twilio_* tools through the Vault-backed TwilioClient and live TwilioVoiceToolHandler. */
export class TwilioWorker extends BaseTool {
  name = '';
  description = '';
  private twilioCaller?: TwilioCaller;

  constructor(
    private readonly client: () => TwilioClient = () => TwilioClient.createDesktop(),
    private readonly voiceHandler: TwilioVoiceToolHandler = new TwilioVoiceToolHandler(),
  ) {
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

  private get action(): string {
    return this.name.replace(/^twilio_/, '');
  }

  protected override parseInput(raw: unknown): Record<string, unknown> {
    const parsed = super.parseInput(raw);
    return TwilioVoiceToolHandler.preserveForbiddenVoicePolicyOverrideKeys(
      raw,
      parsed,
      this.action,
      this.schemaDef,
    );
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    const action = this.action;
    const isVoiceAction = this.voiceHandler.handlesAction(action, input);
    try {
      const metadata = this.state?.metadata;
      const signals = Array.from(
        new Set(
          [this.twilioCaller?.signal, this.approvalSignal, metadata?.options?.abort?.signal]
            .filter((s): s is AbortSignal => Boolean(s)),
        ),
      );
      const caller: TwilioCaller = {
        ...this.twilioCaller,
        execution:      this.executionContext,
        deadlineAt:     this.deadlineAt ?? this.twilioCaller?.deadlineAt,
        signal:         signals.length ? AbortSignal.any(signals) : undefined,
        humanWaitScope: this.humanWaitScope ?? this.twilioCaller?.humanWaitScope,
        channel:        metadata?.wsChannel ?? this.twilioCaller?.channel,
        toolName:       this.name || this.twilioCaller?.toolName,
      };
      const result = isVoiceAction
        ? await this.voiceHandler.execute(action, input, caller)
        : await this.client().named(action, input, caller);
      return { successBoolean: true, responseString: JSON.stringify(result ?? null), result };
    } catch (error) {
      const failure = isVoiceAction
        ? TwilioVoiceToolHandler.mapFailure(error)
        : TwilioClient.mapFailure(error);
      return {
        successBoolean: false,
        responseString: failure.message,
        status:         failure.status,
        ...(failure.retryAfter ? { retryAfter: failure.retryAfter } : {}),
      };
    }
  }
}
