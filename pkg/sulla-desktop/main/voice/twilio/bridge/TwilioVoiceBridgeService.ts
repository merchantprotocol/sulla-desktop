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
} from '../lifecycle/TwilioNumberWebhookGuard';
import {
  TwilioTunnelSupervisor,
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
import {
  TwilioVoiceDefaults,
  type TwilioMediaFrameEvent,
  type TwilioMediaMarkEvent,
  type TwilioMediaStartEvent,
  type TwilioVoiceBridgeControlPort,
  type TwilioVoiceBridgeModelsReady,
  type TwilioVoiceBridgeStartOptions,
  type TwilioVoiceBridgeState,
  type TwilioVoiceBridgeStatus,
  type TwilioVoiceBridgeStopResult,
  type TwilioVoiceCallStartOptions,
  type TwilioVoiceCallStartResult,
  type TwilioVoiceLogger,
  type TwilioWebhookSignatureVerifier,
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

export interface TwilioBridgeAccountSummary {
  accountId: string;
  active?: boolean;
  connected?: boolean;
  usable?: boolean;
  account_sid?: string;
  default_from_number?: string;
  has_auth_token?: boolean;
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
  pinnedAllowedCallerE164?: string;
  pinnedForwardToE164?: string;
  shutdownRegistry?: TwilioVoiceShutdownRegistry;
  canonicalForwardUrl?: string;
  restoreTimeoutMs?: number;
  logger?: TwilioVoiceLogger;
  now?: () => number;
  createThreadId?: () => string;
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
  private readonly pinnedAllowedCallerE164?: string;
  private readonly pinnedForwardToE164: string;
  private readonly shutdownRegistry: TwilioVoiceShutdownRegistry;
  private readonly canonicalForwardUrl: string;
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
  private allowedCallerE164?: string;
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
    let pinnedAllowedCallerE164: string | undefined;
    if (options.pinnedAllowedCallerE164 !== undefined) {
      const trimmed = options.pinnedAllowedCallerE164.trim();
      if (!E164_PATTERN.test(trimmed)) {
        throw new Error('Invalid pinnedAllowedCallerE164 format');
      }
      pinnedAllowedCallerE164 = trimmed;
    }
    const pinnedForwardToE164 = options.pinnedForwardToE164 !== undefined
      ? options.pinnedForwardToE164.trim()
      : TwilioVoiceDefaults.DEFAULT_ALLOWED_CALLER_E164;
    if (!E164_PATTERN.test(pinnedForwardToE164)) {
      throw new Error('Invalid pinnedForwardToE164 format');
    }

    this.twilioApi = options.twilioApi;
    this.runtimeFactory = options.runtimeFactory;
    this.createRestoreCaller = options.createRestoreCaller;
    this.createTunnelSupervisor = options.createTunnelSupervisor ?? (logger => new TwilioTunnelSupervisor({ logger }));
    this.createHttpServer = options.createHttpServer ?? (serverOpts => new TwilioVoiceHttpServer(serverOpts));
    this.createWebhookGuard = options.createWebhookGuard ?? (guardOpts => new TwilioNumberWebhookGuard(guardOpts));
    this.createSignatureVerifier = options.createSignatureVerifier;
    this.pinnedAllowedCallerE164 = pinnedAllowedCallerE164;
    this.pinnedForwardToE164 = pinnedForwardToE164;
    this.shutdownRegistry = options.shutdownRegistry ?? TwilioVoiceShutdownRegistry.getInstance();
    this.canonicalForwardUrl = options.canonicalForwardUrl ?? TwilioVoiceDefaults.CANONICAL_FORWARD_TWIMLET_URL;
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
      ...(this.allowedCallerE164 ? { allowedCallerE164: this.allowedCallerE164 } : {}),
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
    const expectedAllowedCaller =
      this.pinnedAllowedCallerE164 ??
      (this.state === 'running' && this.allowedCallerE164
        ? this.allowedCallerE164
        : TwilioVoiceDefaults.DEFAULT_ALLOWED_CALLER_E164);
    const requestedTo = typeof opts.to === 'string' && opts.to.trim()
      ? opts.to.trim()
      : expectedAllowedCaller;

    if (!E164_PATTERN.test(requestedTo)) {
      throw new Error('Outbound destination must be a valid E.164 phone number');
    }

    if (
      requestedTo !== expectedAllowedCaller ||
      (this.state === 'running' && this.allowedCallerE164 && requestedTo !== this.allowedCallerE164)
    ) {
      const err = new Error('Outbound destination is not authorized for the pinned caller') as Error & { statusCode: number };
      err.statusCode = 403;
      throw err;
    }

    const requestedAccountId = typeof opts.accountId === 'string' && opts.accountId.trim()
      ? opts.accountId.trim()
      : undefined;
    if (this.state === 'running' && requestedAccountId && this.accountId && requestedAccountId !== this.accountId) {
      throw new Error('Outbound call accountId does not match the armed bridge account; stop the bridge first.');
    }

    let bridgeAutoStarted = false;
    if (this.state !== 'running') {
      await this.startBridge({
        accountId: requestedAccountId,
        phoneNumberE164: opts.from,
        allowedCallerE164: expectedAllowedCaller,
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
      throw new Error('Outbound call accountId does not match the armed bridge account; stop the bridge first.');
    }

    const validation = securityGuard.validateOutboundDestination(requestedTo);
    if (!validation.ok) {
      throw new Error(validation.reason);
    }

    const from = typeof opts.from === 'string' && opts.from.trim() ? opts.from.trim() : pinnedFrom;
    if (from !== pinnedFrom) {
      throw new Error('Outbound call "from" number does not match the armed bridge phone number');
    }

    const threadId = typeof opts.threadId === 'string' && opts.threadId.trim()
      ? opts.threadId.trim()
      : (this.boundThreadId ?? this.createThreadId());
    if (typeof opts.agentId === 'string' && opts.agentId.trim()) {
      this.defaultAgentId = opts.agentId.trim();
    }

    const { nonce } = securityGuard.issueOutboundNonce({ threadId });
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
      throw new Error(this.redactor.redactError(err));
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
    const requestedAllowedCaller = options.allowedCallerE164?.trim();
    if (
      this.pinnedAllowedCallerE164 !== undefined &&
      requestedAllowedCaller &&
      requestedAllowedCaller !== this.pinnedAllowedCallerE164
    ) {
      const err = new Error('allowedCallerE164 does not match the pinned authorized caller.') as Error & { statusCode: number };
      err.statusCode = 403;
      throw err;
    }

    const phoneNumberE164 = options.phoneNumberE164?.trim() || TwilioVoiceDefaults.DEFAULT_BUSINESS_NUMBER_E164;
    const allowedCallerE164 =
      this.pinnedAllowedCallerE164 ?? (requestedAllowedCaller || TwilioVoiceDefaults.DEFAULT_ALLOWED_CALLER_E164);
    const requestedAccountId = options.accountId?.trim() || undefined;

    if (this.state === 'running') {
      const sameNumber = this.phoneNumberE164 === phoneNumberE164;
      const sameAllowed = this.allowedCallerE164 === allowedCallerE164;
      const sameAccount = !requestedAccountId || this.accountId === requestedAccountId;
      if (sameNumber && sameAllowed && sameAccount) {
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
    let webhookArmed = false;

    try {
      const config = await this.twilioApi.getConfig(requestedAccountId, caller);
      const selectedAccount = TwilioVoiceBridgeService.selectAccount(config, requestedAccountId);
      resolvedAccountId = selectedAccount?.accountId ?? requestedAccountId;

      const candidateAccountSid = options.accountSid?.trim() || selectedAccount?.account_sid?.trim() || '';

      webhookGuard = this.createWebhookGuard({
        twilioApi: this.twilioApi,
        createRestoreCaller: this.createRestoreCaller,
        canonicalForwardUrl: this.canonicalForwardUrl,
        restoreTimeoutMs: this.restoreTimeoutMs,
        logger: safeLogger,
      });

      const resolvedNumber = await webhookGuard.resolvePhoneNumberSid({
        accountId: resolvedAccountId,
        phoneNumberE164,
        caller,
      });
      resolvedPhoneNumberSid = resolvedNumber.phoneNumberSid;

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
        allowedCallerE164,
        forwardToE164: this.pinnedForwardToE164,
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

      const armed = await webhookGuard.armVoiceWebhook({
        accountId: resolvedAccountId,
        phoneNumberSid: resolvedPhoneNumberSid,
        liveInboundWebhookUrl: httpServer.getInboundWebhookUrl(),
        caller,
      });
      webhookArmed = true;

      const modelsReady = await this.probeModelsReady();

      this.accountId = resolvedAccountId;
      this.accountSid = accountSid;
      this.phoneNumberE164 = phoneNumberE164;
      this.phoneNumberSid = resolvedPhoneNumberSid;
      this.allowedCallerE164 = allowedCallerE164;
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
      if (webhookArmed && webhookGuard && resolvedPhoneNumberSid) {
        await webhookGuard.restoreToForwardUrl({
          accountId: resolvedAccountId,
          phoneNumberSid: resolvedPhoneNumberSid,
          caller,
          reuseCaller: true,
          reason: 'bridge-start-rollback',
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
      throw new Error(safeError);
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
        const restoreResult = await webhookGuard.restoreToForwardUrl({
          accountId,
          phoneNumberSid,
          reason: reason ?? 'bridge-stop',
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
        const restoreResult = await this.webhookGuard.restoreToForwardUrl({
          accountId: this.accountId,
          phoneNumberSid: this.phoneNumberSid,
          reason: `tunnel-unexpected-exit: ${ safeReason }`,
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
    this.allowedCallerE164 = undefined;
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
    return accounts.find(acc => acc.active) ?? accounts.find(acc => acc.usable) ?? accounts[0];
  }

  private static asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  }
}
