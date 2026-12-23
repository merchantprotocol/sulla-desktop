// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface UseCaseFilesJournalChange {
  fileId?: string;
  path?: string;
}

type JournalChangeSummary = { seq: string; paths: string[]; more: boolean };
type JournalEntry = { seq?: string | number; file_id?: string; file?: { id?: string; path?: string }; path?: string };
type FilesRequest = (endpoint: string, init?: RequestInit) => Promise<Response>;

/** Serial owner-home journal reader for Files-backed Use Cases. */
export class UseCaseFilesJournalFeed {
  private static readonly POLL_INTERVAL_MS = 1_000;
  private static readonly MAX_RETRY_DELAY_MS = 30_000;
  private sequence = '0';
  private timer?: NodeJS.Timeout;
  private started = false;
  private stopped = false;
  private failures = 0;

  constructor(
    readonly collectionId: string,
    private readonly request: FilesRequest,
    private readonly changed: (changes: readonly UseCaseFilesJournalChange[]) => Promise<void>,
    private readonly log: (message: string) => void,
  ) {}

  /** Baseline the journal before startup reconciliation, then observe subsequent writes. */
  async start(): Promise<void> {
    if (this.started) return;
    this.stopped = false;
    this.started = true;
    try {
      const page = await this.json<{ seq: string }>(`/v1/collections/${ encodeURIComponent(this.collectionId) }/journal?after=0&changesOnly=true&head=true`);
      this.sequence = this.validSequence(page.seq);
      this.schedule(UseCaseFilesJournalFeed.POLL_INTERVAL_MS);
    } catch (error) {
      this.started = false;
      throw error;
    }
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async poll(): Promise<void> {
    let delay = UseCaseFilesJournalFeed.POLL_INTERVAL_MS;
    try {
      const summary = await this.json<JournalChangeSummary>(`/v1/collections/${ encodeURIComponent(this.collectionId) }/journal?after=${ encodeURIComponent(this.sequence) }&changesOnly=true`);
      if (this.stopped) return;
      const nextSequence = this.validSequence(summary.seq);
      if (BigInt(nextSequence) > BigInt(this.sequence)) {
        if (summary.paths.length) {
          const rows = await this.json<JournalEntry[]>(`/v1/collections/${ encodeURIComponent(this.collectionId) }/journal?after=${ encodeURIComponent(this.sequence) }`);
          if (this.stopped) return;
          const end = BigInt(nextSequence);
          const changes = rows.flatMap(row => {
            const seq = typeof row.seq === 'string' || typeof row.seq === 'number' ? String(row.seq) : '';
            if (!/^\d+$/.test(seq) || BigInt(seq) > end) return [];
            const fileId = row.file_id ?? row.file?.id;
            const path = row.file?.path ?? row.path;
            return [{ ...(typeof fileId === 'string' ? { fileId } : {}), ...(typeof path === 'string' ? { path } : {}) }];
          });
          await this.changed(changes);
        }
        this.sequence = nextSequence;
      }
      this.failures = 0;
      if (summary.more) delay = 0;
    } catch {
      this.failures++;
      delay = Math.min(UseCaseFilesJournalFeed.MAX_RETRY_DELAY_MS, 1_000 * 2 ** Math.min(this.failures, 5));
      this.log(`[UseCases] Files change journal read failed; retrying in ${ delay }ms`);
    }
    if (!this.stopped) this.schedule(delay);
  }

  private async json<T>(endpoint: string): Promise<T> {
    const response = await this.request(endpoint, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`Files journal request failed (${ response.status })`);
    return response.json() as Promise<T>;
  }

  private validSequence(value: unknown): string {
    const sequence = String(value ?? '');
    if (!/^\d+$/.test(sequence)) throw new Error('Files returned an invalid journal sequence');
    return sequence;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, delay);
    this.timer.unref?.();
  }
}
