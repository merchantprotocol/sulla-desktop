// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WebSocket, type RawData } from 'ws';

import {
  TwilioVoiceDefaults,
  type TwilioMediaConnectedEvent,
  type TwilioMediaDtmfEvent,
  type TwilioMediaFrameEvent,
  type TwilioMediaMarkEvent,
  type TwilioMediaStartEvent,
  type TwilioMediaStopEvent,
  type TwilioStreamTokenBinding,
  type TwilioVoiceLogger,
} from '../TwilioVoiceTypes';
import type { TwilioVoiceSecurityGuard } from './TwilioVoiceSecurityGuard';
import { TwilioVoiceTokenRedactor } from './TwilioVoiceTokenRedactor';

export interface TwilioMediaStreamCloseInfo {
  sessionId: string;
  streamSid: string | null;
  code: number;
  reason: string;
}

export interface TwilioMediaStreamSessionHandlers {
  onConnected?: (event: TwilioMediaConnectedEvent, session: TwilioMediaStreamSession) => void;
  onStart?: (event: TwilioMediaStartEvent, session: TwilioMediaStreamSession) => void;
  onMedia?: (event: TwilioMediaFrameEvent, session: TwilioMediaStreamSession) => void;
  onMark?: (event: TwilioMediaMarkEvent, session: TwilioMediaStreamSession) => void;
  onDtmf?: (event: TwilioMediaDtmfEvent, session: TwilioMediaStreamSession) => void;
  onStop?: (event: TwilioMediaStopEvent, session: TwilioMediaStreamSession) => void;
  onRejected?: (reason: string, session: TwilioMediaStreamSession) => void;
  onError?: (error: Error, session: TwilioMediaStreamSession) => void;
  onClose?: (info: TwilioMediaStreamCloseInfo, session: TwilioMediaStreamSession) => void;
}

export interface TwilioMediaStreamSessionOptions {
  socket: WebSocket;
  binding: TwilioStreamTokenBinding;
  sessionId: string;
  securityGuard: TwilioVoiceSecurityGuard;
  startTimeoutMs?: number;
  handlers?: TwilioMediaStreamSessionHandlers;
  logger?: TwilioVoiceLogger;
  redactor?: TwilioVoiceTokenRedactor;
}

/**
 * Manages one authenticated Twilio Media Streams WebSocket connection.
 *
 * Enforces an unstarted idle timeout (`4008`), verifies that the incoming
 * `start` event matches the single-use stream token binding (`4003` on
 * mismatch), filters inbound media frames, and scopes close/error lifecycle
 * notifications idempotently to `sessionId` and `streamSid`.
 */
export class TwilioMediaStreamSession {
  static readonly CLOSE_CODE_MALFORMED_JSON = 1003;
  static readonly CLOSE_CODE_START_REJECTED = 4003;
  static readonly CLOSE_CODE_START_TIMEOUT = 4008;

  private readonly socket: WebSocket;
  private readonly binding: TwilioStreamTokenBinding;
  private readonly sessionId: string;
  private readonly securityGuard: TwilioVoiceSecurityGuard;
  private readonly logger: TwilioVoiceLogger;
  private readonly redactor: TwilioVoiceTokenRedactor;
  private readonly closeListeners = new Set<(info: TwilioMediaStreamCloseInfo) => void>();

  private handlers: TwilioMediaStreamSessionHandlers;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private streamSid: string | null = null;
  private started = false;
  private closing = false;
  private closed = false;

