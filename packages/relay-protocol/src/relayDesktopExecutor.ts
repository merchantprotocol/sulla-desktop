// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  HUMAN_WAIT_HARD_CAP_MS,
  HUMAN_WAIT_IDLE_LIMIT_MS,
  HumanWaitAwareRequestDeadline,
  type RequestDeadlineTimers,
} from '../../runtime-protocol/src/humanWaitHeartbeat.js';
import { ToolDeadlinePolicy } from '../../runtime-protocol/src/toolDeadlinePolicy.js';
import { LocalRelayTargetPolicy } from './LocalRelayTargetPolicy.js';
import { RELAY_LOCAL_TOOL_SESSION_HEADER, relayRequestFingerprint } from './relayProtocol.js';
import type {
  RelayError,
  RelayToolExecutionContext as ToolExecutionContext,
  RelayToolResult as ToolResult,
} from './relayProtocol.js';

export interface RelayDesktopExecuteOptions {
  requestId?:         string;
  deadlineMs?:        number;
  operationTypes?:    readonly string[];
  /** The caller stopped or disconnected: end the call (and any approval wait) now. */
  signal?:            AbortSignal;
  /** Live agent proof for the local Twilio relay hop only. Never serialized in ctx, args, fingerprint, or logs. */
  twilioToolSession?: string;
  /** Accepted for structural compatibility with DesktopExecutor; never forwarded over the relay. */
  clerkToolSession?:  string;
}

export interface RelayDesktopExecutorOptions {
  relayUrl:                         string;
  deviceId?:                        string;
  serviceToken:                     string;
  fetchImpl?:                       typeof fetch;
  deadlinePolicy?:                  ToolDeadlinePolicy;
  allowLocalToolSessionForwarding?: boolean;
  humanWaitIdleLimitMs?:            number;
  maxHumanWaitMs?:                  number;
  timers?:                          RequestDeadlineTimers;
  targetPolicy?:                    LocalRelayTargetPolicy;
}

/** Server-side transport for forwarding desktop-local tools through the relay. */
export class RelayDesktopExecutor {
  private readonly relayUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly deadlinePolicy: ToolDeadlinePolicy;
  private readonly allowLocalToolSessionForwarding: boolean;
  private readonly humanWaitIdleLimitMs: number;
  private readonly maxHumanWaitMs: number;
  private readonly timers?: RequestDeadlineTimers;
  private readonly targetPolicy: LocalRelayTargetPolicy;

  constructor(private readonly options: RelayDesktopExecutorOptions) {
    this.relayUrl = options.relayUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.deadlinePolicy = options.deadlinePolicy ?? new ToolDeadlinePolicy();
    this.allowLocalToolSessionForwarding = options.allowLocalToolSessionForwarding === true;
    this.humanWaitIdleLimitMs = options.humanWaitIdleLimitMs ?? HUMAN_WAIT_IDLE_LIMIT_MS;
    this.maxHumanWaitMs = options.maxHumanWaitMs ?? HUMAN_WAIT_HARD_CAP_MS;
    this.timers = options.timers;
    this.targetPolicy = options.targetPolicy ?? new LocalRelayTargetPolicy();
  }

  async execute(
    ctx: ToolExecutionContext,
    category: string,
    tool: string,
    args: unknown,
    opts: RelayDesktopExecuteOptions = {},
  ): Promise<ToolResult> {
    if (opts.signal?.aborted) {
      return {
        success: false,
        error:   { code: 'caller_gone', message: 'The caller went away before the Desktop tool call finished' },
      };
    }
    const deviceId = ctx.device_id ?? this.options.deviceId;
    if (!deviceId) {
      return { success: false, error: { code: 'desktop_unavailable', message: 'No Desktop device is assigned to this capability' } };
    }

    const startedAt = Date.now();
    const deadlineMs = Math.max(1, opts.deadlineMs ?? this.deadlinePolicy.requestedDeadlineMs(undefined));
    // Outlast the relay's own grace so the Desktop's detailed result (or timeout) wins the race;
    // once the relay reports a human wait, switch to the rolling heartbeat idle timer + hard cap.
    const deadline = new HumanWaitAwareRequestDeadline(
      deadlineMs + 2_000,
      this.humanWaitIdleLimitMs,
      this.timers,
      this.maxHumanWaitMs,
    );
    try {
      const base = this.relayUrl.replace(/\/$/, '');
      const localToolSession = this.resolveLocalToolSessionHeader(category, opts.twilioToolSession);
      const signal = opts.signal ? AbortSignal.any([deadline.signal, opts.signal]) : deadline.signal;
      const response = await this.fetchImpl(
        `${ base }/v1/devices/${ encodeURIComponent(deviceId) }/tools/${ encodeURIComponent(category) }/${ encodeURIComponent(tool) }`,
        {
          method:  'POST',
          headers: {
            Authorization:  `Bearer ${ this.options.serviceToken }`,
            'Content-Type': 'application/json',
            ...(localToolSession ? { [RELAY_LOCAL_TOOL_SESSION_HEADER]: localToolSession } : {}),
          },
          redirect: 'error',
          body:     JSON.stringify({ ctx, args, deadlineMs, operationTypes: opts.operationTypes }),
          signal,
        },
      );
      deadline.headers(response.headers);
      const rawText = await deadline.readBody(response, opts.signal);
      return this.parseWireResponse(response.status, response.ok, rawText);
    } catch (error) {
      if (opts.signal?.aborted && !deadline.signal.aborted) {
        return {
          success: false,
          error:   { code: 'caller_gone', message: 'The caller went away before the Desktop tool call finished' },
        };
      }
      if (deadline.signal.aborted) {
        const timeoutDetails = this.deadlinePolicy.timeoutDetails(tool, deadlineMs, Date.now() - startedAt, opts.operationTypes);
        return {
          success: false,
          error:   {
            code:    'deadline_exceeded',
            message: deadline.hardCapExceeded
              ? 'Desktop relay exceeded the maximum human-wait duration'
              : deadline.humanWaitReported
                ? 'Desktop relay stopped responding while the call waited on a human decision'
                : 'Desktop tool call deadline exceeded',
            details: {
              ...timeoutDetails,
              sideEffectUnknown: true,
            },
          },
        };
      }
      return {
        success: false,
        error:   { code: 'desktop_unavailable', message: error instanceof Error ? error.message : String(error) },
      };
    } finally {
      deadline.dispose();
    }
  }

