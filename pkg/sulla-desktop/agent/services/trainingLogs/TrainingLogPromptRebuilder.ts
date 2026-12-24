// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

import { PromptSnapshotDeduplicator } from '../PromptSnapshotDeduplicator';
import { PromptSnapshotReferenceResolver } from '../PromptSnapshotReferenceResolver';

/** One model call's full prompt, rebuilt from a training-log export. */
export interface RebuiltPrompt {
  /** 0-based position of this request among the file's llm_call requests. */
  callIndex:  number;
  /** 1-based line number of the request record. */
  line:       number;
  ts:         unknown;
  /** Snapshot the prompt came from; undefined for old-format lines that carry the whole prompt. */
  snapshotId: string | undefined;
  system?:    unknown;
  tools?:     unknown;
  messages:   unknown[];
  /** The request's own fields (model, provider, maxTokens, temperature, metrics…), without prompt references. */
  request:    Record<string, unknown>;
}

interface StoredSnapshot {
  system?:  unknown;
  tools?:   unknown;
  messages: unknown[];
}

/**
 * Replays export lines in order and rebuilds each llm_call request's full
 * prompt. Pure: feed it lines, get prompts. Holds every snapshot of the file
 * plus the previous request's messages.
 */
export class TrainingLogPromptReplay {
  private static readonly referenceFields = new Set(['promptRef', 'promptBase', 'baseMessageCount', 'newMessages']);

  private readonly snapshots = new Map<string, StoredSnapshot>();
  private previous: { snapshotId: string | undefined; messages: unknown[] } | null = null;
  private lineNumber = 0;
  private callCount = 0;

  /** Accept the next line; returns the rebuilt prompt when the line is an llm_call request. */
  accept(rawLine: string): RebuiltPrompt | null {
    this.lineNumber += 1;
    const text = rawLine.trim();
    if (!text) return null;

    let record: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      record = parsed as Record<string, unknown>;
    } catch {
      // A torn final line (force-quit mid-append) is skipped, not fatal.
      return null;
    }

    if (record.type === PromptSnapshotDeduplicator.snapshotType) {
      this.storeSnapshot(record);
      return null;
    }
    if (record.type !== 'llm_call' || record.direction !== 'request') return null;
    return typeof record.promptRef === 'string' ? this.rebuildReference(record) : this.rebuildFull(record);
  }

  private storeSnapshot(record: Record<string, unknown>): void {
    if (record.snapshotSource === 'cli_event_prompt') return;
    if (typeof record.snapshotId !== 'string' || !Array.isArray(record.messages)) {
      throw new Error(`Line ${ this.lineNumber }: prompt_snapshot without snapshotId or messages`);
    }
    this.snapshots.set(record.snapshotId, {
      ...(Object.prototype.hasOwnProperty.call(record, 'system') ? { system: record.system } : {}),
      ...(Object.prototype.hasOwnProperty.call(record, 'tools') ? { tools: record.tools } : {}),
      messages: record.messages,
    });
  }

  private rebuildReference(record: Record<string, unknown>): RebuiltPrompt {
    const snapshotId = record.promptRef as string;
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) throw new Error(`Line ${ this.lineNumber }: prompt_snapshot ${ snapshotId } is not earlier in the file`);

    const base = this.baseMessages(record, snapshotId, snapshot);
    const baseMessageCount = Number(record.baseMessageCount);
    if (!Number.isInteger(baseMessageCount) || baseMessageCount < 0 || baseMessageCount > base.length) {
      throw new Error(`Line ${ this.lineNumber }: baseMessageCount ${ String(record.baseMessageCount) } does not fit the ${ base.length } base messages`);
    }
    const newMessages = Array.isArray(record.newMessages) ? record.newMessages : [];
    const messages = [...base.slice(0, baseMessageCount), ...newMessages];
    const request: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(record)) {
      if (!TrainingLogPromptReplay.referenceFields.has(key)) request[key] = value;
    }
    return this.emit(record, snapshotId, { ...this.frame(snapshot), messages }, request);
  }

  private baseMessages(record: Record<string, unknown>, snapshotId: string, snapshot: StoredSnapshot): unknown[] {
    if (record.promptBase !== 'previous') return snapshot.messages;
    if (!this.previous || this.previous.snapshotId !== snapshotId) {
      throw new Error(`Line ${ this.lineNumber }: request continues a previous call of ${ snapshotId } that is not in the file`);
    }
    return this.previous.messages;
  }

  /** Old-format request that still carries its whole prompt. */
  private rebuildFull(record: Record<string, unknown>): RebuiltPrompt | null {
    if (!Array.isArray(record.messages)) return null;
    const { system, tools, messages, ...request } = record;

    return this.emit(record, undefined, {
      ...(system === undefined ? {} : { system }),
      ...(tools === undefined ? {} : { tools }),
      messages: messages as unknown[],
    }, request);
  }

  private frame(snapshot: StoredSnapshot): Omit<StoredSnapshot, 'messages'> {
    return {
      ...(Object.prototype.hasOwnProperty.call(snapshot, 'system') ? { system: snapshot.system } : {}),
      ...(Object.prototype.hasOwnProperty.call(snapshot, 'tools') ? { tools: snapshot.tools } : {}),
    };
  }

  private emit(record: Record<string, unknown>, snapshotId: string | undefined, prompt: StoredSnapshot, request: Record<string, unknown>): RebuiltPrompt {
    this.previous = { snapshotId, messages: prompt.messages };
    return {
      callIndex: this.callCount++,
      line:      this.lineNumber,
      ts:        record.ts,
      snapshotId,
      ...prompt,
      request,
    };
  }
}

