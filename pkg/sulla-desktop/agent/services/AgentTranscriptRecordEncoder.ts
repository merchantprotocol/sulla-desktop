// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomUUID } from 'node:crypto';

import type { AgentTranscriptMessageInput } from '../database/models/AgentTranscriptRepository';
import { AgentTranscriptPayloadSanitizer } from './AgentTranscriptPayloadSanitizer';
import { AgentTranscriptWalletSeal, type SealedTranscriptEvent } from './AgentTranscriptWalletSeal';
import { PromptSnapshotDeduplicator, type PromptDedupEvent } from './PromptSnapshotDeduplicator';

/**
 * One transcript row, frozen as text. `line` is exactly what goes into the
 * spool file (newline-terminated); `sha` is the row's idempotency key in
 * Postgres. Both are computed once, when the event is logged, and never
 * recomputed on replay.
 */
export interface AgentTranscriptSpoolLine {
  sha:   string;
  line:  string;
  bytes: number;
}

/** The body hashed into `sha`. `runId` + `seq` make two identical events distinct rows. */
interface AgentTranscriptRecordBody {
  v:         1;
  runId:     string;
  seq:       number;
  threadId:  string;
  eventAt:   string;
  eventType: string | null;
  role:      string | null;
  agentId:   string | null;
  model:     string | null;
  provider:  string | null;
  tags:      string[];
  error:     string | null;
  event:     unknown;
}

export interface EncodedTranscriptEvent {
  /** Rows to store, in order (a prompt change yields a prompt_snapshot row before its llm_call row). */
  lines:    AgentTranscriptSpoolLine[];
  /** Wallet entries removed from the event before anything was serialized. */
  excluded: number;
}

/**
 * Turns one sealed conversation event into the exact rows the transcript
 * stores, in this order:
 *   inline-media omission → prompt-once dedup → serialize + hash.
 *
 * The event arrives already sealed (SullaLogger runs the wallet seal once and
 * hands the same sealed event to every sink). The encoder holds the seal only
 * to persist and restore its wallet call ids.
 *
 * Everything else is stored in full: the full prompt goes in once per change
 * as a prompt_snapshot row, tool results are never cut. Synchronous and
 * I/O-free so the agent path pays only for one JSON.stringify per row.
 */
export class AgentTranscriptRecordEncoder {
  private static readonly maxTrackedAgents = 2000;
  private static readonly maxMetadataBytes = 256;

  /** Identifies this writer process; stored in every row's file_identity. */
  readonly runId: string;
  /** Monotonic across every thread in this run, so it is monotonic per thread too. */
  private seq = 0;
  private readonly agentIds = new Map<string, string>();

  constructor(
    private readonly seal: AgentTranscriptWalletSeal = new AgentTranscriptWalletSeal(),
    private readonly deduplicator: PromptSnapshotDeduplicator = new PromptSnapshotDeduplicator(),
    private readonly sanitizer: AgentTranscriptPayloadSanitizer = new AgentTranscriptPayloadSanitizer(),
    private readonly clock: { now(): Date } = { now: () => new Date() },
    runId: string = randomUUID(),
  ) {
    this.runId = runId;
  }

  encode(threadId: string, sealed: SealedTranscriptEvent, tags: readonly string[] = []): EncodedTranscriptEvent {
    if (!sealed.event) return { lines: [], excluded: sealed.excluded };

    const media = this.sanitizer.omitMedia(sealed.event);
    const cleaned = media.value as PromptDedupEvent;
    const errors = [
      sealed.excluded > 0 ? 'wallet_entries_excluded' : null,
      media.omitted ? 'media_omitted' : null,
    ].filter(Boolean).join(',') || null;

    if (cleaned.type === 'graph_started') this.rememberAgent(threadId, cleaned.agentId);
    const { records } = this.deduplicator.encode(threadId, cleaned);
    const rowTags = [...new Set(tags.filter(tag => typeof tag === 'string' && tag.length > 0))];
    return { lines: records.map(record => this.serialize(threadId, record, errors, rowTags)), excluded: sealed.excluded };
  }