  /** Retrieve a retained original result without redispatching the tool call. */
  async retrieveResult(
    ctx: ToolExecutionContext,
    category: string,
    tool: string,
    args: unknown,
  ): Promise<ToolResult> {
    const base = this.relayUrl.replace(/\/$/, '');
    const deviceId = ctx.device_id ?? this.options.deviceId;
    if (!deviceId) return { success: false, error: { code: 'desktop_unavailable', message: 'No Desktop device is assigned to this capability' } };
    const fingerprint = relayRequestFingerprint({ deviceId, userId: ctx.sub, ctx, category, tool, args });
    try {
      const response = await this.fetchImpl(
        `${ base }/v1/devices/${ encodeURIComponent(deviceId) }/tools/results/${ encodeURIComponent(ctx.request_id) }`,
        {
          method:   'GET',
          headers:  { Authorization: `Bearer ${ this.options.serviceToken }`, 'X-Sulla-Request-Fingerprint': fingerprint },
          redirect: 'error',
        },
      );
      const rawText = await response.text();
      return this.parseWireResponse(response.status, response.ok, rawText);
    } catch (error) {
      return { success: false, error: { code: 'desktop_unavailable', message: error instanceof Error ? error.message : String(error) } };
    }
  }

  private resolveLocalToolSessionHeader(category: string, twilioToolSession: unknown): string | undefined {
    const normalizedTwilioSession = this.targetPolicy.normalizeToolSession(twilioToolSession);
    if (
      !this.allowLocalToolSessionForwarding
      || !this.targetPolicy.isLocalRelayUrl(this.relayUrl)
      || !this.targetPolicy.isLocalToolSessionCategory(category)
      || normalizedTwilioSession === undefined
    ) {
      return undefined;
    }
    return normalizedTwilioSession;
  }

  private parseWireResponse(status: number, ok: boolean, rawText: string): ToolResult {
    const trimmed = rawText.trim();
    if (!trimmed) return this.toToolResult(status, ok, {});
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        success: false,
        error:   { code: 'invalid_response', message: `Relay returned invalid JSON (HTTP ${ status })` },
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        success: false,
        error:   { code: 'invalid_response', message: `Relay returned unexpected response (HTTP ${ status })` },
      };
    }
    return this.toToolResult(status, ok, parsed as { result?: ToolResult; error?: RelayError });
  }

  private toToolResult(status: number, ok: boolean, body: { result?: ToolResult; error?: RelayError }): ToolResult {
    if (body.error || !ok) {
      const error = body.error ?? { code: 'INTERNAL' as const, message: `Relay returned HTTP ${ status }` };
      const rawDetails = error.details && typeof error.details === 'object' && !Array.isArray(error.details)
        ? error.details as Record<string, unknown>
        : {};
      const details: Record<string, unknown> = {
        ...rawDetails,
        retryable: error.retryable !== undefined ? error.retryable === true : rawDetails.retryable === true,
        ...(error.sideEffectUnknown !== undefined && rawDetails.sideEffectUnknown === undefined
          ? { sideEffectUnknown: error.sideEffectUnknown }
          : {}),
      };
      return {
        success: false,
        error:   {
          code:    typeof error.code === 'string' && error.code ? error.code.toLowerCase() : 'internal',
          message: typeof error.message === 'string' && error.message ? error.message : `Relay returned HTTP ${ status }`,
          details,
        },
      };
    }
    if (!body.result) return { success: false, error: { code: 'invalid_response', message: 'Relay returned no tool result' } };
    return body.result;
  }
}
