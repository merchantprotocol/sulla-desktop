// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Shared immutable defaults and limits for the Epic F live two-way Twilio
 * voice bridge.
 */
export class TwilioVoiceDefaults {
  static readonly DEFAULT_FORWARD_TIMEOUT_SECONDS = 30;
  static readonly DEFAULT_OUTBOUND_NONCE_TTL_MS = 90_000;
  static readonly DEFAULT_STREAM_TOKEN_TTL_MS = 45_000;
  static readonly DEFAULT_WS_START_TIMEOUT_MS = 5_000;
  static readonly MAX_WEBHOOK_BODY_BYTES = 16_384;
  static readonly MAX_WS_PAYLOAD_BYTES = 65_536;
  static readonly DEFAULT_LOOPBACK_HOST = '127.0.0.1';
  static readonly DEFAULT_TOKEN_BYTES = 32;
  static readonly MIN_TOKEN_BYTES = 24;

  private static readonly E164_RE = /^\+[1-9]\d{6,14}$/;
  private static readonly MIN_FORWARD_TIMEOUT_SECONDS = 1;
  private static readonly MAX_FORWARD_TIMEOUT_SECONDS = 600;

  private constructor() {}

  static buildForwardTwimletUrl(
    forwardToE164: string,
    timeoutSeconds: number = TwilioVoiceDefaults.DEFAULT_FORWARD_TIMEOUT_SECONDS,
  ): string {
    if (typeof forwardToE164 !== 'string' || !TwilioVoiceDefaults.E164_RE.test(forwardToE164)) {
      throw new Error('forwardToE164 must be a valid E.164 phone number');
    }
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < TwilioVoiceDefaults.MIN_FORWARD_TIMEOUT_SECONDS ||
      timeoutSeconds > TwilioVoiceDefaults.MAX_FORWARD_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `timeoutSeconds must be an integer between ${ TwilioVoiceDefaults.MIN_FORWARD_TIMEOUT_SECONDS } and ${ TwilioVoiceDefaults.MAX_FORWARD_TIMEOUT_SECONDS }`,
      );
    }
    return `https://twimlets.com/forward?PhoneNumber=${ encodeURIComponent(forwardToE164) }&Timeout=${ timeoutSeconds }`;
  }
}

export type TwilioVoiceCallDirection = 'inbound' | 'outbound';

export type TwilioVoiceBridgeState = 'stopped' | 'starting' | 'running' | 'stopping' | 'degraded';

export interface TwilioVoiceBridgeModelsReady {
  silero: boolean;
  smartTurn: boolean;
  whisper: boolean;
  kokoro: boolean;
}

export interface TwilioVoiceBridgeStartOptions {
  accountId?: string;
  accountSid?: string;
  phoneNumberE164?: string;
  /** Forbidden owner-only Vault policy override; rejected with HTTP 403 if supplied. */
  allowedCallerE164?: string;
  /** Forbidden owner-only Vault policy override; rejected with HTTP 403 if supplied. */
  forwardToE164?: string;
  threadId?: string;
  agentId?: string;
  voiceId?: string;
  authTokenForSignature?: string;
}

/**
 * Public, non-secret status snapshot for the Twilio voice bridge.
 * Never includes raw voiceUrl, webhookToken, outboundNonce, streamToken, or credentials.
 */
export interface TwilioVoiceBridgeStatus {
  running: boolean;
  state: TwilioVoiceBridgeState;
  accountId?: string;
  accountSid?: string;
  phoneNumberE164?: string;
  allowedCallersE164?: string[];
  allowedCallerE164?: string;
  forwardToE164?: string;
  boundThreadId?: string;
  publicHost?: string;
  voiceFallbackVerified: boolean;
  activeCallSid?: string;
  activeCallDirection?: TwilioVoiceCallDirection;
  activeCallsCount: number;
  startedAt?: string;
  lastError?: string;
  modelsReady?: TwilioVoiceBridgeModelsReady;
}

export interface TwilioVoiceCallStartOptions {
  to?: string;
  from?: string;
  accountId?: string;
  threadId?: string;
  agentId?: string;
  timeoutSeconds?: number;
  statusCallback?: string;
}

/**
 * Public, non-secret result returned when starting an outbound Twilio voice call.
 * Never includes secret webhook URLs, nonces, or stream tokens.
 */
export interface TwilioVoiceCallStartResult {
  ok: boolean;
  callSid: string;
  status: string;
  from: string;
  to: string;
  threadId: string;
  bridgeAutoStarted: boolean;
}

export interface TwilioVoiceBridgeStopResult {
  ok: boolean;
  wasRunning: boolean;
  voiceUrlRestored: boolean;
  tunnelStopped: boolean;
  activeCallsClosed: number;
  warning?: string;
}

/**
 * Frozen Wave 1 control port consumed by Wave 2 orchestration and tool layers.
 */
export interface TwilioVoiceBridgeControlPort {
  startBridge(options: TwilioVoiceBridgeStartOptions, caller: unknown): Promise<TwilioVoiceBridgeStatus>;
  stopBridge(reason?: string): Promise<TwilioVoiceBridgeStopResult>;
  getStatus(): TwilioVoiceBridgeStatus;
  startVoiceCall(options: TwilioVoiceCallStartOptions, caller: unknown): Promise<TwilioVoiceCallStartResult>;
}

export interface TwilioWebhookSignatureVerifyInput {
  url: string;
  params: Record<string, string>;
  signatureHeader: string | undefined;
}

export interface TwilioWebhookSignatureVerifier {
  isConfigured(): boolean;
  verify(input: TwilioWebhookSignatureVerifyInput): Promise<boolean> | boolean;
}

export interface TwilioVoiceLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface TwilioMediaConnectedEvent {
  event: 'connected';
  protocol?: string;
  version?: string;
}

export interface TwilioMediaStartFormat {
  encoding: string;
  sampleRate: number;
  channels: number;
}

export interface TwilioMediaStartPayload {
  streamSid: string;
  accountSid: string;
  callSid: string;
  tracks?: string[];
  customParameters?: Record<string, string>;
  mediaFormat?: TwilioMediaStartFormat;
}

export interface TwilioMediaStartEvent {
  event: 'start';
  sequenceNumber?: string;
  streamSid: string;
  start: TwilioMediaStartPayload;
}

export interface TwilioMediaFramePayload {
  track?: string;
  chunk?: string;
  timestamp?: string;
  payload: string;
}

export interface TwilioMediaFrameEvent {
  event: 'media';
  sequenceNumber?: string;
  streamSid: string;
  media: TwilioMediaFramePayload;
}

export interface TwilioMediaMarkEvent {
  event: 'mark';
  sequenceNumber?: string;
  streamSid: string;
  mark: {
    name: string;
  };
}

export interface TwilioMediaDtmfEvent {
  event: 'dtmf';
  sequenceNumber?: string;
  streamSid: string;
  dtmf: {
    track?: string;
    digit: string;
  };
}

export interface TwilioMediaStopEvent {
  event: 'stop';
  sequenceNumber?: string;
  streamSid: string;
  stop: {
    accountSid: string;
    callSid: string;
  };
}

export type TwilioInboundWsEvent =
  | TwilioMediaConnectedEvent
  | TwilioMediaStartEvent
  | TwilioMediaFrameEvent
  | TwilioMediaMarkEvent
  | TwilioMediaDtmfEvent
  | TwilioMediaStopEvent;

export interface TwilioStreamTokenBinding {
  callSid: string;
  accountSid: string;
  direction: TwilioVoiceCallDirection;
  from: string;
  to: string;
  threadId?: string;
  issuedAt: number;
  expiresAt: number;
}
