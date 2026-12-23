// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type FilesChangeFeedSummary = { seq:string; paths:string[]; fileIds?:string[]; more:boolean };
export type FilesChangeFeedReader = (after:string, head:boolean, signal?:AbortSignal) => Promise<FilesChangeFeedSummary>;
export type FilesChangeFeedCallback = (seq:string, paths:string[], fileIds:string[]) => void | Promise<void>;

/** One serial, push-backed journal reader used by Files UI and Use Case subscribers. */
export class FilesChangeFeed {
  private static readonly BASE_RETRY_DELAY_MS = 1_000;
  private static readonly MAX_RETRY_DELAY_MS = 60_000;
  private static readonly REQUEST_TIMEOUT_MS = 30_000;
  private timer:ReturnType<typeof setTimeout> | undefined;
  private activeRequest:AbortController | undefined;
  private startup:Promise<void> | undefined;
  private stopped = false;
  private started = false;
  private seq = '0';
  private failures = 0;
  private initialized = false;

  constructor(
    private readonly read:FilesChangeFeedReader,
    private readonly changed:FilesChangeFeedCallback,
    private readonly log:(message:string) => void = () => undefined,
  ) {}

  /** UI callers retry a failed baseline; use-case startup can await it and reconcile infrastructure failures. */
  start():void {
    void this.startAndWait().catch(() => this.scheduleFailure());
  }

  async startAndWait():Promise<void> {
    if (this.started && this.initialized) return;
    if (this.startup) return this.startup;
    this.stopped = false;
    this.started = true;
    const startup = this.initialize();
    this.startup = startup;
    try {
      await startup;
    } finally {
      if (this.startup === startup) this.startup = undefined;
    }
  }

  stop():void {
    this.stopped = true;
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.activeRequest?.abort();
    this.activeRequest = undefined;
  }

  private async initialize():Promise<void> {
    const page = await this.readPage('0', true);
    if (this.stopped) return;
    const sequence = this.validSequence(page.seq);
    await this.changed(sequence, [...(page.paths ?? [])], [...(page.fileIds ?? [])]);
    if (this.stopped) return;
    this.seq = sequence;
    this.initialized = true;
    this.failures = 0;
    this.schedule(0);
  }

  private async poll():Promise<void> {
    try {
      const initial = !this.initialized;
      const readStartedAt = Date.now();
      const page = await this.readPage(this.seq, initial);
      const readDurationMs = Date.now() - readStartedAt;
      if (this.stopped) return;
      const nextSequence = this.validSequence(page.seq);
      const advanced = BigInt(nextSequence) > BigInt(this.seq);
      const paths = [...(page.paths ?? [])];
      const fileIds = [...(page.fileIds ?? [])];
      if (initial || (advanced && (paths.length > 0 || fileIds.length > 0))) await this.changed(nextSequence, paths, fileIds);
      if (this.stopped) return;
      this.seq = nextSequence;
      this.initialized = true;
      this.failures = 0;
      // Servers that ignore waitMs can answer an idle non-head read immediately;
      // keep that case from spinning while preserving parked long-poll behavior.
      const delay = !initial && !advanced && readDurationMs < FilesChangeFeed.BASE_RETRY_DELAY_MS
        ? FilesChangeFeed.BASE_RETRY_DELAY_MS
        : 0;
      this.schedule(delay);
    } catch {
      this.scheduleFailure();
    }
  }

  private async readPage(after:string, head:boolean):Promise<FilesChangeFeedSummary> {
    const controller = new AbortController();
    this.activeRequest = controller;
    const timeout = setTimeout(() => controller.abort(new Error('Files collection journal request timed out')),
      FilesChangeFeed.REQUEST_TIMEOUT_MS);
    try {
      return await this.read(after, head, controller.signal);
    } finally {
      clearTimeout(timeout);
      if (this.activeRequest === controller) this.activeRequest = undefined;
    }
  }

  private scheduleFailure():void {
    if (this.stopped) return;
    const exponent = Math.min(this.failures++, 6);
    const delay = Math.min(FilesChangeFeed.MAX_RETRY_DELAY_MS, FilesChangeFeed.BASE_RETRY_DELAY_MS * 2 ** exponent);
    this.log(`[Files] collection journal read failed; retrying in ${ delay }ms`);
    this.schedule(delay);
  }

  private validSequence(value:unknown):string {
    const sequence = String(value ?? '');
    if (!/^\d+$/.test(sequence)) throw new Error('Files returned an invalid journal sequence');
    return sequence;
  }

  private schedule(delay:number):void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, delay);
    this.timer.unref?.();
  }
}
