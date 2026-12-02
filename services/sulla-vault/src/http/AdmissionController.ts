// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type { BrokerExecuteRequest } from '../contracts.js';
import {
  MAX_GIT_STREAM_BYTES, MAX_STREAM_BYTES,
} from '../localAuthority/LocalAuthorityLimits.js';
import { LocalVaultError } from '../localAuthority/LocalVaultError.js';

export const BROKER_STREAM_CONTENT_TYPE = 'application/vnd.sulla.broker-stream';
export const BROKER_STREAM_METADATA_HEADER = 'x-sulla-broker-request';
export const DEFAULT_MAX_BROKER_BODY_BYTES = 36 * 1024 * 1024;
// Covers the bounded stream pipeline's read/write high-water buffers before the response format is known.
export const STREAMING_RESPONSE_HIGH_WATER_BYTES = 128 * 1024;
// Whole-body JSON inspection upgrades this small streaming baseline to its size-derived working-set reservation.
export const DEFAULT_RESPONSE_WINDOW_BYTES = STREAMING_RESPONSE_HIGH_WATER_BYTES;
export const DEFAULT_CHUNKED_STREAM_RESERVATION_BYTES = 128 * 1024;

const DEFAULT_CONTAINER_MEMORY_LIMIT_BYTES = 768 * 1024 * 1024;
const MEMORY_BUDGET_FRACTION = 0.75;
const DEFAULT_EVENT_LOOP_LAG_THRESHOLD_MS = 1_000;
const MAX_STREAM_METADATA_BYTES = 8 * 1024;
const RETRY_AFTER_SECONDS = 1;

export interface AdmissionSnapshot {
  memoryBudgetBytes: number;
  reservedBytes: number;
  inFlightCount: number;
  rejectedCount: number;
  rssBytes: number;
  eventLoopLagP99Ms: number;
  eventLoopLagThresholdMs: number;
}

export interface AdmissionControllerOptions {
  budgetBytes?: number;
  responseWindowBytes?: number;
  chunkedRequestReservationBytes?: number;
  retryAfterSeconds?: number;
  rssBytes?: () => number;
  eventLoopLagP99Ms?: () => number;
  eventLoopLagThresholdMs?: number;
}

export interface BrokerStreamRequestContext {
  input: BrokerExecuteRequest;
  bodyStream: IncomingMessage;
}

export interface BrokerAdmissionController {
  middleware(
    maxBrokerBodyBytes?: number,
    recordRequestBytes?: (request: IncomingMessage, bytes: number) => void,
    recordRefusal?: (request: IncomingMessage, error: LocalVaultError) => void,
  ): RequestHandler;
  snapshot(): AdmissionSnapshot;
}

interface AdmissionLease {
  reservedBytes: number;
  responseBytes: number;
  released: boolean;
}

/** Process-local, synchronous memory admission for broker execution requests. */
export class AdmissionController implements BrokerAdmissionController {
  private readonly memoryLimitBytes: number;
  private readonly memoryBudgetBytes: number;
  private readonly responseWindowBytes: number;
  private readonly chunkedRequestReservationBytes: number;
  private readonly retryAfterSeconds: number;
  private readonly readRssBytes: () => number;
  private readonly readEventLoopLagP99Ms: () => number;
  private readonly eventLoopLagThresholdMs: number;
  private reservedBytes = 0;
  private inFlightCount = 0;
  private rejectedCount = 0;

  constructor(options: AdmissionControllerOptions = {}) {
    this.memoryLimitBytes = AdmissionController.containerMemoryLimitBytes();
    const configuredBudget = Number.isSafeInteger(options.budgetBytes) && (options.budgetBytes ?? 0) > 0
      ? options.budgetBytes!
      : Math.floor(this.memoryLimitBytes * MEMORY_BUDGET_FRACTION);
    // A bad override cannot consume the container's last margin or silently disable shedding.
    this.memoryBudgetBytes = Math.min(configuredBudget, Math.floor(this.memoryLimitBytes * 0.95));
    this.responseWindowBytes = Number.isSafeInteger(options.responseWindowBytes) && (options.responseWindowBytes ?? -1) >= 0
      ? options.responseWindowBytes!
      : DEFAULT_RESPONSE_WINDOW_BYTES;
    this.chunkedRequestReservationBytes = Number.isSafeInteger(options.chunkedRequestReservationBytes) &&
      (options.chunkedRequestReservationBytes ?? 0) > 0
      ? options.chunkedRequestReservationBytes!
      : DEFAULT_CHUNKED_STREAM_RESERVATION_BYTES;
    this.retryAfterSeconds = Number.isSafeInteger(options.retryAfterSeconds) && (options.retryAfterSeconds ?? 0) > 0
      ? options.retryAfterSeconds!
      : RETRY_AFTER_SECONDS;
    this.readRssBytes = options.rssBytes ?? (() => process.memoryUsage().rss);
    this.readEventLoopLagP99Ms = options.eventLoopLagP99Ms ?? (() => 0);
    this.eventLoopLagThresholdMs = Number.isSafeInteger(options.eventLoopLagThresholdMs) &&
      (options.eventLoopLagThresholdMs ?? 0) > 0
      ? options.eventLoopLagThresholdMs!
      : DEFAULT_EVENT_LOOP_LAG_THRESHOLD_MS;
  }

