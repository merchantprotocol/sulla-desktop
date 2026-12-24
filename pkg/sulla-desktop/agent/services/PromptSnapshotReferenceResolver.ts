// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** One transcript row that may contain a CLI prompt reference. */
export interface PromptReferenceRow {
  threadId: string;
  event:    unknown;
}

/** The same-thread snapshot rows needed to hydrate reference rows omitted by a page. */
export interface PromptSnapshotLookupKey {
  threadId:   string;
  snapshotId: string;
}

interface CliPromptSnapshot { payload: Record<string, unknown> }

interface CliPromptReference {
  inner: Record<string, unknown>;
  snapshotId?: string;
  fieldRefs: Record<string, string>;
  stdinForm?: 'same-as-prompt' | 'claude-stream-json';
}

/**
 * Restores the original `cli_event.event` prompt shape from the transcript
 * writer's `promptRef` plus its earlier `prompt_snapshot` record. Resolution
 * is intentionally scoped by thread: a reference never crosses a transcript
 * boundary, even when two threads share the same content hash.
 */
export class PromptSnapshotReferenceResolver {
  /** Snapshot ids referenced by rows but absent from the supplied page. */
  missingSnapshots(rows: readonly PromptReferenceRow[]): PromptSnapshotLookupKey[] {
    const snapshots = this.snapshotsIn(rows);
    const missing = new Map<string, PromptSnapshotLookupKey>();
    for (const row of rows) {
      const reference = this.reference(row.event);
      if (!reference) continue;
      const snapshotIds = reference.snapshotId ? [reference.snapshotId] : Object.values(reference.fieldRefs);
      for (const snapshotId of snapshotIds) {
        const key = this.key(row.threadId, snapshotId);
        if (!snapshots.has(key)) missing.set(key, { threadId: row.threadId, snapshotId });
      }
    }
    return [...missing.values()];
  }

  /** Hydrate references from snapshot rows in the page or the optional lookup rows. */
  resolve<T extends PromptReferenceRow>(
    rows: readonly T[],
    additionalSnapshots: readonly PromptReferenceRow[] = [],
  ): T[] {
    const snapshots = this.snapshotsIn([...rows, ...additionalSnapshots]);
    return rows.map((row) => {
      const reference = this.reference(row.event);
      if (!reference) return row;
      const event = this.record(row.event)!;
      const withoutReference = { ...event };
      delete withoutReference.promptRef;
      delete withoutReference.promptBase;
      delete withoutReference.promptFieldRefs;
      delete withoutReference.stdinForm;
      delete withoutReference.promptUnavailable;
      delete withoutReference.promptUnavailableFields;

      const resolvedInner = { ...reference.inner };
      const missingFields: string[] = [];
      if (reference.snapshotId) {
        const snapshot = snapshots.get(this.key(row.threadId, reference.snapshotId));
        if (snapshot) Object.assign(resolvedInner, snapshot.payload);
        else missingFields.push('snapshot');
      }
      for (const [field, snapshotId] of Object.entries(reference.fieldRefs)) {
        const snapshot = snapshots.get(this.key(row.threadId, snapshotId));
        if (!snapshot || !Object.prototype.hasOwnProperty.call(snapshot.payload, field)) {
          missingFields.push(field);
          continue;
        }
        resolvedInner[field] = snapshot.payload[field];
      }

      if (reference.stdinForm) {
        if (typeof resolvedInner.prompt !== 'string') {
          missingFields.push('stdin');
        } else if (reference.stdinForm === 'same-as-prompt') {
          resolvedInner.stdin = resolvedInner.prompt;
        } else {
          resolvedInner.stdin = `${ JSON.stringify({ type: 'user', message: { role: 'user', content: resolvedInner.prompt } }) }\n`;
        }
      }

      return {
        ...row,
        event: {
          ...withoutReference,
          event: resolvedInner,
          ...(missingFields.length > 0 ? {
            promptUnavailable: 'snapshot_missing',
            promptUnavailableFields: [...new Set(missingFields)],
          } : {}),
        },
      } as T;
    });
  }

  private snapshotsIn(rows: readonly PromptReferenceRow[]): Map<string, CliPromptSnapshot> {
    const snapshots = new Map<string, CliPromptSnapshot>();
    for (const row of rows) {
      const event = this.record(row.event);
      if (event?.type !== 'prompt_snapshot' || event.snapshotSource !== 'cli_event_prompt') continue;
      if (typeof event.snapshotId !== 'string' || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) continue;
      snapshots.set(this.key(row.threadId, event.snapshotId), {
        payload: event.payload as Record<string, unknown>,
      });
    }
    return snapshots;
  }

  private reference(eventValue: unknown): CliPromptReference | null {
    const event = this.record(eventValue);
    if (!event || event.type !== 'cli_event') return null;
    const inner = this.record(event.event);
    if (inner?.type !== 'prompt') return null;

    const fieldRefsValue = this.record(event.promptFieldRefs);
    const fieldRefs: Record<string, string> = {};
    for (const [field, snapshotId] of Object.entries(fieldRefsValue ?? {})) {
      if (typeof snapshotId === 'string') fieldRefs[field] = snapshotId;
    }
    const stdinForm = event.stdinForm === 'same-as-prompt' || event.stdinForm === 'claude-stream-json'
      ? event.stdinForm
      : undefined;
    const hasFieldRefs = Object.keys(fieldRefs).length > 0;
    if ((hasFieldRefs || stdinForm) && typeof event.promptRef === 'string' && !fieldRefs.prompt) fieldRefs.prompt = event.promptRef;
    if (hasFieldRefs || stdinForm) {
      return { inner, fieldRefs, stdinForm };
    }
    return typeof event.promptRef === 'string'
      ? { inner, snapshotId: event.promptRef, fieldRefs: {} }
      : null;
  }

  private record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  }

  private key(threadId: string, snapshotId: string): string {
    return `${ threadId }\u0000${ snapshotId }`;
  }
}
