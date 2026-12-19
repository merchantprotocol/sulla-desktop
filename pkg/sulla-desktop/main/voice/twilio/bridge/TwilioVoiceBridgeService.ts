// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type {
  SemanticEndOfTurn,
  SpeechToText,
} from '../../engine/VoiceEngines';
import {
  TwilioNumberWebhookGuard,
  type TwilioNumberApiAdapter,
  type TwilioNumberWebhookGuardOptions,
  type TwilioNumberWebhookSnapshot,
  type TwilioWebhookGuardLogger,
} from '../lifecycle/TwilioNumberWebhookGuard';
import {
  TwilioTunnelSupervisor,
  type TwilioTunnelLogger,
  type TwilioTunnelStartOptions,
  type TwilioTunnelStartResult,
  type TwilioTunnelUnexpectedExitInfo,
} from '../lifecycle/TwilioTunnelSupervisor';
import { TwilioVoiceShutdownRegistry } from '../lifecycle/TwilioVoiceShutdownRegistry';
import { HmacTwilioSignatureVerifier } from '../protocol/HmacTwilioSignatureVerifier';
import type { TwilioMediaStreamSession } from '../protocol/TwilioMediaStreamSession';
import {
  TwilioVoiceHttpServer,
  type TwilioVoiceHttpServerOptions,
  type TwilioVoiceServerAddress,
} from '../protocol/TwilioVoiceHttpServer';
import { TwilioVoiceSecurityGuard } from '../protocol/TwilioVoiceSecurityGuard';
import { TwilioVoiceTokenRedactor } from '../protocol/TwilioVoiceTokenRedactor';
import { TwilioVoiceTwimlBuilder } from '../protocol/TwilioVoiceTwimlBuilder';
import type {
  TwilioMediaFrameEvent,
  TwilioMediaMarkEvent,
  TwilioMediaStartEvent,
  TwilioVoiceBridgeControlPort,
  TwilioVoiceBridgeModelsReady,
  TwilioVoiceBridgeStartOptions,
  TwilioVoiceBridgeState,
  TwilioVoiceBridgeStatus,
  TwilioVoiceBridgeStopResult,
  TwilioVoiceCallStartOptions,
  TwilioVoiceCallStartResult,
  TwilioVoiceLogger,
  TwilioWebhookSignatureVerifier,
} from '../TwilioVoiceTypes';
import {
  TwilioCallSessionController,
  type TwilioCallChatRunnerPort,
  type TwilioCallVadPort,
} from './TwilioCallSessionController';
import {
  TwilioVoicePlaybackPacer,
  type TwilioPlaybackTtsPort,
  type TwilioPlaybackVoiceSessionPort,
} from './TwilioVoicePlaybackPacer';

const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const ACCOUNT_SID_PATTERN = /^AC[0-9a-fA-F]{32}$/;
const MAX_ALLOWED_CALLERS = 25;
const FORBIDDEN_POLICY_OVERRIDE_KEYS = Object.freeze([
  'allowedCallerE164',
  'allowedCallersE164',
  'allowedCallers',
  'voiceAllowedCallers',
  'voice_allowed_callers',
  'forwardToE164',
  'voiceForwardTo',
  'voice_forward_to',
] as const);
const VOICE_POLICY_IMMUTABLE_MESSAGE =
  'Voice caller allow-list and forwarding settings are configured owner-only in Integrations -> Twilio and cannot be overridden via tool arguments.';
const MISSING_ALLOWED_CALLERS_MESSAGE =
  'No authorized voice callers configured for this Twilio account. Set voice_allowed_callers in Integrations -> Twilio before starting the live voice bridge or placing an interactive voice call.';
const MULTIPLE_ALLOWED_CALLERS_TO_REQUIRED_MESSAGE =
  'Multiple authorized voice callers are configured; specify "to" matching one of the configured voice_allowed_callers in Integrations -> Twilio.';
const OUTBOUND_DESTINATION_FORBIDDEN_MESSAGE =
  'Outbound interactive voice call destination is not permitted by this Twilio account\'s voice_allowed_callers policy in Integrations -> Twilio.';
const MISSING_PHONE_NUMBER_MESSAGE =
  'No valid Twilio phone number configured for the live voice bridge. Configure default_from_number in Integrations -> Twilio or provide a valid E.164 phoneNumberE164.';
const MULTIPLE_ACCOUNTS_NO_ACTIVE_MESSAGE =
  'Multiple Twilio accounts are configured and no active account is selected; specify accountId or set an active Twilio account in Integrations -> Twilio.';

export interface TwilioBridgeAccountSummary {
  accountId: string;
  active?: boolean;
  connected?: boolean;
  usable?: boolean;
  account_sid?: string;
  default_from_number?: string;
  has_auth_token?: boolean;
  voice_allowed_callers?: readonly string[] | string;
  voice_forward_to?: string;
}

export interface TwilioBridgeConfigResponse {
  activeAccountId?: string;
  accounts: TwilioBridgeAccountSummary[];
}

export interface TwilioVoiceBridgeTwilioApi extends TwilioNumberApiAdapter {
  getConfig(accountId: string | undefined, caller: unknown): Promise<TwilioBridgeConfigResponse>;
  makeCall(
    input: {
      accountId?: string;
      from: string;
      to: string;
      url: string;
      method: 'POST';
      timeout?: number;
      statusCallback?: string;
    },
    caller: unknown,
  ): Promise<unknown>;
}

export interface TwilioTunnelSupervisorPort {
  start(localPort: number, options?: TwilioTunnelStartOptions): Promise<TwilioTunnelStartResult>;
  stop(): Promise<void>;
  isRunning(): boolean;
  getPublicOrigin(): string | null;
}

export interface TwilioVoiceHttpServerPort {
  start(): Promise<TwilioVoiceServerAddress>;
  stop(): Promise<void>;
  setCanonicalPublicOrigin(httpsOrigin: string): void;
  getCanonicalPublicHost(): string | null;
  getInboundWebhookUrl(): string;
  getOutboundWebhookUrl(outboundNonce: string): string;
  isRunning(): boolean;
}

export interface TwilioVoiceCallRuntime {
  vad: TwilioCallVadPort;
  semanticEndOfTurn?: SemanticEndOfTurn | null;
  stt: SpeechToText;
  tts: TwilioPlaybackTtsPort;
  chatTurnRunner: TwilioCallChatRunnerPort;
  voiceSession?: TwilioPlaybackVoiceSessionPort;
  dispose(): Promise<void> | void;
}