  middleware(
    maxBrokerBodyBytes = DEFAULT_MAX_BROKER_BODY_BYTES,
    recordRequestBytes?: (request: IncomingMessage, bytes: number) => void,
    recordRefusal?: (request: IncomingMessage, error: LocalVaultError) => void,
  ): RequestHandler {
    return (request: Request, response: Response, next: NextFunction) => {
      const path = request.path.toLowerCase().replace(/\/$/, '');
      if (request.method !== 'POST' || !['/v1/broker/execute', '/v1/broker/execute-stream'].includes(path)) {
        next();
        return;
      }

      let streamInput: BrokerExecuteRequest | undefined;
      let rawStream = false;
      try {
        const contentType = (request.header('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
        rawStream = contentType === BROKER_STREAM_CONTENT_TYPE;
        if (rawStream) {
          if (path !== '/v1/broker/execute-stream') {
            throw new LocalVaultError('invalid_request_body', 400, 'Raw streaming bodies require execute-stream');
          }
          streamInput = this.parseStreamMetadata(request);
          response.locals.brokerStreamRequest = { input: streamInput, bodyStream: request } satisfies BrokerStreamRequestContext;
        }
      } catch (error) {
        next(error);
        return;
      }

      const maxRequestBytes = rawStream
        ? streamInput?.operation === 'github.git' ? MAX_GIT_STREAM_BYTES : MAX_STREAM_BYTES
        : maxBrokerBodyBytes;
      const declaredBytes = this.contentLength(request);
      if (declaredBytes === null) {
        next(new LocalVaultError('invalid_request_body', 400, 'Broker Content-Length is invalid'));
        return;
      }
      if (declaredBytes !== undefined && declaredBytes > maxRequestBytes) {
        this.sendRefusal(request, response, 413, 'request_too_large', 'Broker request body is too large', recordRefusal);
        return;
      }

      // Legacy JSON envelopes are materialized by express.json, so reserve their full configured cap
      // when chunked. Raw streaming payloads only reserve the bounded stream-window estimate.
      const requestReservationBytes = declaredBytes ?? (rawStream ? this.chunkedRequestReservationBytes : maxRequestBytes);
      const totalReservation = requestReservationBytes + this.responseWindowBytes;
      const rssBytes = this.safeRssBytes();
      const eventLoopLagP99Ms = this.safeEventLoopLagP99Ms();
      if (rssBytes + this.reservedBytes + totalReservation > this.memoryBudgetBytes ||
          eventLoopLagP99Ms > this.eventLoopLagThresholdMs) {
        this.rejectedCount++;
        this.sendRefusal(request, response, 503, 'VAULT_BUSY', 'Vault is busy; retry this call', recordRefusal);
        return;
      }

      const incoming = request as IncomingMessage;
      const lease: AdmissionLease = { reservedBytes: totalReservation, responseBytes: this.responseWindowBytes, released: false };
      this.reservedBytes += totalReservation;
      this.inFlightCount++;
      response.locals.reserveBrokerResponseBytes = (responseBytes: number): boolean => {
        if (lease.released || !Number.isSafeInteger(responseBytes) || responseBytes < 0) return false;
        const additionalBytes = Math.max(0, responseBytes - lease.responseBytes);
        if (additionalBytes === 0) return true;
        if (this.safeRssBytes() + this.reservedBytes + additionalBytes > this.memoryBudgetBytes ||
            this.safeEventLoopLagP99Ms() > this.eventLoopLagThresholdMs) {
          this.rejectedCount++;
          return false;
        }
        this.reservedBytes += additionalBytes;
        lease.reservedBytes += additionalBytes;
        lease.responseBytes = responseBytes;
        return true;
      };
      const release = () => this.release(lease);
      response.once('finish', release);
      response.once('close', release);
      incoming.once('aborted', release);
      incoming.once('error', release);

      if (!rawStream) {
        let receivedBytes = 0;
        incoming.on('data', chunk => {
          receivedBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk));
          recordRequestBytes?.(incoming, receivedBytes);
          if (receivedBytes > maxRequestBytes) {
            this.sendRefusal(request, response, 413, 'request_too_large', 'Broker request body is too large', recordRefusal);
            incoming.pause();
          } else if (declaredBytes !== undefined && receivedBytes > declaredBytes) {
            this.sendRefusal(request, response, 400, 'invalid_request_body', 'Broker request body length is invalid', recordRefusal);
            incoming.pause();
          }
        });
      }
      next();
    };
  }

