// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type TwilioVoiceBridgePortDirection = 'inbound' | 'outbound';

export type TwilioVoiceBridgePortState = 'stopped' | 'starting' | 'running' | 'stopping' | 'degraded';

export interface TwilioVoiceBridgePortModelsReady {
  silero: boolean;
  smartTurn: boolean;
  whisper: boolean;
  kokoro: boolean;
}

export interface TwilioVoiceBridgePortStartOptions {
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
 * Public, non-secret status snapshot for the live Twilio voice bridge.
 * Never includes raw voiceUrl, webhookToken, outboundNonce, streamToken, or credentials.
 */
export interface TwilioVoiceBridgePortStatus {
  running: boolean;
  state: TwilioVoiceBridgePortState;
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
  activeCallDirection?: TwilioVoiceBridgePortDirection;
  activeCallsCount: number;
  startedAt?: string;
  lastError?: string;
  modelsReady?: TwilioVoiceBridgePortModelsReady;
}

export interface TwilioVoiceBridgePortCallStartOptions {
  to?: string;
  from?: string;
  accountId?: string;
  threadId?: string;
  agentId?: string;
  timeoutSeconds?: number;
  statusCallback?: string;
}

/**
 * Public, non-secret result returned when starting an outbound live Twilio voice call.
 */
export interface TwilioVoiceBridgePortCallStartResult {
  ok: boolean;
  callSid: string;
  status: string;
  from: string;
  to: string;
  threadId: string;
  bridgeAutoStarted: boolean;
}

export interface TwilioVoiceBridgePortStopResult {
  ok: boolean;
  wasRunning: boolean;
  voiceUrlRestored: boolean;
  tunnelStopped: boolean;
  activeCallsClosed: number;
  warning?: string;
}

/**
 * Agent-side control port structurally identical to `TwilioVoiceBridgeControlPort`
 * in Desktop main, keeping `pkg/sulla-desktop/agent/**` free of `@pkg/main/*`
 * imports so the standalone `sulla-tools` container image stays decoupled.
 */
export interface TwilioVoiceBridgePort {
  startBridge(options: TwilioVoiceBridgePortStartOptions, caller: unknown): Promise<TwilioVoiceBridgePortStatus>;
  stopBridge(reason?: string): Promise<TwilioVoiceBridgePortStopResult>;
  getStatus(): TwilioVoiceBridgePortStatus;
  startVoiceCall(options: TwilioVoiceBridgePortCallStartOptions, caller: unknown): Promise<TwilioVoiceBridgePortCallStartResult>;
}

/**
 * Architecture-guard-compliant OOP registry binding Desktop main's live
 * `TwilioVoiceBridgeService` into `agent/tools/twilio` without cross-boundary imports.
 */
export class TwilioVoiceBridgePortRegistry {
  private static instance: TwilioVoiceBridgePortRegistry | null = null;
  private port: TwilioVoiceBridgePort | null = null;

  static getInstance(): TwilioVoiceBridgePortRegistry {
    if (!TwilioVoiceBridgePortRegistry.instance) {
      TwilioVoiceBridgePortRegistry.instance = new TwilioVoiceBridgePortRegistry();
    }
    return TwilioVoiceBridgePortRegistry.instance;
  }

  static register(port: TwilioVoiceBridgePort): void {
    TwilioVoiceBridgePortRegistry.getInstance().register(port);
  }

  static get(): TwilioVoiceBridgePort | null {
    return TwilioVoiceBridgePortRegistry.getInstance().get();
  }

  static clear(): void {
    TwilioVoiceBridgePortRegistry.getInstance().clear();
  }

  register(port: TwilioVoiceBridgePort): void {
    this.port = port;
  }

  get(): TwilioVoiceBridgePort | null {
    return this.port;
  }

  clear(): void {
    this.port = null;
  }
}
