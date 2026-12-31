// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RemoteJobProtocol, type RemoteJobBody, type RemoteJobMessageType, type RemoteJobResultBody } from './RemoteJobProtocol';

/** `id` is a stable link-envelope id for result messages; forward it as `MacLink.send`'s id option. */
export interface EncodedRemoteJobPayload { type: RemoteJobMessageType; body: RemoteJobBody; id?: string }
interface ChunkOutput { __remoteJobPayloadChunk: true; encoding: 'utf8-json'; field: 'output' | 'result'; data: string }

/** Allowlist wire encoder and bounded result chunk codec; no caller object is sent verbatim. */
export class RemoteJobPayloadCodec {
  static readonly MAX_PART_BYTES = 400 * 1024;

  encode(type: RemoteJobMessageType, input: unknown): EncodedRemoteJobPayload[] {
    const parsed = RemoteJobProtocol.parse(type, input);
    if (!parsed) throw new TypeError(`Invalid ${ type } remote-job payload.`);
    const body = this.allowlisted(type, parsed);
    if (this.byteLength(body) <= RemoteJobPayloadCodec.MAX_PART_BYTES) {
      return [type === 'job.result'
        ? { type, body, id: RemoteJobProtocol.resultEnvelopeId(body as RemoteJobResultBody) }
        : { type, body }];
    }
    if (type !== 'job.result') throw new RangeError(`${ type } payload exceeds the remote-job message limit.`);
    const result = body as RemoteJobResultBody;
    const field = result.output !== undefined ? 'output' : 'result';
    const raw = JSON.stringify(result[field] ?? null) ?? 'null';
    const hashBody: RemoteJobResultBody = { ...result };
    if (field === 'output') delete hashBody.result;
    else delete hashBody.output;
    const resultHash = RemoteJobProtocol.resultBodyHash(hashBody);
    const chunks = this.chunkText(raw, Math.floor(RemoteJobPayloadCodec.MAX_PART_BYTES * 0.72));
    return chunks.map((data, index) => {
      const chunkBody: RemoteJobResultBody = {
        ...result,
        result: undefined,
        output: { __remoteJobPayloadChunk: true, encoding: 'utf8-json', field, data } as ChunkOutput,
        resultHash,
        part: { index, count: chunks.length },
      };
      return { type, body: chunkBody, id: RemoteJobProtocol.resultEnvelopeId(chunkBody) };
    });
  }

  /** Returns undefined until all parts arrive; validates common metadata before joining. */
  reassemble(parts: readonly RemoteJobBody[]): RemoteJobBody | undefined {
    if (!parts.length) return undefined;
    if (parts.length === 1 && !this.isChunked(parts[0])) return parts[0];
    const first = parts[0];
    if (first.v !== 1 || !('part' in first) || !first.part || first.part.count !== parts.length) return undefined;
    const ordered = [...parts].sort((left, right) => ('part' in left ? left.part?.index ?? -1 : -1) - ('part' in right ? right.part?.index ?? -1 : -1));
    const expectedHash = (first as RemoteJobResultBody).resultHash;
    if (!expectedHash || ordered.some((part, index) => !('part' in part) || part.part?.index !== index || part.part.count !== parts.length
      || (part as RemoteJobResultBody).resultHash !== expectedHash || !this.isChunked(part))) return undefined;
    const chunks = ordered.map(part => ((part as RemoteJobResultBody).output as ChunkOutput).data);
    try {
      const output: unknown = JSON.parse(chunks.join(''));
      const marker = (first as RemoteJobResultBody).output as ChunkOutput;
      const restored: RemoteJobResultBody = { ...(first as RemoteJobResultBody), [marker.field]: output };
      if (marker.field === 'result') delete restored.output;
      else delete restored.result;
      delete restored.part;
      delete restored.resultHash;
      if (RemoteJobProtocol.resultBodyHash(restored) !== expectedHash) return undefined;
      return restored;
    } catch { return undefined; }
  }