  constructor(options: TwilioMediaStreamSessionOptions) {
    const startTimeoutMs = options.startTimeoutMs ?? TwilioVoiceDefaults.DEFAULT_WS_START_TIMEOUT_MS;
    if (!Number.isFinite(startTimeoutMs) || startTimeoutMs <= 0) {
      throw new Error('startTimeoutMs must be a positive finite number');
    }

    this.socket = options.socket;
    this.binding = { ...options.binding };
    this.sessionId = options.sessionId;
    this.securityGuard = options.securityGuard;
    this.handlers = options.handlers ?? {};
    this.redactor = options.redactor ?? new TwilioVoiceTokenRedactor();
    this.logger = this.redactor.wrapLogger(options.logger);

    this.attachSocketListeners();
    this.startIdleTimer(startTimeoutMs);
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getStreamSid(): string | null {
    return this.streamSid;
  }

  getBinding(): TwilioStreamTokenBinding {
    return { ...this.binding };
  }

  isStarted(): boolean {
    return this.started;
  }

  isClosed(): boolean {
    return this.closed;
  }

  setHandlers(handlers: TwilioMediaStreamSessionHandlers): void {
    this.handlers = handlers;
  }

  addCloseListener(listener: (info: TwilioMediaStreamCloseInfo) => void): () => void {
    if (this.closed) {
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  sendMediaFrame(base64Mulaw: string): boolean {
    if (!this.canSendOutbound() || !base64Mulaw) {
      return false;
    }
    return this.sendJson({
      event: 'media',
      streamSid: this.streamSid,
      media: {
        payload: base64Mulaw,
      },
    });
  }

  sendClear(): boolean {
    if (!this.canSendOutbound()) {
      return false;
    }
    return this.sendJson({
      event: 'clear',
      streamSid: this.streamSid,
    });
  }

  sendMark(name: string): boolean {
    if (!this.canSendOutbound() || !name) {
      return false;
    }
    return this.sendJson({
      event: 'mark',
      streamSid: this.streamSid,
      mark: {
        name,
      },
    });
  }

  close(code = 1000, reason = ''): void {
    this.clearStartTimer();
    if (this.closed) {
      return;
    }
    this.closing = true;

    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      try {
        this.socket.close(code, reason);
      } catch {
        this.finalizeClose(code, reason);
      }
      return;
    }

    if (this.socket.readyState === WebSocket.CLOSED) {
      this.finalizeClose(code, reason);
    }
  }

  private attachSocketListeners(): void {
    this.socket.on('message', (raw: RawData) => {
      this.handleMessage(raw);
    });

    this.socket.on('error', (err: Error) => {
      const normalizedError = err instanceof Error ? err : new Error(this.redactor.redactError(err));
      this.logger.warn?.('Twilio Media Streams socket error', {
        sessionId: this.sessionId,
        streamSid: this.streamSid,
        error: this.redactor.redactError(normalizedError),
      });
      if (!this.closed) {
        this.handlers.onError?.(normalizedError, this);
      }
    });

    this.socket.on('close', (code: number, reasonBuffer: Buffer) => {
      const reason = Buffer.isBuffer(reasonBuffer)
        ? reasonBuffer.toString('utf8')
        : String(reasonBuffer ?? '');
      this.finalizeClose(typeof code === 'number' ? code : 1006, reason);
    });
  }

  private startIdleTimer(timeoutMs: number): void {
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (this.started || this.closing || this.closed) {
        return;
      }
      const reason = 'Timed out waiting for Twilio Media Streams start event';
      this.logger.warn?.(reason, {
        sessionId: this.sessionId,
        callSid: this.binding.callSid,
      });
      this.handlers.onRejected?.(reason, this);
      this.close(TwilioMediaStreamSession.CLOSE_CODE_START_TIMEOUT, 'Start event timeout');
    }, timeoutMs);
    this.startTimer.unref?.();
  }

  private clearStartTimer(): void {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
  }

  private handleMessage(raw: RawData): void {
    if (this.closing || this.closed) {
      return;
    }

    let text: string;
    try {
      text = this.rawDataToUtf8(raw);
    } catch {
      this.handleMalformedJson('Unable to decode Twilio Media Streams frame as UTF-8');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.handleMalformedJson('Malformed JSON in Twilio Media Streams message');
      return;
    }

    if (!this.isRecord(parsed) || typeof parsed.event !== 'string') {
      this.handleMalformedJson('Twilio Media Streams message missing string event field');
      return;
    }

    switch (parsed.event) {
    case 'connected':
      this.handlers.onConnected?.(parsed as unknown as TwilioMediaConnectedEvent, this);
      break;
    case 'start':
      this.handleStartEvent(parsed);
      break;
    case 'media':
      this.handleMediaEvent(parsed);
      break;
    case 'mark':
      this.handleMarkEvent(parsed);
      break;
    case 'dtmf':
      this.handleDtmfEvent(parsed);
      break;
    case 'stop':
      this.handleStopEvent(parsed);
      break;
    default:
      this.logger.debug?.('Ignoring unknown Twilio Media Streams event', {
        sessionId: this.sessionId,
        event: parsed.event,
      });
      break;
    }
  }

