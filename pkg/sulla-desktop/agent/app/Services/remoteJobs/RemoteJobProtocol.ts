// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

export type RemoteJobMessageType =
  | 'job.spawn' | 'job.accepted' | 'job.rejected' | 'job.state' | 'job.checkin'
  | 'job.message' | 'job.stop' | 'job.stopped' | 'job.result' | 'job.sync';

export interface RemoteJobParent { deviceId: string; jobId: string; taskIndex: number; threadId: string; depth: number }
export interface RemoteSpawnTask { taskIndex: number; agentId?: string; label?: string; prompt: string; contract?: unknown; model?: string; provider?: string; runLocation?: 'vm' | 'container' }
export interface RemoteJobSpawnBody { v: 1; requestId: string; parent: RemoteJobParent; task: RemoteSpawnTask }
export interface RemoteJobAcceptedBody { v: 1; requestId: string; remoteJobId: string; remoteTaskIndex: number; threadId: string; acceptedAt: string }
export interface RemoteJobRejectedBody { v: 1; requestId: string; code: string; message: string }
export interface RemoteJobStateBody { v: 1; remoteJobId: string; taskIndex: number; status: string; lifecycleStatus: string; wakeAt?: string; waitReason?: string; stateReason?: string; at: string }
export interface RemoteJobCheckinBody { v: 1; remoteJobId: string; taskIndex: number; checkinId: string; summary: string; blockers?: string[]; filesTouched?: string[]; at: string }
export interface RemoteJobMessageBody { v: 1; parentDeviceId: string; requestId: string; remoteJobId?: string; taskIndex?: number; messageId: string; text: string; fromLabel: string }
export interface RemoteJobStopBody { v: 1; stopId: string; remoteJobId?: string; requestId: string; parentDeviceId: string; taskIndex?: number; mode: 'now' | 'wrap_up'; graceMs?: number; reason: string; sentAt: string }
export interface RemoteJobStoppedBody { v: 1; stopId: string; remoteJobId?: string; requestId: string; taskIndex?: number; receivedAt: string; stoppedAt: string; partial: boolean }
export interface RemoteJobResultBody { v: 1; remoteJobId: string; taskIndex: number; status: string; summary: string; result?: unknown; output?: unknown; returnedAt: string; resultHash?: string; part?: { index: number; count: number } }
export interface RemoteJobSyncBody { v: 1; requestId: string; remoteJobId: string; parentDeviceId: string; parentJobId: string; parentTaskIndex: number; known?: boolean }

export type RemoteJobBody = RemoteJobSpawnBody | RemoteJobAcceptedBody | RemoteJobRejectedBody | RemoteJobStateBody
  | RemoteJobCheckinBody | RemoteJobMessageBody | RemoteJobStopBody | RemoteJobStoppedBody | RemoteJobResultBody | RemoteJobSyncBody;

export interface RemoteJobBodyByType {
  'job.spawn': RemoteJobSpawnBody;
  'job.accepted': RemoteJobAcceptedBody;
  'job.rejected': RemoteJobRejectedBody;
  'job.state': RemoteJobStateBody;
  'job.checkin': RemoteJobCheckinBody;
  'job.message': RemoteJobMessageBody;
  'job.stop': RemoteJobStopBody;
  'job.stopped': RemoteJobStoppedBody;
  'job.result': RemoteJobResultBody;
  'job.sync': RemoteJobSyncBody;
}

/** Versioned, closed-set validator for the jobs-channel wire protocol. */
export class RemoteJobProtocol {
  static readonly VERSION = 1 as const;
  private static readonly RESULT_ID_NAMESPACE = '6ba7b8109dad11d180b400c04fd430c8';
  static readonly MESSAGE_TYPES: readonly RemoteJobMessageType[] = [
    'job.spawn', 'job.accepted', 'job.rejected', 'job.state', 'job.checkin', 'job.message',
    'job.stop', 'job.stopped', 'job.result', 'job.sync',
  ];