  streamRequestFor(response: Response): BrokerStreamRequestContext | undefined {
    return response.locals.brokerStreamRequest as BrokerStreamRequestContext | undefined;
  }

  snapshot(): AdmissionSnapshot {
    return {
      memoryBudgetBytes: this.memoryBudgetBytes,
      reservedBytes: this.reservedBytes,
      inFlightCount: this.inFlightCount,
      rejectedCount: this.rejectedCount,
      rssBytes: this.safeRssBytes(),
      eventLoopLagP99Ms: this.safeEventLoopLagP99Ms(),
      eventLoopLagThresholdMs: this.eventLoopLagThresholdMs,
    };
  }

  private parseStreamMetadata(request: Request): BrokerExecuteRequest {
    const metadata = request.header(BROKER_STREAM_METADATA_HEADER);
    if (!metadata || Buffer.byteLength(metadata) > MAX_STREAM_METADATA_BYTES) {
      throw new LocalVaultError('invalid_request_body', 400, 'Broker streaming metadata is missing or too large');
    }
    let parsed: unknown;
    try { parsed = JSON.parse(metadata); }
    catch { throw new LocalVaultError('invalid_request_body', 400, 'Broker streaming metadata is malformed'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LocalVaultError('invalid_request_body', 400, 'Broker streaming metadata is invalid');
    }
    const input = parsed as BrokerExecuteRequest;
    if (input.body !== undefined || typeof input.operation !== 'string' || typeof input.method !== 'string' ||
        typeof input.url !== 'string' || !Array.isArray(input.injections)) {
      throw new LocalVaultError('invalid_request_body', 400, 'Raw streaming metadata cannot contain a buffered body');
    }
    return input;
  }

  private contentLength(request: Request): number | undefined | null {
    const raw = request.headers['content-length'];
    if (raw === undefined) return undefined;
    if (Array.isArray(raw) || !/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  private sendRefusal(
    request: Request,
    response: Response,
    status: number,
    code: string,
    message: string,
    recordRefusal?: (request: IncomingMessage, error: LocalVaultError) => void,
  ): void {
    if (response.headersSent || response.writableEnded) return;
    recordRefusal?.(request as IncomingMessage, new LocalVaultError(code, status, message));
    response.setHeader('Connection', 'close');
    response.setHeader('X-Sulla-Vault-Error', code);
    if (status === 503) response.setHeader('Retry-After', String(this.retryAfterSeconds));
    response.status(status).json({ error: code, code, message });
  }

  private release(lease: AdmissionLease): void {
    if (lease.released) return;
    lease.released = true;
    this.reservedBytes = Math.max(0, this.reservedBytes - lease.reservedBytes);
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
  }

  private safeRssBytes(): number {
    try {
      const value = this.readRssBytes();
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    } catch { return process.memoryUsage().rss; }
  }

  private safeEventLoopLagP99Ms(): number {
    try {
      const value = this.readEventLoopLagP99Ms();
      return Number.isFinite(value) && value >= 0 ? value : 0;
    } catch { return 0; }
  }

  private static containerMemoryLimitBytes(): number {
    for (const path of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      try {
        const raw = readFileSync(path, 'utf8').trim();
        if (raw === 'max') continue;
        const value = Number(raw);
        // cgroup v1 commonly reports a huge sentinel when no limit is set.
        if (Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER / 2) return value;
      } catch { /* A constant fallback keeps startup independent from the cgroup layout. */ }
    }
    return DEFAULT_CONTAINER_MEMORY_LIMIT_BYTES;
  }
}
