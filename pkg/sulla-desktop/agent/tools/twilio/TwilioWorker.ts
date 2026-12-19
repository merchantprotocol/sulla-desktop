// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TwilioClient, type TwilioCaller } from '../../integrations/twilio/TwilioClient';
import { TWILIO_ALERT_LOG_LEVELS } from '../../integrations/twilio/TwilioEndpoints';
import { BaseTool, type ToolResponse } from '../base';
import { TwilioVoiceToolHandler } from './TwilioVoiceToolHandler';

/** Tool worker executing all 32 twilio_* tools through the Vault-backed TwilioClient and live TwilioVoiceToolHandler. */
export class TwilioWorker extends BaseTool {
  private static readonly LIST_ALERTS_TOOL_NAME = 'twilio_list_alerts';
  private static readonly LIST_ALERTS_LEGACY_KEYS: readonly string[] = Object.freeze([
    'log',
    'messageDateAfter',
    'messageDateBefore',
    'pageUri',
    'subaccountSid',
    'messageDate',
  ]);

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
    if (this.name === TwilioWorker.LIST_ALERTS_TOOL_NAME) {
      const source = this.extractListAlertsSource(raw);
      if (!source) {
        return super.parseInput(raw);
      }
      const normalizedInput = this.normalizeListAlertsInput(source);
      const parsed = super.parseInput(normalizedInput);
      this.forwardListAlertsLegacyKeys(source, parsed);
      return parsed;
    }
    const parsed = super.parseInput(raw);
    return TwilioVoiceToolHandler.preserveForbiddenVoicePolicyOverrideKeys(
      raw,
      parsed,
      this.action,
      this.schemaDef,
    );
  }

  private extractListAlertsSource(raw: unknown): Record<string, unknown> | undefined {
    let source: unknown = raw;
    if (typeof source === 'string') {
      try {
        source = JSON.parse(source);
      } catch {
        return undefined;
      }
    }
    if (!this.isPlainObject(source)) {
      return undefined;
    }
    const nestedInput = source.input;
    if (this.isPlainObject(nestedInput)) {
      const knownKeys = [...Object.keys(this.schemaDef), ...TwilioWorker.LIST_ALERTS_LEGACY_KEYS];
      const topLevelHasKnownFields = knownKeys.some(key => Object.hasOwn(source, key) && source[key] !== undefined);
      const nestedHasKnownFields = knownKeys.some(key => Object.hasOwn(nestedInput, key) && nestedInput[key] !== undefined);
      if (!topLevelHasKnownFields && nestedHasKnownFields) {
        return nestedInput;
      }
    }
    return source;
  }

  private normalizeListAlertsInput(source: Record<string, unknown>): Record<string, unknown> {
    const projected: Record<string, unknown> = {};
    for (const key of Object.keys(this.schemaDef)) {
      if (!Object.hasOwn(source, key) || source[key] === undefined) continue;
      if (key === 'logLevel' && typeof source[key] === 'string') {
        const normalized = source[key].trim().toLowerCase();
        projected[key] = (TWILIO_ALERT_LOG_LEVELS as readonly string[]).includes(normalized)
          ? normalized
          : source[key];
      } else {
        projected[key] = source[key];
      }
    }
    return projected;
  }

  private forwardListAlertsLegacyKeys(source: Record<string, unknown>, parsed: Record<string, unknown>): void {
    for (const key of TwilioWorker.LIST_ALERTS_LEGACY_KEYS) {
      if (Object.hasOwn(source, key) && source[key] !== undefined) {
        parsed[key] = source[key];
      }
    }
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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