  static parse<T extends RemoteJobMessageType>(type: T, value: unknown): RemoteJobBodyByType[T] | undefined;
  static parse(type: string, value: unknown): RemoteJobBody | undefined;
  static parse(type: string, value: unknown): RemoteJobBody | undefined {
    if (!RemoteJobProtocol.isRecord(value) || value.v !== RemoteJobProtocol.VERSION) return undefined;
    const body = value;
    const string = (key: string): boolean => typeof body[key] === 'string' && (body[key] as string).length > 0;
    const optionalString = (key: string): boolean => body[key] === undefined || typeof body[key] === 'string';
    const index = (key: string): boolean => Number.isInteger(body[key]) && Number(body[key]) >= 0;
    switch (type) {
      case 'job.spawn': {
        const parent = body.parent;
        const task = body.task;
        if (!string('requestId') || !RemoteJobProtocol.isRecord(parent) || !RemoteJobProtocol.isRecord(task)) return undefined;
        if (!RemoteJobProtocol.hasStrings(parent, ['deviceId', 'jobId', 'threadId']) || !RemoteJobProtocol.hasIndexes(parent, ['taskIndex', 'depth'])) return undefined;
        if (!RemoteJobProtocol.indexValue(task.taskIndex) || typeof task.prompt !== 'string' || !task.prompt.trim()) return undefined;
        if (!RemoteJobProtocol.optionalStrings(task, ['agentId', 'label', 'model', 'provider'])
          || (task.runLocation !== undefined && task.runLocation !== 'vm' && task.runLocation !== 'container')) return undefined;
        return body as unknown as RemoteJobSpawnBody;
      }
      case 'job.accepted': return string('requestId') && string('remoteJobId') && index('remoteTaskIndex') && string('threadId') && string('acceptedAt') ? body as unknown as RemoteJobAcceptedBody : undefined;
      case 'job.rejected': return string('requestId') && string('code') && string('message') ? body as unknown as RemoteJobRejectedBody : undefined;
      case 'job.state': return string('remoteJobId') && index('taskIndex') && string('status') && string('lifecycleStatus') && string('at')
        && optionalString('wakeAt') && optionalString('waitReason') && optionalString('stateReason') ? body as unknown as RemoteJobStateBody : undefined;
      case 'job.checkin': return string('remoteJobId') && index('taskIndex') && string('checkinId') && string('summary') && string('at')
        && RemoteJobProtocol.stringArray(body.blockers) && RemoteJobProtocol.stringArray(body.filesTouched) ? body as unknown as RemoteJobCheckinBody : undefined;
      case 'job.message': return string('parentDeviceId') && string('requestId') && optionalString('remoteJobId') && (body.taskIndex === undefined || index('taskIndex')) && string('messageId') && string('text') && string('fromLabel') ? body as unknown as RemoteJobMessageBody : undefined;
      case 'job.stop': return string('stopId') && string('requestId') && string('parentDeviceId')
        && (body.taskIndex === undefined || index('taskIndex')) && (body.mode === 'now' || body.mode === 'wrap_up')
        && (body.graceMs === undefined || (typeof body.graceMs === 'number' && Number.isFinite(body.graceMs) && body.graceMs >= 0))
        && typeof body.reason === 'string' && string('sentAt') ? body as unknown as RemoteJobStopBody : undefined;
      case 'job.stopped': return string('stopId') && string('requestId') && optionalString('remoteJobId') && (body.taskIndex === undefined || index('taskIndex'))
        && string('receivedAt') && string('stoppedAt') && typeof body.partial === 'boolean' ? body as unknown as RemoteJobStoppedBody : undefined;
      case 'job.result': return string('remoteJobId') && index('taskIndex') && string('status') && typeof body.summary === 'string' && string('returnedAt')
        && (body.resultHash === undefined || (typeof body.resultHash === 'string' && /^[a-f0-9]{64}$/.test(body.resultHash)))
        && (body.part === undefined || typeof body.resultHash === 'string')
        && (body.part === undefined || (RemoteJobProtocol.isRecord(body.part) && RemoteJobProtocol.indexValue(body.part.index) && RemoteJobProtocol.indexValue(body.part.count) && Number(body.part.count) > 0 && Number(body.part.index) < Number(body.part.count)))
        ? body as unknown as RemoteJobResultBody : undefined;
      case 'job.sync': return string('requestId') && string('remoteJobId') && string('parentDeviceId') && string('parentJobId') && index('parentTaskIndex')
        && (body.known === undefined || typeof body.known === 'boolean') ? body as unknown as RemoteJobSyncBody : undefined;
      default: return undefined;
    }
  }

