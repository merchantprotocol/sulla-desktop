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
      const key = this.key(row.threadId, reference.snapshotId);
      if (!snapshots.has(key)) missing.set(key, { threadId: row.threadId, snapshotId: reference.snapshotId });
    }
    return [...missing.values()];
  }

  /** True when an event is a CLI prompt reference rather than a full old-format row. */
  hasReference(event: unknown): boolean {
    return this.reference(event) !== null;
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
      const snapshot = snapshots.get(this.key(row.threadId, reference.snapshotId));
      if (!snapshot) return row;

      const event = this.record(row.event)!;
      const withoutReference = { ...event };
      delete withoutReference.promptRef;
      delete withoutReference.promptBase;
      return {
        ...row,
        event: {
          ...withoutReference,
          event: { ...reference.inner, ...snapshot.payload },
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

  private reference(eventValue: unknown): { snapshotId: string; inner: Record<string, unknown> } | null {
    const event = this.record(eventValue);
    if (!event || event.type !== 'cli_event' || typeof event.promptRef !== 'string') return null;
    const inner = this.record(event.event);
    return inner?.type === 'prompt' ? { snapshotId: event.promptRef, inner } : null;
  }

  private record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  }

  private key(threadId: string, snapshotId: string): string {
    return `${ threadId }\u0000${ snapshotId }`;
  }
}