export interface TwilioVoiceRuntimeFactory {
  createSessionRuntime(options: {
    voiceId?: string;
    logger: TwilioVoiceLogger;
  }): Promise<TwilioVoiceCallRuntime> | TwilioVoiceCallRuntime;
  checkModelsReady?(): Promise<TwilioVoiceBridgeModelsReady> | TwilioVoiceBridgeModelsReady;
  disposeShared?(): Promise<void> | void;
}

export interface TwilioVoiceBridgeServiceOptions {
  twilioApi: TwilioVoiceBridgeTwilioApi;
  runtimeFactory: TwilioVoiceRuntimeFactory;
  createRestoreCaller?: (accountId: string | undefined, signal?: AbortSignal) => Promise<unknown>;
  createTunnelSupervisor?: (logger: TwilioVoiceLogger) => TwilioTunnelSupervisorPort;
  createHttpServer?: (options: TwilioVoiceHttpServerOptions) => TwilioVoiceHttpServerPort;
  createWebhookGuard?: (options: TwilioNumberWebhookGuardOptions) => TwilioNumberWebhookGuard;
  createSignatureVerifier?: (
    accountId: string | undefined,
    account: TwilioBridgeAccountSummary | undefined,
    authTokenForSignature?: string,
  ) => TwilioWebhookSignatureVerifier;
  shutdownRegistry?: TwilioVoiceShutdownRegistry;
  restoreTimeoutMs?: number;
  logger?: TwilioVoiceLogger;
  now?: () => number;
  createThreadId?: () => string;
}

type TwilioVariadicLogLevel = 'info' | 'warn' | 'error';

/**
 * Adapts a structured `TwilioVoiceLogger` (typically wrapped with
 * `TwilioVoiceTokenRedactor.wrapLogger`) to variadic logger ports such as
 * `TwilioTunnelLogger` and `TwilioWebhookGuardLogger` while preserving
 * message/metadata structure and secret redaction for single- and multi-arg calls.
 */
class TwilioVariadicLoggerAdapter implements TwilioTunnelLogger, TwilioWebhookGuardLogger {
  private readonly target: TwilioVoiceLogger;

  constructor(target: TwilioVoiceLogger) {
    this.target = target;
  }

  readonly info = (...args: unknown[]): void => {
    this.forward('info', args);
  };

  readonly warn = (...args: unknown[]): void => {
    this.forward('warn', args);
  };

  readonly error = (...args: unknown[]): void => {
    this.forward('error', args);
  };

  private forward(level: TwilioVariadicLogLevel, args: readonly unknown[]): void {
    if (args.length === 0 || !this.target[level]) {
      return;
    }

    const [first, ...rest] = args;
    const { message, meta } = TwilioVariadicLoggerAdapter.normalizeArgs(first, rest);
    if (meta !== undefined) {
      this.target[level]?.(message, meta);
    } else {
      this.target[level]?.(message);
    }
  }

  private static normalizeArgs(
    first: unknown,
    rest: readonly unknown[],
  ): { message: string; meta?: Record<string, unknown> } {
    if (typeof first === 'string') {
      const meta = TwilioVariadicLoggerAdapter.normalizeExtraArgs(rest);
      return meta !== undefined ? { message: first, meta } : { message: first };
    }

    if (first instanceof Error) {
      const message = first.message || first.name || 'Error';
      if (rest.length === 0) {
        return { message, meta: { error: first } };
      }
      if (
        rest.length === 1 &&
        TwilioVariadicLoggerAdapter.isPlainRecord(rest[0]) &&
        !Object.prototype.hasOwnProperty.call(rest[0], 'error')
      ) {
        return { message, meta: { ...rest[0], error: first } };
      }
      return { message, meta: { error: first, args: [...rest] } };
    }

    if (TwilioVariadicLoggerAdapter.isPlainRecord(first)) {
      if (rest.length === 0) {
        return { message: '', meta: first };
      }
      if (!Object.prototype.hasOwnProperty.call(first, 'extra')) {
        return { message: '', meta: { ...first, extra: [...rest] } };
      }
      return { message: '', meta: { args: [first, ...rest] } };
    }

    if (first instanceof URL) {
      const meta = TwilioVariadicLoggerAdapter.normalizeExtraArgs(rest);
      return meta !== undefined ? { message: first.toString(), meta } : { message: first.toString() };
    }

    if (first instanceof Date) {
      const meta = TwilioVariadicLoggerAdapter.normalizeExtraArgs(rest);
      return meta !== undefined ? { message: first.toISOString(), meta } : { message: first.toISOString() };
    }

    if (typeof first === 'object' && first !== null) {
      return {
        message: '',
        meta: rest.length === 0 ? { detail: first } : { args: [first, ...rest] },
      };
    }

    const message = String(first);
    const meta = TwilioVariadicLoggerAdapter.normalizeExtraArgs(rest);
    return meta !== undefined ? { message, meta } : { message };
  }

  private static normalizeExtraArgs(rest: readonly unknown[]): Record<string, unknown> | undefined {
    if (rest.length === 0) {
      return undefined;
    }

    if (rest.length === 1) {
      const single = rest[0];
      if (single === undefined) {
        return undefined;
      }
      if (TwilioVariadicLoggerAdapter.isPlainRecord(single)) {
        return single;
      }
      if (single instanceof Error) {
        return { error: single };
      }
      return { detail: single };
    }

    const [firstExtra, ...remaining] = rest;
    if (
      TwilioVariadicLoggerAdapter.isPlainRecord(firstExtra) &&
      !Object.prototype.hasOwnProperty.call(firstExtra, 'extra')
    ) {
      return { ...firstExtra, extra: remaining };
    }

    return { args: [...rest] };
  }

  private static isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return false;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }
}

/**
 * Orchestrates the live two-way Twilio Voice Bridge lifecycle:
 *
 * - Serializes start/stop transitions so double-start never spawns duplicate
 *   `cloudflared` processes and double-stop is strictly idempotent
 * - Pins a dedicated loopback HTTP/WS server + Cloudflare Quick Tunnel + fail-closed
 *   `TwilioVoiceSecurityGuard` + fail-safe `TwilioNumberWebhookGuard`
 * - Enforces outbound destination pinning before auto-starting the bridge or issuing
 *   a single-use outbound webhook nonce
 * - Routes authenticated Media Streams sessions into `TwilioCallSessionController`
 *   with session-scoped rapid-reconnect protection
 * - Never exposes raw `voiceUrl`, `webhookToken`, `outboundNonce`, `streamToken`,
 *   or credentials in status snapshots, results, logs, or errors
 */