  /** Start the thread's next llm_call request from a full snapshot (after a dropped row or a delete). */
  forget(threadId: string): void {
    this.deduplicator.forget(threadId);
  }

  /** Wallet call ids to persist for a thread. */
  walletCallIds(threadId: string): string[] {
    return this.seal.callIds(threadId);
  }

  /** True when the thread's Postgres-saved wallet call ids must be merged (again). */
  needsWalletRestore(threadId: string): boolean {
    return this.seal.needsRestore(threadId);
  }

  /** Merge wallet call ids saved in Postgres (a second source behind the local registry). */
  restoreWalletCallIds(threadId: string, ids: readonly string[]): void {
    this.seal.restore(threadId, ids);
  }

  private serialize(threadId: string, record: PromptDedupEvent, errors: string | null, tags: string[]): AgentTranscriptSpoolLine {
    const eventType = this.metadata(record.type);
    const enrichModel = eventType === 'llm_call' || eventType === 'cli_event' || eventType === 'prompt_snapshot';
    const body: AgentTranscriptRecordBody = {
      v:         1,
      runId:     this.runId,
      seq:       ++this.seq,
      threadId,
      eventAt:   this.eventAt(record.ts),
      eventType,
      role:      this.metadata(record.role),
      agentId:   (eventType === 'graph_started' ? this.metadata(record.agentId) : null)
        ?? this.agentIds.get(threadId)
        ?? (eventType === 'cli_event' || (eventType === 'prompt_snapshot' && record.snapshotSource === 'cli_event_prompt')
          ? this.metadata(record.agent_id)
          : null),
      model:     enrichModel ? this.metadata(record.model) : null,
      provider:  enrichModel ? this.metadata(record.provider) : null,
      tags,
      error:     errors,
      event:     record,
    };
    const bodyJson = JSON.stringify(body);
    const sha = createHash('sha256').update(bodyJson, 'utf8').digest('hex');
    const line = `{"sha":"${ sha }","rec":${ bodyJson }}\n`;
    return { sha, line, bytes: Buffer.byteLength(line, 'utf8') };
  }

  private rememberAgent(threadId: string, agentId: unknown): void {
    const value = this.metadata(agentId);
    if (!value) return;
    this.agentIds.delete(threadId);
    if (this.agentIds.size >= AgentTranscriptRecordEncoder.maxTrackedAgents) {
      const oldest = this.agentIds.keys().next().value;
      if (oldest !== undefined) this.agentIds.delete(oldest);
    }
    this.agentIds.set(threadId, value);
  }

  private eventAt(ts: unknown): string {
    if (typeof ts === 'string') {
      const parsed = Date.parse(ts);
      if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
    }
    return this.clock.now().toISOString();
  }

  private metadata(value: unknown): string | null {
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > AgentTranscriptRecordEncoder.maxMetadataBytes) return null;
    return value;
  }
}

/** Reads a spool line back into the row Postgres stores. Used for live inserts and replay alike. */
export class AgentTranscriptSpoolLineDecoder {
  /** The row for one spool line, or null when the line is torn or not a transcript record. */
  decode(line: string): AgentTranscriptMessageInput | null {
    if (!line.trim()) return null;
    let parsed: { sha?: unknown; rec?: Partial<AgentTranscriptRecordBody> };
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    const rec = parsed?.rec;
    if (typeof parsed?.sha !== 'string' || !rec || typeof rec !== 'object'
      || typeof rec.runId !== 'string' || typeof rec.threadId !== 'string' || typeof rec.seq !== 'number') {
      return null;
    }
    return {
      thread_id:       rec.threadId,
      file_identity:   `direct:${ rec.runId }`,
      source_offset:   rec.seq,
      line_sha256:     parsed.sha,
      raw_line:        null,
      event_at:        rec.eventAt ?? null,
      event_type:      rec.eventType ?? null,
      role:            rec.role ?? null,
      job_id:          null,
      task_index:      null,
      agent_id:        rec.agentId ?? null,
      model:           rec.model ?? null,
      provider:        rec.provider ?? null,
      raw_event:       rec.event ?? null,
      ...(Array.isArray(rec.tags) ? { tags: rec.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
      raw_event_error: rec.error ?? null,
    };
  }
}