/**
 * Reads a conv_<id>.jsonl training export and rebuilds full prompts.
 * A training-data tool only: conversation history comes from Postgres.
 */
export class TrainingLogPromptRebuilder {
  /** Every call's full prompt, in file order, one at a time. */
  async *prompts(filePath: string): AsyncGenerator<RebuiltPrompt> {
    const replay = new TrainingLogPromptReplay();
    const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf-8' }), crlfDelay: Infinity });

    try {
      for await (const line of lines) {
        const prompt = replay.accept(line);
        if (prompt) yield prompt;
      }
    } finally {
      lines.close();
    }
  }

  /** Full CLI prompt events from the same export, restored from their prompt_snapshot rows. */
  async *cliPrompts(filePath: string): AsyncGenerator<Record<string, unknown>> {
    const replay = new TrainingLogCliPromptReplay();
    const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf-8' }), crlfDelay: Infinity });

    try {
      for await (const line of lines) {
        const event = replay.accept(line);
        if (event) yield event;
      }
    } finally {
      lines.close();
    }
  }

  /** The full prompt of the call at callIndex (0-based), or null when the file has fewer calls. */
  async rebuildCall(filePath: string, callIndex: number): Promise<RebuiltPrompt | null> {
    for await (const prompt of this.prompts(filePath)) {
      if (prompt.callIndex === callIndex) return prompt;
    }
    return null;
  }

  /** Rebuild every call from lines already in memory. */
  rebuildLines(lines: Iterable<string>): RebuiltPrompt[] {
    const replay = new TrainingLogPromptReplay();
    const prompts: RebuiltPrompt[] = [];

    for (const line of lines) {
      const prompt = replay.accept(line);
      if (prompt) prompts.push(prompt);
    }
    return prompts;
  }
}

/** Resolves the new lossless CLI-prompt records in one training-log file. */
class TrainingLogCliPromptReplay {
  private readonly snapshots = new Map<string, Record<string, unknown>>();
  private readonly resolver = new PromptSnapshotReferenceResolver();

  accept(rawLine: string): Record<string, unknown> | null {
    const text = rawLine.trim();
    if (!text) return null;
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      event = parsed as Record<string, unknown>;
    } catch {
      return null;
    }

    if (event.type === 'prompt_snapshot' && event.snapshotSource === 'cli_event_prompt'
      && typeof event.snapshotId === 'string') {
      this.snapshots.set(event.snapshotId, event);
      return null;
    }
    const inner = event.event && typeof event.event === 'object' && !Array.isArray(event.event)
      ? event.event as Record<string, unknown>
      : null;
    if (event.type !== 'cli_event' || inner?.type !== 'prompt') return null;
    const snapshotIds = this.snapshotIds(event);
    if (snapshotIds.length === 0 && event.stdinForm !== 'same-as-prompt' && event.stdinForm !== 'claude-stream-json') return event;

    const snapshots = snapshotIds
      .map(snapshotId => this.snapshots.get(snapshotId))
      .filter((snapshot): snapshot is Record<string, unknown> => snapshot !== undefined)
      .map(snapshot => ({ threadId: '', event: snapshot }));
    const [resolved] = this.resolver.resolve(
      [{ threadId: '', event }],
      snapshots,
    );
    return resolved?.event && typeof resolved.event === 'object' && !Array.isArray(resolved.event)
      ? resolved.event as Record<string, unknown>
      : null;
  }

  private snapshotIds(event: Record<string, unknown>): string[] {
    const ids = new Set<string>();
    if (typeof event.promptRef === 'string') ids.add(event.promptRef);
    if (event.promptFieldRefs && typeof event.promptFieldRefs === 'object' && !Array.isArray(event.promptFieldRefs)) {
      for (const value of Object.values(event.promptFieldRefs as Record<string, unknown>)) {
        if (typeof value === 'string') ids.add(value);
      }
    }
    return [...ids];
  }
}