export class TwilioVoiceBridgeService implements TwilioVoiceBridgeControlPort {
  public static readonly SHUTDOWN_HANDLER_ID = 'twilio-voice-bridge';
  private static readonly MAX_TRACKED_OUTBOUND_NONCES = 64;

  private readonly twilioApi: TwilioVoiceBridgeTwilioApi;
  private readonly runtimeFactory: TwilioVoiceRuntimeFactory;
  private readonly createRestoreCaller?: (accountId: string | undefined, signal?: AbortSignal) => Promise<unknown>;
  private readonly createTunnelSupervisor: (logger: TwilioVoiceLogger) => TwilioTunnelSupervisorPort;
  private readonly createHttpServer: (options: TwilioVoiceHttpServerOptions) => TwilioVoiceHttpServerPort;
  private readonly createWebhookGuard: (options: TwilioNumberWebhookGuardOptions) => TwilioNumberWebhookGuard;
  private readonly createSignatureVerifier?: (
    accountId: string | undefined,
    account: TwilioBridgeAccountSummary | undefined,
    authTokenForSignature?: string,
  ) => TwilioWebhookSignatureVerifier;
  private readonly shutdownRegistry: TwilioVoiceShutdownRegistry;
  private readonly restoreTimeoutMs?: number;
  private readonly rawLogger: TwilioVoiceLogger;
  private readonly now: () => number;
  private readonly createThreadId: () => string;
  private readonly registeredOutboundNonces: string[] = [];

  private lifecycleChain: Promise<void> = Promise.resolve();
  private state: TwilioVoiceBridgeState = 'stopped';

  private accountId?: string;
  private accountSid?: string;
  private phoneNumberE164?: string;
  private phoneNumberSid?: string;
  private allowedCallersE164?: string[];
  private forwardToE164?: string;
  private existingWebhookSnapshot?: TwilioNumberWebhookSnapshot;
  private boundThreadId?: string;
  private defaultAgentId?: string;
  private voiceId?: string;
  private publicHost?: string;
  private voiceFallbackVerified = false;
  private webhookNeedsRestore = false;
  private webhookRestoredOnDegrade = false;
  private startedAt?: string;
  private lastError?: string;
  private modelsReady?: TwilioVoiceBridgeModelsReady;

  private redactor: TwilioVoiceTokenRedactor = new TwilioVoiceTokenRedactor();
  private safeLogger: TwilioVoiceLogger;
  private securityGuard: TwilioVoiceSecurityGuard | null = null;
  private webhookGuard: TwilioNumberWebhookGuard | null = null;
  private httpServer: TwilioVoiceHttpServerPort | null = null;
  private tunnelSupervisor: TwilioTunnelSupervisorPort | null = null;
  private unregisterShutdown: (() => void) | null = null;

  private activeController: TwilioCallSessionController | null = null;
  private activeCallRuntime: TwilioVoiceCallRuntime | null = null;
  private activeSessionGeneration = 0;

  constructor(options: TwilioVoiceBridgeServiceOptions) {
    this.twilioApi = options.twilioApi;
    this.runtimeFactory = options.runtimeFactory;
    this.createRestoreCaller = options.createRestoreCaller;
    this.createTunnelSupervisor = options.createTunnelSupervisor
      ?? (logger => new TwilioTunnelSupervisor({ logger: new TwilioVariadicLoggerAdapter(logger) }));
    this.createHttpServer = options.createHttpServer ?? (serverOpts => new TwilioVoiceHttpServer(serverOpts));
    this.createWebhookGuard = options.createWebhookGuard ?? (guardOpts => new TwilioNumberWebhookGuard(guardOpts));
    this.createSignatureVerifier = options.createSignatureVerifier;
    this.shutdownRegistry = options.shutdownRegistry ?? TwilioVoiceShutdownRegistry.getInstance();
    this.restoreTimeoutMs = options.restoreTimeoutMs;
    this.rawLogger = options.logger ?? {};
    this.now = options.now ?? (() => Date.now());
    this.createThreadId = options.createThreadId ?? (() => `twilio-voice-${ crypto.randomUUID() }`);
    this.safeLogger = this.redactor.wrapLogger(this.rawLogger);
  }

  async startBridge(options: TwilioVoiceBridgeStartOptions, caller: unknown): Promise<TwilioVoiceBridgeStatus> {
    return this.withLifecycleLock(() => this.startBridgeLocked(options ?? {}, caller));
  }

  async stopBridge(reason?: string): Promise<TwilioVoiceBridgeStopResult> {
    return this.withLifecycleLock(() => this.stopBridgeLocked(reason));
  }