  private handleStartEvent(parsed: Record<string, unknown>): void {
    this.clearStartTimer();

    const startPayload = this.isRecord(parsed.start) ? parsed.start : null;
    const rawStreamSid = typeof parsed.streamSid === 'string' && parsed.streamSid.length > 0
      ? parsed.streamSid
      : (startPayload && typeof startPayload.streamSid === 'string' ? startPayload.streamSid : '');

    const accountSid = startPayload && typeof startPayload.accountSid === 'string'
      ? startPayload.accountSid
      : undefined;
    const callSid = startPayload && typeof startPayload.callSid === 'string'
      ? startPayload.callSid
      : undefined;

    const verification = this.securityGuard.verifyStreamStart(this.binding, {
      accountSid,
      callSid,
    });

    if (!verification.ok || !rawStreamSid || !accountSid || !callSid) {
      const reason = !verification.ok ? verification.reason : 'Missing streamSid in Twilio start event';
      this.logger.warn?.('Rejected Twilio Media Streams start event', {
        sessionId: this.sessionId,
        reason,
      });
      this.handlers.onRejected?.(reason, this);
      this.close(TwilioMediaStreamSession.CLOSE_CODE_START_REJECTED, 'Stream start rejected');
      return;
    }

    if (this.started) {
      if (this.streamSid !== rawStreamSid) {
        const reason = 'Conflicting duplicate start event streamSid';
        this.handlers.onRejected?.(reason, this);
        this.close(TwilioMediaStreamSession.CLOSE_CODE_START_REJECTED, 'Stream start conflict');
      }
      return;
    }

    this.started = true;
    this.streamSid = rawStreamSid;

    const startEvent: TwilioMediaStartEvent = {
      event: 'start',
      ...(typeof parsed.sequenceNumber === 'string' ? { sequenceNumber: parsed.sequenceNumber } : {}),
      streamSid: rawStreamSid,
      start: {
        streamSid: rawStreamSid,
        accountSid,
        callSid,
        ...(Array.isArray(startPayload?.tracks) ? { tracks: startPayload.tracks.map(String) } : {}),
        ...(this.isRecord(startPayload?.customParameters)
          ? { customParameters: this.toStringRecord(startPayload.customParameters) }
          : {}),
        ...(this.isRecord(startPayload?.mediaFormat)
          ? {
            mediaFormat: {
              encoding: String(startPayload.mediaFormat.encoding ?? ''),
              sampleRate: Number(startPayload.mediaFormat.sampleRate ?? 0),
              channels: Number(startPayload.mediaFormat.channels ?? 0),
            },
          }
          : {}),
      },
    };

    this.handlers.onStart?.(startEvent, this);
  }

  private handleMediaEvent(parsed: Record<string, unknown>): void {
    if (!this.started) {
      return;
    }
    const media = this.isRecord(parsed.media) ? parsed.media : null;
    if (!media || typeof media.payload !== 'string') {
      return;
    }
    const track = typeof media.track === 'string' ? media.track : undefined;
    if (track !== undefined && track !== 'inbound') {
      return;
    }

    const mediaEvent: TwilioMediaFrameEvent = {
      event: 'media',
      ...(typeof parsed.sequenceNumber === 'string' ? { sequenceNumber: parsed.sequenceNumber } : {}),
      streamSid: typeof parsed.streamSid === 'string' ? parsed.streamSid : (this.streamSid ?? ''),
      media: {
        ...(track !== undefined ? { track } : {}),
        ...(typeof media.chunk === 'string' ? { chunk: media.chunk } : {}),
        ...(typeof media.timestamp === 'string' ? { timestamp: media.timestamp } : {}),
        payload: media.payload,
      },
    };

    this.handlers.onMedia?.(mediaEvent, this);
  }

