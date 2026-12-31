// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type MacLinkChatMetricName = 'sentToAck' | 'sentToFirstChunk' | 'stop';
export type MacLinkChatMetricSummary = { count: number; p50Ms: number | null; p95Ms: number | null };
export type MacLinkChatMetricsSnapshot = Record<MacLinkChatMetricName, MacLinkChatMetricSummary>;

/** Content-free timing marks for live latency checks. */
export class MacLinkChatMetrics {
  private readonly sentAt = new Map<string, number>();
  private readonly stopAt = new Map<string, number>();
  private readonly values: Record<MacLinkChatMetricName, number[]> = { sentToAck: [], sentToFirstChunk: [], stop: [] };
  private readonly acknowledgements = new Set<string>();
  private readonly firstChunkSeen = new Set<string>();

  constructor(private readonly now: () => number = () => Date.now(), private readonly debug: (line: string) => void = () => undefined) {}

  sent(runId: string): void { this.sentAt.set(runId, this.now()) }

  acknowledged(runId: string): void {
    if (this.acknowledgements.has(runId)) return;
    this.acknowledgements.add(runId);
    this.recordFrom('sentToAck', runId, this.sentAt.get(runId));
  }

  firstChunk(runId: string): void {
    if (this.firstChunkSeen.has(runId)) return;
    this.firstChunkSeen.add(runId);
    this.recordFrom('sentToFirstChunk', runId, this.sentAt.get(runId));
  }

  stopRequested(runId: string): void { this.stopAt.set(runId, this.now()) }

  stopped(runId: string): void {
    this.recordFrom('stop', runId, this.stopAt.get(runId));
    this.complete(runId);
  }

  complete(runId: string): void {
    this.sentAt.delete(runId);
    this.stopAt.delete(runId);
    this.acknowledgements.delete(runId);
    this.firstChunkSeen.delete(runId);
  }

  snapshot(): MacLinkChatMetricsSnapshot {
    return {
      sentToAck: this.summarize(this.values.sentToAck),
      sentToFirstChunk: this.summarize(this.values.sentToFirstChunk),
      stop: this.summarize(this.values.stop),
    };
  }

  private recordFrom(metric: MacLinkChatMetricName, key: string, startedAt: number | undefined): void {
    if (startedAt === undefined) return;
    const elapsed = Math.max(0, this.now() - startedAt);
    const values = this.values[metric];
    values.push(elapsed);
    if (values.length > 1000) values.splice(0, values.length - 1000);
    this.debug(`MacLink chat ${ metric } ${ elapsed }ms`);
  }

  private summarize(samples: readonly number[]): MacLinkChatMetricSummary {
    const ordered = [...samples].sort((left, right) => left - right);
    const percentile = (value: number) => ordered.length ? ordered[Math.max(0, Math.ceil(ordered.length * value) - 1)] : null;
    return { count: ordered.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
  }
}