  getStatus(): TwilioVoiceBridgeStatus {
    const controller = this.activeController && !this.activeController.isDisposed()
      ? this.activeController
      : null;

    return {
      running: this.state === 'running',
      state: this.state,
      ...(this.accountId ? { accountId: this.accountId } : {}),
      ...(this.accountSid ? { accountSid: this.accountSid } : {}),
      ...(this.phoneNumberE164 ? { phoneNumberE164: this.phoneNumberE164 } : {}),
      ...(this.allowedCallersE164 && this.allowedCallersE164.length > 0
        ? { allowedCallersE164: [...this.allowedCallersE164] }
        : {}),
      ...(this.allowedCallersE164 && this.allowedCallersE164.length === 1
        ? { allowedCallerE164: this.allowedCallersE164[0] }
        : {}),
      ...(this.forwardToE164 ? { forwardToE164: this.forwardToE164 } : {}),
      ...(this.boundThreadId ? { boundThreadId: this.boundThreadId } : {}),
      ...(this.publicHost ? { publicHost: this.publicHost } : {}),
      voiceFallbackVerified: this.voiceFallbackVerified,
      ...(controller ? { activeCallSid: controller.getCallSid() } : {}),
      ...(controller ? { activeCallDirection: controller.getDirection() } : {}),
      activeCallsCount: controller ? 1 : 0,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.modelsReady ? { modelsReady: { ...this.modelsReady } } : {}),
    };
  }

  async startVoiceCall(options: TwilioVoiceCallStartOptions, caller: unknown): Promise<TwilioVoiceCallStartResult> {
    const opts = options ?? {};
    TwilioVoiceBridgeService.rejectPolicyOverrideArgs(opts);

    if (opts.to !== undefined && opts.to !== null && typeof opts.to !== 'string') {
      throw TwilioVoiceBridgeService.createStatusError(400, 'Outbound destination must be a valid E.164 phone number');
    }
    const requestedTo = typeof opts.to === 'string' && opts.to.trim()
      ? opts.to.trim()
      : undefined;
    if (requestedTo !== undefined && !E164_PATTERN.test(requestedTo)) {
      throw TwilioVoiceBridgeService.createStatusError(400, 'Outbound destination must be a valid E.164 phone number');
    }

    if (opts.from !== undefined && opts.from !== null && typeof opts.from !== 'string') {
      throw TwilioVoiceBridgeService.createStatusError(400, 'Outbound call "from" must be a valid E.164 phone number');
    }
    const requestedFrom = typeof opts.from === 'string' && opts.from.trim()
      ? opts.from.trim()
      : undefined;
    if (requestedFrom !== undefined && !E164_PATTERN.test(requestedFrom)) {
      throw TwilioVoiceBridgeService.createStatusError(400, 'Outbound call "from" must be a valid E.164 phone number');
    }

    const requestedAccountId = typeof opts.accountId === 'string' && opts.accountId.trim()
      ? opts.accountId.trim()
      : undefined;
    if (this.state === 'running' && requestedAccountId && this.accountId && requestedAccountId !== this.accountId) {
      throw TwilioVoiceBridgeService.createStatusError(
        409,
        'Outbound call accountId does not match the armed bridge account; stop the bridge first.',
      );
    }
    if (this.state === 'running' && requestedFrom && this.phoneNumberE164 && requestedFrom !== this.phoneNumberE164) {
      throw TwilioVoiceBridgeService.createStatusError(
        400,
        'Outbound call "from" number does not match the armed bridge phone number',
      );
    }

    let bridgeAutoStarted = false;
    if (this.state === 'running' && this.securityGuard) {
      const precheck = this.securityGuard.validateOutboundDestination(requestedTo);
      if (!precheck.ok) {
        throw TwilioVoiceBridgeService.createStatusError(precheck.statusCode, precheck.reason);
      }
    } else {
      // Fail closed against Vault policy BEFORE spinning up the bridge or tunnel.
      const config = await this.twilioApi.getConfig(requestedAccountId, caller);
      const selectedAccount = TwilioVoiceBridgeService.selectAccount(config, requestedAccountId);
      const allowedCallersE164 = TwilioVoiceBridgeService.normalizeAllowedCallers(
        selectedAccount?.voice_allowed_callers,
      );
      if (allowedCallersE164.length === 0) {
        throw TwilioVoiceBridgeService.createStatusError(400, MISSING_ALLOWED_CALLERS_MESSAGE);
      }
      if (requestedTo === undefined) {
        if (allowedCallersE164.length > 1) {
          throw TwilioVoiceBridgeService.createStatusError(400, MULTIPLE_ALLOWED_CALLERS_TO_REQUIRED_MESSAGE);
        }
      } else if (!allowedCallersE164.includes(requestedTo)) {
        throw TwilioVoiceBridgeService.createStatusError(403, OUTBOUND_DESTINATION_FORBIDDEN_MESSAGE);
      }

      await this.startBridge({
        accountId: requestedAccountId,
        phoneNumberE164: requestedFrom,
        threadId: opts.threadId,
        agentId: opts.agentId,
      }, caller);
      bridgeAutoStarted = true;
    }

    const securityGuard = this.securityGuard;
    const httpServer = this.httpServer;
    const pinnedFrom = this.phoneNumberE164;
    if (this.state !== 'running' || !securityGuard || !httpServer || !pinnedFrom) {
      throw new Error('Twilio voice bridge is not running');
    }

    if (requestedAccountId && this.accountId && requestedAccountId !== this.accountId) {
      throw TwilioVoiceBridgeService.createStatusError(
        409,
        'Outbound call accountId does not match the armed bridge account; stop the bridge first.',
      );
    }

    const validation = securityGuard.validateOutboundDestination(requestedTo);
    if (!validation.ok) {
      throw TwilioVoiceBridgeService.createStatusError(validation.statusCode, validation.reason);
    }

    const from = requestedFrom ?? pinnedFrom;
    if (from !== pinnedFrom) {
      throw TwilioVoiceBridgeService.createStatusError(
        400,
        'Outbound call "from" number does not match the armed bridge phone number',
      );
    }

    const threadId = typeof opts.threadId === 'string' && opts.threadId.trim()
      ? opts.threadId.trim()
      : (this.boundThreadId ?? this.createThreadId());
    if (typeof opts.agentId === 'string' && opts.agentId.trim()) {
      this.defaultAgentId = opts.agentId.trim();
    }

    const { nonce } = securityGuard.issueOutboundNonce(validation.normalizedTo, threadId);
    this.trackOutboundNonceSecret(nonce);
    const outboundWebhookUrl = httpServer.getOutboundWebhookUrl(nonce);

    let callResponse: unknown;
    try {
      callResponse = await this.twilioApi.makeCall(
        {
          accountId: requestedAccountId ?? this.accountId,
          from,
          to: validation.normalizedTo,
          url: outboundWebhookUrl,
          method: 'POST',
          ...(opts.timeoutSeconds !== undefined ? { timeout: opts.timeoutSeconds } : {}),
          ...(opts.statusCallback !== undefined ? { statusCallback: opts.statusCallback } : {}),
        },
        caller,
      );
    } catch (err) {
      const safeMessage = this.redactor.redactError(err);
      const statusCode = TwilioVoiceBridgeService.extractStatusCode(err);
      throw statusCode !== undefined
        ? TwilioVoiceBridgeService.createStatusError(statusCode, safeMessage)
        : new Error(safeMessage);
    }

    const record = TwilioVoiceBridgeService.asRecord(callResponse);
    const callSid = typeof record?.sid === 'string' ? record.sid : '';
    if (!callSid) {
      throw new Error('Twilio make_call did not return a CallSid');
    }
    const status = typeof record?.status === 'string' ? record.status : 'queued';

    return {
      ok: true,
      callSid,
      status,
      from,
      to: validation.normalizedTo,
      threadId,
      bridgeAutoStarted,
    };
  }

  private async startBridgeLocked(
    options: TwilioVoiceBridgeStartOptions,
    caller: unknown,
  ): Promise<TwilioVoiceBridgeStatus> {
    TwilioVoiceBridgeService.rejectPolicyOverrideArgs(options);

    const requestedAccountId = options.accountId?.trim() || undefined;
    const explicitPhoneNumber = options.phoneNumberE164?.trim() || undefined;
    if (explicitPhoneNumber !== undefined && !E164_PATTERN.test(explicitPhoneNumber)) {
      throw TwilioVoiceBridgeService.createStatusError(400, MISSING_PHONE_NUMBER_MESSAGE);
    }

    if (this.state === 'running') {
      const sameNumber = !explicitPhoneNumber || this.phoneNumberE164 === explicitPhoneNumber;
      const sameAccount = !requestedAccountId || this.accountId === requestedAccountId;
      if (sameNumber && sameAccount) {
        if (options.threadId?.trim()) {
          this.boundThreadId = options.threadId.trim();
        }
        if (options.agentId?.trim()) {
          this.defaultAgentId = options.agentId.trim();
        }
        if (options.voiceId?.trim()) {
          this.voiceId = options.voiceId.trim();
        }
        return this.getStatus();
      }
      throw new Error('Twilio voice bridge is already running with a different configuration; stop it first.');
    }

    if (this.state === 'degraded') {
      await this.stopBridgeLocked('restart-after-degraded');
    }

    this.state = 'starting';
    this.lastError = undefined;

    const redactor = new TwilioVoiceTokenRedactor();
    if (options.authTokenForSignature) {
      redactor.registerSecret(options.authTokenForSignature);
    }
    const safeLogger = redactor.wrapLogger(this.rawLogger);
    this.clearTrackedOutboundNonces();
    this.redactor = redactor;
    this.safeLogger = safeLogger;

    let httpServer: TwilioVoiceHttpServerPort | null = null;
    let tunnelSupervisor: TwilioTunnelSupervisorPort | null = null;
    let webhookGuard: TwilioNumberWebhookGuard | null = null;
    let resolvedPhoneNumberSid: string | undefined;
    let resolvedAccountId: string | undefined;
    let resolvedExistingWebhook: TwilioNumberWebhookSnapshot | undefined;
    let resolvedForwardToE164: string | undefined;
    let webhookArmAttempted = false;

    try {
      const config = await this.twilioApi.getConfig(requestedAccountId, caller);
      const selectedAccount = TwilioVoiceBridgeService.selectAccount(config, requestedAccountId);
      resolvedAccountId = selectedAccount?.accountId ?? requestedAccountId;

      const allowedCallersE164 = TwilioVoiceBridgeService.normalizeAllowedCallers(
        selectedAccount?.voice_allowed_callers,
      );
      if (allowedCallersE164.length === 0) {
        throw TwilioVoiceBridgeService.createStatusError(400, MISSING_ALLOWED_CALLERS_MESSAGE);
      }

      resolvedForwardToE164 = TwilioVoiceBridgeService.normalizeOptionalForwardTo(
        selectedAccount?.voice_forward_to,
      );

      const phoneNumberE164 = explicitPhoneNumber ?? selectedAccount?.default_from_number?.trim() ?? '';
      if (!phoneNumberE164 || !E164_PATTERN.test(phoneNumberE164)) {
        throw TwilioVoiceBridgeService.createStatusError(400, MISSING_PHONE_NUMBER_MESSAGE);
      }

      const candidateAccountSid = options.accountSid?.trim() || selectedAccount?.account_sid?.trim() || '';

      webhookGuard = this.createWebhookGuard({
        twilioApi: this.twilioApi,
        createRestoreCaller: this.createRestoreCaller,
        ...(resolvedForwardToE164 !== undefined ? { forwardToE164: resolvedForwardToE164 } : {}),
        restoreTimeoutMs: this.restoreTimeoutMs,
        logger: new TwilioVariadicLoggerAdapter(safeLogger),
      });

      const resolvedNumber = await webhookGuard.resolvePhoneNumberSid({
        accountId: resolvedAccountId,
        phoneNumberE164,
        caller,
      });
      resolvedPhoneNumberSid = resolvedNumber.phoneNumberSid;
      resolvedExistingWebhook = resolvedNumber.existingWebhook;

      const accountSid = candidateAccountSid || resolvedNumber.accountSid;
      if (!ACCOUNT_SID_PATTERN.test(accountSid)) {
        throw new Error('Could not resolve a valid Twilio AccountSid for the voice bridge.');
      }
      if (resolvedNumber.accountSid && resolvedNumber.accountSid !== accountSid) {
        throw new Error('Resolved Twilio phone number AccountSid does not match the configured account.');
      }

      const signatureVerifier = this.createSignatureVerifier
        ? this.createSignatureVerifier(resolvedAccountId, selectedAccount, options.authTokenForSignature)
        : new HmacTwilioSignatureVerifier(options.authTokenForSignature);
      if (selectedAccount?.has_auth_token === true && !signatureVerifier.isConfigured()) {
        throw new Error(
          'Twilio account has an Auth Token configured in Vault; X-Twilio-Signature verification is required before arming the voice bridge.',
        );
      }

      const securityGuard = new TwilioVoiceSecurityGuard({
        accountSid,
        phoneNumberE164,
        allowedCallersE164,
        ...(resolvedForwardToE164 !== undefined ? { forwardToE164: resolvedForwardToE164 } : {}),
        ...(resolvedExistingWebhook.nonTunnelVoiceUrl !== undefined
          ? {
            preservedVoiceUrl: resolvedExistingWebhook.nonTunnelVoiceUrl,
            preservedVoiceMethod: resolvedExistingWebhook.nonTunnelVoiceMethod,
          }
          : {}),
        signatureVerifier,
      });
      redactor.registerSecret(securityGuard.getWebhookToken());

      const twimlBuilder = new TwilioVoiceTwimlBuilder();
      httpServer = this.createHttpServer({
        securityGuard,
        twimlBuilder,
        onSessionConnected: session => this.handleSessionConnected(session),
        logger: safeLogger,
        redactor,
      });

      const boundAddress = await httpServer.start();

      tunnelSupervisor = this.createTunnelSupervisor(safeLogger);
      const tunnelResult = await tunnelSupervisor.start(boundAddress.port, {
        onUnexpectedExit: (info) => {
          void this.handleUnexpectedTunnelExit(info);
        },
      });

      httpServer.setCanonicalPublicOrigin(tunnelResult.publicOrigin);

      webhookArmAttempted = true;
      const armed = await webhookGuard.armVoiceWebhook({
        accountId: resolvedAccountId,
        phoneNumberSid: resolvedPhoneNumberSid,
        liveInboundWebhookUrl: httpServer.getInboundWebhookUrl(),
        caller,
        existingWebhook: resolvedExistingWebhook,
        ...(resolvedForwardToE164 !== undefined ? { forwardToE164: resolvedForwardToE164 } : {}),
      });

      const modelsReady = await this.probeModelsReady();

      this.accountId = resolvedAccountId;
      this.accountSid = accountSid;
      this.phoneNumberE164 = phoneNumberE164;
      this.phoneNumberSid = resolvedPhoneNumberSid;
      this.allowedCallersE164 = [...allowedCallersE164];
      this.forwardToE164 = resolvedForwardToE164;
      this.existingWebhookSnapshot = resolvedExistingWebhook;
      this.boundThreadId = options.threadId?.trim() || this.createThreadId();
      this.defaultAgentId = options.agentId?.trim() || undefined;
      this.voiceId = options.voiceId?.trim() || undefined;
      this.publicHost = httpServer.getCanonicalPublicHost() ?? undefined;
      this.voiceFallbackVerified = armed.voiceFallbackVerified;
      this.webhookNeedsRestore = true;
      this.webhookRestoredOnDegrade = false;
      this.startedAt = new Date(this.now()).toISOString();
      this.modelsReady = modelsReady;

      this.securityGuard = securityGuard;
      this.webhookGuard = webhookGuard;
      this.httpServer = httpServer;
      this.tunnelSupervisor = tunnelSupervisor;
      this.state = 'running';

      this.unregisterShutdown?.();
      this.unregisterShutdown = this.shutdownRegistry.register(
        TwilioVoiceBridgeService.SHUTDOWN_HANDLER_ID,
        () => this.stopBridge('desktop-shutdown').then(() => undefined),
      );

      safeLogger.info?.('[TwilioVoiceBridgeService] Voice bridge started', {
        accountId: this.accountId,
        phoneNumberE164: this.phoneNumberE164,
        publicHost: this.publicHost,
        voiceFallbackVerified: this.voiceFallbackVerified,
      });

      return this.getStatus();
    } catch (err) {
      if (webhookArmAttempted && webhookGuard && resolvedPhoneNumberSid) {
        await webhookGuard.restoreNumberWebhook({
          accountId: resolvedAccountId,
          phoneNumberSid: resolvedPhoneNumberSid,
          caller,
          reuseCaller: true,
          reason: 'bridge-start-rollback',
          existingWebhook: resolvedExistingWebhook,
          ...(resolvedForwardToE164 !== undefined ? { forwardToE164: resolvedForwardToE164 } : {}),
        }).catch(() => undefined);
      }

      if (tunnelSupervisor) {
        await tunnelSupervisor.stop().catch(() => undefined);
      }
      if (httpServer) {
        await httpServer.stop().catch(() => undefined);
      }

      this.clearRuntimeHandles();
      this.state = 'stopped';
      const safeError = redactor.redactError(err);
      this.lastError = safeError;
      safeLogger.error?.('[TwilioVoiceBridgeService] Failed to start voice bridge', { error: safeError });
      const statusCode = TwilioVoiceBridgeService.extractStatusCode(err);
      throw statusCode !== undefined
        ? TwilioVoiceBridgeService.createStatusError(statusCode, safeError)
        : new Error(safeError);
    }
  }

  private async stopBridgeLocked(reason?: string): Promise<TwilioVoiceBridgeStopResult> {
    const wasRunning = this.state === 'running' || this.state === 'degraded' || this.state === 'starting';

    if (
      !wasRunning &&
      !this.httpServer &&
      !this.tunnelSupervisor &&
      !this.activeController &&
      !this.activeCallRuntime
    ) {
      return {
        ok: true,
        wasRunning: false,
        voiceUrlRestored: false,
        tunnelStopped: true,
        activeCallsClosed: 0,
      };
    }

    this.state = 'stopping';
    let activeCallsClosed = 0;
    let voiceUrlRestored = false;
    let tunnelStopped = true;
    const warnings: string[] = [];

    const webhookGuard = this.webhookGuard;
    const phoneNumberSid = this.phoneNumberSid;
    const accountId = this.accountId;
    const httpServer = this.httpServer;
    const tunnelSupervisor = this.tunnelSupervisor;

    try {
      activeCallsClosed = await this.closeActiveCall(`Bridge stopping: ${ reason ?? 'stop' }`);

      try {
        await this.runtimeFactory.disposeShared?.();
      } catch (err) {
        warnings.push(`Runtime dispose error: ${ this.redactor.redactError(err) }`);
      }

      if (webhookGuard && phoneNumberSid && this.webhookNeedsRestore) {
        const restoreResult = await webhookGuard.restoreNumberWebhook({
          accountId,
          phoneNumberSid,
          reason: reason ?? 'bridge-stop',
          existingWebhook: this.existingWebhookSnapshot,
          ...(this.forwardToE164 !== undefined ? { forwardToE164: this.forwardToE164 } : {}),
        });
        voiceUrlRestored = restoreResult.restored;
        if (restoreResult.restored) {
          this.webhookNeedsRestore = false;
        } else if (restoreResult.error) {
          warnings.push(`Voice webhook restore failed: ${ this.redactor.redactString(restoreResult.error) }`);
        }
      } else if (this.webhookRestoredOnDegrade) {
        voiceUrlRestored = true;
      }

      if (httpServer) {
        try {
          await httpServer.stop();
        } catch (err) {
          warnings.push(`HTTP server stop error: ${ this.redactor.redactError(err) }`);
        }
      }
    } finally {
      if (tunnelSupervisor) {
        try {
          await tunnelSupervisor.stop();
        } catch (err) {
          tunnelStopped = false;
          warnings.push(`Tunnel stop error: ${ this.redactor.redactError(err) }`);
        }
      }

      try {
        this.unregisterShutdown?.();
      } catch {
        // Ignore registry unregister errors.
      }
      this.unregisterShutdown = null;

      this.clearTrackedOutboundNonces();
      this.clearRuntimeHandles();
      this.state = 'stopped';
    }

    const warning = warnings.length > 0 ? warnings.join('; ') : undefined;
    if (warning) {
      this.lastError = warning;
    }

    this.safeLogger.info?.('[TwilioVoiceBridgeService] Voice bridge stopped', {
      reason: reason ?? 'stop',
      wasRunning,
      voiceUrlRestored,
      tunnelStopped,
      activeCallsClosed,
      ...(warning ? { warning } : {}),
    });

    return {
      ok: true,
      wasRunning,
      voiceUrlRestored,
      tunnelStopped,
      activeCallsClosed,
      ...(warning ? { warning } : {}),
    };
  }

  private async handleUnexpectedTunnelExit(info: TwilioTunnelUnexpectedExitInfo): Promise<void> {
    await this.withLifecycleLock(async () => {
      if (this.state !== 'running') {
        return;
      }

      const safeReason = this.redactor.redactString(info.reason || 'cloudflared exited unexpectedly');
      this.state = 'degraded';
      this.lastError = safeReason;

      this.safeLogger.warn?.('[TwilioVoiceBridgeService] Tunnel exited unexpectedly; degrading bridge and restoring webhook', {
        code: info.code,
        signal: info.signal,
        reason: safeReason,
      });

      await this.closeActiveCall('Tunnel exited unexpectedly');

      if (this.webhookGuard && this.phoneNumberSid && this.webhookNeedsRestore) {
        const restoreResult = await this.webhookGuard.restoreNumberWebhook({
          accountId: this.accountId,
          phoneNumberSid: this.phoneNumberSid,
          reason: `tunnel-unexpected-exit: ${ safeReason }`,
          existingWebhook: this.existingWebhookSnapshot,
          ...(this.forwardToE164 !== undefined ? { forwardToE164: this.forwardToE164 } : {}),
        });
        if (restoreResult.restored) {
          this.webhookNeedsRestore = false;
          this.webhookRestoredOnDegrade = true;
        } else if (restoreResult.error) {
          this.lastError = `${ safeReason } (restore failed: ${ this.redactor.redactString(restoreResult.error) })`;
        }
      }

      if (this.httpServer) {
        await this.httpServer.stop().catch(() => undefined);
        this.httpServer = null;
      }
      this.publicHost = undefined;
    });
  }

  private handleSessionConnected(session: TwilioMediaStreamSession): void {
    if (this.state !== 'running') {
      session.close(1001, 'Voice bridge is not running');
      return;
    }

    const generation = ++this.activeSessionGeneration;
    const sessionId = session.getSessionId();
    const binding = session.getBinding();
    const threadId = binding.threadId?.trim() || this.boundThreadId || this.createThreadId();

    // Dispose any previous controller immediately before wiring the new session.
    const previousController = this.activeController;
    const previousRuntime = this.activeCallRuntime;
    this.activeController = null;
    this.activeCallRuntime = null;

    if (previousController && previousController.getSessionId() !== sessionId) {
      previousController.dispose('Replaced by newer Media Streams session');
    }
    if (previousRuntime) {
      void Promise.resolve(previousRuntime.dispose()).catch(() => undefined);
    }

    // Synchronously buffer early stream events while runtime initializes asynchronously.
    let bufferedStart: TwilioMediaStartEvent | null = null;
    const bufferedMedia: TwilioMediaFrameEvent[] = [];
    const bufferedMarks: TwilioMediaMarkEvent[] = [];
    let closedEarly = false;

    session.setHandlers({
      onStart: (event) => {
        bufferedStart = event;
      },
      onMedia: (event) => {
        if (bufferedMedia.length < 250) {
          bufferedMedia.push(event);
        }
      },
      onMark: (event) => {
        bufferedMarks.push(event);
      },
      onStop: () => {
        closedEarly = true;
      },
      onRejected: () => {
        closedEarly = true;
      },
      onError: () => {
        closedEarly = true;
      },
      onClose: () => {
        closedEarly = true;
      },
    });

    void this.attachControllerToSession(
      session,
      generation,
      threadId,
      () => ({
        start: bufferedStart,
        media: bufferedMedia,
        marks: bufferedMarks,
        closedEarly,
      }),
    );
  }

  private async attachControllerToSession(
    session: TwilioMediaStreamSession,
    generation: number,
    threadId: string,
    readBuffered: () => {
      start: TwilioMediaStartEvent | null;
      media: TwilioMediaFrameEvent[];
      marks: TwilioMediaMarkEvent[];
      closedEarly: boolean;
    },
  ): Promise<void> {
    let runtime: TwilioVoiceCallRuntime;
    try {
      runtime = await this.runtimeFactory.createSessionRuntime({
        voiceId: this.voiceId,
        logger: this.safeLogger,
      });
    } catch (err) {
      this.safeLogger.error?.('[TwilioVoiceBridgeService] Failed to initialize call voice runtime', {
        sessionId: session.getSessionId(),
        error: this.redactor.redactError(err),
      });
      session.close(1011, 'Voice runtime unavailable');
      return;
    }

    const buffered = readBuffered();

    // Guard against rapid reconnect, early hangup, or bridge stop while runtime initialized.
    if (
      generation !== this.activeSessionGeneration ||
      this.state !== 'running' ||
      session.isClosed() ||
      buffered.closedEarly
    ) {
      await Promise.resolve(runtime.dispose()).catch(() => undefined);
      if (!session.isClosed()) {
        session.close(1001, 'Superseded Media Streams session');
      }
      return;
    }

    const playbackPacer = new TwilioVoicePlaybackPacer({
      session,
      tts: runtime.tts,
      voiceSession: runtime.voiceSession,
      logger: this.safeLogger,
    });

    const controller = new TwilioCallSessionController({
      session,
      vad: runtime.vad,
      semanticEndOfTurn: runtime.semanticEndOfTurn,
      stt: runtime.stt,
      chatTurnRunner: runtime.chatTurnRunner,
      playbackPacer,
      voiceSession: runtime.voiceSession,
      threadId,
      defaultAgentId: this.defaultAgentId,
      logger: this.safeLogger,
      onDisposed: (info) => {
        if (this.activeController?.getSessionId() === info.sessionId) {
          this.activeController = null;
        }
        if (this.activeCallRuntime === runtime) {
          this.activeCallRuntime = null;
        }
        void Promise.resolve(runtime.dispose()).catch(() => undefined);
      },
    });

    this.activeController = controller;
    this.activeCallRuntime = runtime;
    controller.replayBufferedEvents(buffered);
  }

  private async closeActiveCall(reason: string): Promise<number> {
    this.activeSessionGeneration += 1;
    const controller = this.activeController;
    const runtime = this.activeCallRuntime;
    this.activeController = null;
    this.activeCallRuntime = null;

    let closed = 0;
    if (controller && !controller.isDisposed()) {
      closed = 1;
      controller.dispose(reason);
    }

    if (runtime) {
      await Promise.resolve(runtime.dispose()).catch(() => undefined);
    }

    return closed;
  }

  private async probeModelsReady(): Promise<TwilioVoiceBridgeModelsReady | undefined> {
    if (!this.runtimeFactory.checkModelsReady) {
      return undefined;
    }
    try {
      return await this.runtimeFactory.checkModelsReady();
    } catch {
      return undefined;
    }
  }

  private trackOutboundNonceSecret(nonce: string): void {
    this.redactor.registerSecret(nonce);
    this.registeredOutboundNonces.push(nonce);
    while (this.registeredOutboundNonces.length > TwilioVoiceBridgeService.MAX_TRACKED_OUTBOUND_NONCES) {
      const oldest = this.registeredOutboundNonces.shift();
      if (oldest) {
        this.redactor.unregisterSecret(oldest);
      }
    }
  }

  private clearTrackedOutboundNonces(): void {
    while (this.registeredOutboundNonces.length > 0) {
      const nonce = this.registeredOutboundNonces.shift();
      if (nonce) {
        this.redactor.unregisterSecret(nonce);
      }
    }
  }

  private clearRuntimeHandles(): void {
    this.clearTrackedOutboundNonces();
    this.securityGuard = null;
    this.webhookGuard = null;
    this.httpServer = null;
    this.tunnelSupervisor = null;
    this.accountId = undefined;
    this.accountSid = undefined;
    this.phoneNumberE164 = undefined;
    this.phoneNumberSid = undefined;
    this.allowedCallersE164 = undefined;
    this.forwardToE164 = undefined;
    this.existingWebhookSnapshot = undefined;
    this.boundThreadId = undefined;
    this.defaultAgentId = undefined;
    this.voiceId = undefined;
    this.publicHost = undefined;
    this.voiceFallbackVerified = false;
    this.webhookNeedsRestore = false;
    this.webhookRestoredOnDegrade = false;
    this.startedAt = undefined;
  }

  private async withLifecycleLock<T>(operation: () => Promise<T>): Promise<T> {
    const prior = this.lifecycleChain;
    let release!: () => void;
    this.lifecycleChain = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prior.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private static selectAccount(
    config: TwilioBridgeConfigResponse,
    requestedAccountId: string | undefined,
  ): TwilioBridgeAccountSummary | undefined {
    const accounts = Array.isArray(config?.accounts) ? config.accounts : [];
    if (requestedAccountId) {
      const matched = accounts.find(acc => acc.accountId === requestedAccountId);
      if (!matched) {
        throw new Error(`Twilio account "${ requestedAccountId }" was not found.`);
      }
      return matched;
    }
    if (config?.activeAccountId) {
      const byActiveId = accounts.find(acc => acc.accountId === config.activeAccountId);
      if (byActiveId) return byActiveId;
    }
    const activeAccount = accounts.find(acc => acc.active === true);
    if (activeAccount) {
      return activeAccount;
    }
    if (accounts.length === 1) {
      return accounts[0];
    }
    if (accounts.length > 1) {
      throw TwilioVoiceBridgeService.createStatusError(400, MULTIPLE_ACCOUNTS_NO_ACTIVE_MESSAGE);
    }
    return undefined;
  }

  private static rejectPolicyOverrideArgs(rawOptions: unknown): void {
    const record = TwilioVoiceBridgeService.asRecord(rawOptions);
    if (!record) {
      return;
    }
    for (const key of FORBIDDEN_POLICY_OVERRIDE_KEYS) {
      const value = record[key];
      if (value === undefined || value === null) {
        continue;
      }
      if (typeof value === 'string' && value.trim().length === 0) {
        continue;
      }
      throw TwilioVoiceBridgeService.createStatusError(403, VOICE_POLICY_IMMUTABLE_MESSAGE);
    }
  }

  private static normalizeAllowedCallers(raw: readonly string[] | string | undefined): string[] {
    if (raw === undefined || raw === null) {
      return [];
    }

    let rawItems: unknown[];
    if (typeof raw === 'string') {
      const trimmedRaw = raw.trim();
      if (trimmedRaw.length === 0) {
        return [];
      }
      rawItems = trimmedRaw.split(',');
    } else if (Array.isArray(raw)) {
      if (raw.length === 0) {
        return [];
      }
      rawItems = [...raw];
    } else {
      throw TwilioVoiceBridgeService.createStatusError(
        400,
        'Invalid voice_allowed_callers configuration in Integrations -> Twilio.',
      );
    }

    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawItems) {
      if (typeof entry !== 'string') {
        throw TwilioVoiceBridgeService.createStatusError(
          400,
          'Invalid E.164 phone number in Twilio account voice_allowed_callers configuration in Integrations -> Twilio.',
        );
      }
      const trimmed = entry.trim();
      if (!trimmed || !E164_PATTERN.test(trimmed)) {
        throw TwilioVoiceBridgeService.createStatusError(
          400,
          'Invalid E.164 phone number in Twilio account voice_allowed_callers configuration in Integrations -> Twilio.',
        );
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        normalized.push(trimmed);
        if (normalized.length > MAX_ALLOWED_CALLERS) {
          throw TwilioVoiceBridgeService.createStatusError(
            400,
            `Invalid voice_allowed_callers configuration in Integrations -> Twilio: at most ${ MAX_ALLOWED_CALLERS } authorized callers are supported.`,
          );
        }
      }
    }
    return normalized;
  }

  private static normalizeOptionalForwardTo(raw: string | undefined): string | undefined {
    if (raw === undefined || raw === null) {
      return undefined;
    }
    if (typeof raw !== 'string') {
      throw TwilioVoiceBridgeService.createStatusError(
        400,
        'Invalid voice_forward_to configuration in Integrations -> Twilio.',
      );
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    if (!E164_PATTERN.test(trimmed)) {
      throw TwilioVoiceBridgeService.createStatusError(
        400,
        'Invalid E.164 phone number in Twilio account voice_forward_to configuration in Integrations -> Twilio.',
      );
    }
    return trimmed;
  }

  private static createStatusError(statusCode: number, message: string): Error & { statusCode: number } {
    const err = new Error(message) as Error & { statusCode: number };
    err.statusCode = statusCode;
    return err;
  }

  private static extractStatusCode(error: unknown): number | undefined {
    if (!error || typeof error !== 'object') {
      return undefined;
    }
    const candidate = (error as { statusCode?: unknown; status?: unknown }).statusCode
      ?? (error as { status?: unknown }).status;
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599) {
      return candidate;
    }
    return undefined;
  }

  private static asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  }
}