  static validate(type: string, value: unknown): value is RemoteJobBody { return RemoteJobProtocol.parse(type, value) !== undefined; }

  /** Stable request binding for retries: a requestId cannot be replayed with a changed parent or task. */
  static spawnRequestFingerprint(body: RemoteJobSpawnBody): string {
    const identity = {
      parent: {
        deviceId: body.parent.deviceId,
        jobId: body.parent.jobId,
        taskIndex: body.parent.taskIndex,
        threadId: body.parent.threadId,
        depth: body.parent.depth,
      },
      task: {
        taskIndex: body.task.taskIndex,
        agentId: body.task.agentId ?? null,
        label: body.task.label ?? null,
        prompt: body.task.prompt,
        contract: RemoteJobProtocol.canonicalValue(body.task.contract ?? null),
        model: body.task.model ?? null,
        provider: body.task.provider ?? null,
        runLocation: body.task.runLocation ?? null,
      },
    };
    return createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex');
  }

  /** Stable UUIDv5-style link id, distinct for each part of a chunked result. */
  static resultEnvelopeId(body: RemoteJobResultBody): string {
    // Bind the id to the exact allowlisted payload as well as its stable task/part
    // identity. Retries of identical data reuse the id; a changed result cannot
    // be mistaken for an already-persisted part with different contents.
    const name = JSON.stringify([
      body.remoteJobId,
      body.taskIndex,
      'result',
      body.part?.index ?? null,
      RemoteJobProtocol.canonicalValue(body),
    ]);
    const bytes = createHash('sha1')
      .update(Buffer.from(RemoteJobProtocol.RESULT_ID_NAMESPACE, 'hex'))
      .update(name, 'utf8')
      .digest()
      .subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${ hex.slice(0, 8) }-${ hex.slice(8, 12) }-${ hex.slice(12, 16) }-${ hex.slice(16, 20) }-${ hex.slice(20, 32) }`;
  }

  /** Identity of the original unchunked result, shared by all wire parts. */
  static resultBodyHash(body: RemoteJobResultBody): string {
    const result: RemoteJobResultBody = { ...body };
    delete result.part;
    delete result.resultHash;
    return createHash('sha256').update(JSON.stringify(RemoteJobProtocol.canonicalValue(result)), 'utf8').digest('hex');
  }

  private static isRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
  private static hasStrings(value: Record<string, unknown>, keys: string[]): boolean { return keys.every(key => typeof value[key] === 'string' && (value[key] as string).length > 0); }
  private static hasIndexes(value: Record<string, unknown>, keys: string[]): boolean { return keys.every(key => RemoteJobProtocol.indexValue(value[key])); }
  private static optionalStrings(value: Record<string, unknown>, keys: string[]): boolean { return keys.every(key => value[key] === undefined || typeof value[key] === 'string'); }
  private static stringArray(value: unknown): boolean { return value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string')); }
  private static indexValue(value: unknown): boolean { return Number.isInteger(value) && Number(value) >= 0; }
  private static canonicalValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => RemoteJobProtocol.canonicalValue(item));
    if (!RemoteJobProtocol.isRecord(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, RemoteJobProtocol.canonicalValue(value[key])]));
  }
}