  private allowlisted(type: RemoteJobMessageType, body: RemoteJobBody): RemoteJobBody {
    switch (type) {
      case 'job.spawn': {
        const value = body as Extract<RemoteJobBody, { requestId: string; parent: unknown }>;
        return { v: 1, requestId: value.requestId, parent: { deviceId: value.parent.deviceId, jobId: value.parent.jobId, taskIndex: value.parent.taskIndex, threadId: value.parent.threadId, depth: value.parent.depth },
          task: { taskIndex: value.task.taskIndex, ...(value.task.agentId !== undefined ? { agentId: value.task.agentId } : {}), ...(value.task.label !== undefined ? { label: value.task.label } : {}), prompt: value.task.prompt, ...(value.task.contract !== undefined ? { contract: value.task.contract } : {}), ...(value.task.model !== undefined ? { model: value.task.model } : {}), ...(value.task.provider !== undefined ? { provider: value.task.provider } : {}), ...(value.task.runLocation ? { runLocation: value.task.runLocation } : {}) } };
      }
      case 'job.accepted': { const value = body as Extract<RemoteJobBody, { remoteTaskIndex: number }>; return { v: 1, requestId: value.requestId, remoteJobId: value.remoteJobId, remoteTaskIndex: value.remoteTaskIndex, threadId: value.threadId, acceptedAt: value.acceptedAt }; }
      case 'job.rejected': { const value = body as Extract<RemoteJobBody, { code: string }>; return { v: 1, requestId: value.requestId, code: value.code, message: value.message }; }
      case 'job.state': { const value = body as Extract<RemoteJobBody, { lifecycleStatus: string }>; return { v: 1, remoteJobId: value.remoteJobId, taskIndex: value.taskIndex, status: value.status, lifecycleStatus: value.lifecycleStatus, ...(value.wakeAt ? { wakeAt: value.wakeAt } : {}), ...(value.waitReason ? { waitReason: value.waitReason } : {}), ...(value.stateReason ? { stateReason: value.stateReason } : {}), at: value.at }; }
      case 'job.checkin': { const value = body as Extract<RemoteJobBody, { checkinId: string }>; return { v: 1, remoteJobId: value.remoteJobId, taskIndex: value.taskIndex, checkinId: value.checkinId, summary: value.summary, ...(value.blockers ? { blockers: [...value.blockers] } : {}), ...(value.filesTouched ? { filesTouched: [...value.filesTouched] } : {}), at: value.at }; }
      case 'job.message': { const value = body as Extract<RemoteJobBody, { messageId: string }>; return { v: 1, parentDeviceId: value.parentDeviceId, requestId: value.requestId, ...(value.remoteJobId ? { remoteJobId: value.remoteJobId } : {}), ...(value.taskIndex !== undefined ? { taskIndex: value.taskIndex } : {}), messageId: value.messageId, text: value.text, fromLabel: value.fromLabel }; }
      case 'job.stop': { const value = body as Extract<RemoteJobBody, { stopId: string; mode: 'now' | 'wrap_up' }>; return { v: 1, stopId: value.stopId, ...(value.remoteJobId ? { remoteJobId: value.remoteJobId } : {}), ...(value.requestId ? { requestId: value.requestId } : {}), ...(value.parentDeviceId ? { parentDeviceId: value.parentDeviceId } : {}), ...(value.taskIndex !== undefined ? { taskIndex: value.taskIndex } : {}), mode: value.mode, ...(value.graceMs !== undefined ? { graceMs: value.graceMs } : {}), reason: value.reason, sentAt: value.sentAt }; }
      case 'job.stopped': { const value = body as Extract<RemoteJobBody, { receivedAt: string }>; return { v: 1, stopId: value.stopId, ...(value.remoteJobId ? { remoteJobId: value.remoteJobId } : {}), requestId: value.requestId, ...(value.taskIndex !== undefined ? { taskIndex: value.taskIndex } : {}), receivedAt: value.receivedAt, stoppedAt: value.stoppedAt, partial: value.partial }; }
      case 'job.result': { const value = body as RemoteJobResultBody; return { v: 1, remoteJobId: value.remoteJobId, taskIndex: value.taskIndex, status: value.status, summary: value.summary, ...(value.result !== undefined ? { result: value.result } : {}), ...(value.output !== undefined ? { output: value.output } : {}), returnedAt: value.returnedAt, ...(value.resultHash ? { resultHash: value.resultHash } : {}), ...(value.part ? { part: { index: value.part.index, count: value.part.count } } : {}) }; }
      case 'job.sync': { const value = body as Extract<RemoteJobBody, { parentDeviceId: string }>; return { v: 1, requestId: value.requestId, remoteJobId: value.remoteJobId, parentDeviceId: value.parentDeviceId, parentJobId: value.parentJobId, parentTaskIndex: value.parentTaskIndex, ...(value.known !== undefined ? { known: value.known } : {}) }; }
    }
  }

  private byteLength(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
  private chunkText(value: string, maxBytes: number): string[] {
    const chunks: string[] = [];
    let current = '';
    let currentBytes = 0;
    for (const character of value) {
      const characterBytes = Buffer.byteLength(character, 'utf8');
      if (currentBytes + characterBytes > maxBytes && current) {
        chunks.push(current);
        current = '';
        currentBytes = 0;
      }
      current += character;
      currentBytes += characterBytes;
    }
    if (current || chunks.length === 0) chunks.push(current);
    return chunks;
  }

  private isChunked(body: RemoteJobBody): boolean {
    if (!('output' in body) || !body.output || typeof body.output !== 'object') return false;
    const value = body.output as Partial<ChunkOutput>;
    return value.__remoteJobPayloadChunk === true && value.encoding === 'utf8-json'
      && (value.field === 'output' || value.field === 'result') && typeof value.data === 'string';
  }
}
