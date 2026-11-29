// SPDX-License-Identifier: GPL-2.0-or-later
import type { AgentModelStatusValue } from '../../shared/agentState/AgentModelStatus';

/** Read-only presentation telemetry, never used for routing or recovery decisions. */
export class AgentModelStatusRegistry {
  private static readonly listeners = new Set<() => void>();
  static onChange(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private static readonly statuses = new Map<string, AgentModelStatusValue>();
  static record(threadId: string, value: AgentModelStatusValue): void {
    if (!this.storeStatus(threadId, value)) return;
    this.notifyChange();
  }

  private static readonly responses = new Map<string, AgentModelStatusValue[]>();
  static recordResponse(threadId: string, models: AgentModelStatusValue[]): void {
    const previous = this.responses.get(threadId);
    const responsesChanged = !this.sameStatuses(previous, models);
    if (responsesChanged) {
      this.responses.delete(threadId);
      this.responses.set(threadId, models);
      if (this.responses.size > 1024) this.responses.delete(this.responses.keys().next().value!);
    }
    const latestResponse = models.at(-1);
    const statusChanged = latestResponse ? this.storeStatus(threadId, latestResponse) : false;
    if (responsesChanged || statusChanged) this.notifyChange();
  }
  static responsesFor(threadId?: string | null): AgentModelStatusValue[] | undefined {
    return threadId ? this.responses.get(threadId) : undefined;
  }

  static get(threadId?: string | null): AgentModelStatusValue | undefined { return threadId ? this.statuses.get(threadId) : undefined }

  private static storeStatus(threadId: string, value: AgentModelStatusValue): boolean {
    const previous = this.statuses.get(threadId);
    if (previous && this.sameStatus(previous, value)) return false;
    this.statuses.delete(threadId);
    this.statuses.set(threadId, value);
    if (this.statuses.size > 1024) this.statuses.delete(this.statuses.keys().next().value!);
    return true;
  }

  private static sameStatuses(left: readonly AgentModelStatusValue[] | undefined, right: readonly AgentModelStatusValue[]): boolean {
    if (!left || left.length !== right.length) return false;
    return left.every((status, index) => this.sameStatus(status, right[index]));
  }

  private static sameStatus(left: AgentModelStatusValue, right: AgentModelStatusValue): boolean {
    return left.model === right.model && left.provider === right.provider && left.effort === right.effort &&
      left.source === right.source && left.mapping === right.mapping && left.modelEvidence === right.modelEvidence &&
      JSON.stringify(left.fallbackFrom) === JSON.stringify(right.fallbackFrom);
  }

  private static notifyChange(): void { for (const listener of this.listeners) listener() }
}