  private handleMarkEvent(parsed: Record<string, unknown>): void {
    if (!this.started) {
      return;
    }
    const mark = this.isRecord(parsed.mark) ? parsed.mark : null;
    if (!mark || typeof mark.name !== 'string') {
      return;
    }

    const markEvent: TwilioMediaMarkEvent = {
      event: 'mark',
      ...(typeof parsed.sequenceNumber === 'string' ? { sequenceNumber: parsed.sequenceNumber } : {}),
      streamSid: typeof parsed.streamSid === 'string' ? parsed.streamSid : (this.streamSid ?? ''),
      mark: {
        name: mark.name,
      },
    };

    this.handlers.onMark?.(markEvent, this);
  }

  private handleDtmfEvent(parsed: Record<string, unknown>): void {
    if (!this.started) {
      return;
    }
    const dtmf = this.isRecord(parsed.dtmf) ? parsed.dtmf : null;
    if (!dtmf || typeof dtmf.digit !== 'string') {
      return;
    }

    const dtmfEvent: TwilioMediaDtmfEvent = {
      event: 'dtmf',
      ...(typeof parsed.sequenceNumber === 'string' ? { sequenceNumber: parsed.sequenceNumber } : {}),
      streamSid: typeof parsed.streamSid === 'string' ? parsed.streamSid : (this.streamSid ?? ''),
      dtmf: {
        ...(typeof dtmf.track === 'string' ? { track: dtmf.track } : {}),
        digit: dtmf.digit,
      },
    };

    this.handlers.onDtmf?.(dtmfEvent, this);
  }

  private handleStopEvent(parsed: Record<string, unknown>): void {
    if (!this.started) {
      return;
    }
    const stop = this.isRecord(parsed.stop) ? parsed.stop : null;
    const stopEvent: TwilioMediaStopEvent = {
      event: 'stop',
      ...(typeof parsed.sequenceNumber === 'string' ? { sequenceNumber: parsed.sequenceNumber } : {}),
      streamSid: typeof parsed.streamSid === 'string' ? parsed.streamSid : (this.streamSid ?? ''),
      stop: {
        accountSid: stop && typeof stop.accountSid === 'string' ? stop.accountSid : this.binding.accountSid,
        callSid: stop && typeof stop.callSid === 'string' ? stop.callSid : this.binding.callSid,
      },
    };

    this.handlers.onStop?.(stopEvent, this);
  }

  private handleMalformedJson(reason: string): void {
    this.logger.warn?.(reason, {
      sessionId: this.sessionId,
      streamSid: this.streamSid,
    });
    this.handlers.onError?.(new Error(reason), this);
    this.close(TwilioMediaStreamSession.CLOSE_CODE_MALFORMED_JSON, 'Malformed JSON');
  }

  private canSendOutbound(): boolean {
    return (
      !this.closed &&
      !this.closing &&
      this.started &&
      this.streamSid !== null &&
      this.socket.readyState === WebSocket.OPEN
    );
  }

  private sendJson(payload: Record<string, unknown>): boolean {
    try {
      this.socket.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      this.logger.warn?.('Failed to send Twilio Media Streams frame', {
        sessionId: this.sessionId,
        streamSid: this.streamSid,
        error: this.redactor.redactError(err),
      });
      return false;
    }
  }

  private finalizeClose(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closing = true;
    this.clearStartTimer();

    const closeInfo: TwilioMediaStreamCloseInfo = {
      sessionId: this.sessionId,
      streamSid: this.streamSid,
      code,
      reason,
    };

    try {
      this.handlers.onClose?.(closeInfo, this);
    } catch {
      /* isolate consumer close-handler errors */
    }

    for (const listener of [...this.closeListeners]) {
      try {
        listener(closeInfo);
      } catch {
        /* isolate lifecycle listener errors */
      }
    }
    this.closeListeners.clear();
  }

  private rawDataToUtf8(raw: RawData): string {
    if (typeof raw === 'string') {
      return raw;
    }
    if (Buffer.isBuffer(raw)) {
      return raw.toString('utf8');
    }
    if (Array.isArray(raw)) {
      return Buffer.concat(raw).toString('utf8');
    }
    return Buffer.from(raw).toString('utf8');
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private toStringRecord(record: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string') {
        out[key] = value;
      } else if (value !== null && value !== undefined) {
        out[key] = String(value);
      }
    }
    return out;
  }
}
