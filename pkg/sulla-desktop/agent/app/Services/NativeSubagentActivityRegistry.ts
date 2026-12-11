// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type NativeSubagentProvider = 'antigravity' | 'claude-code' | 'codex' | 'cli';
export type NativeSubagentState = 'working' | 'done' | 'failed' | 'stopped';
export type NativeSubagentTerminalState = Exclude<NativeSubagentState, 'working'>;

/** A provider-internal sub-agent call (Claude Code Agent/Task, Antigravity invoke_subagent). Labels only, never prompts. */
export interface NativeSubagentEntry {
  threadId:       string;
  invocationId:   string;
  provider:       NativeSubagentProvider;
  role:           string | null;
  label:          string | null;
  state:          NativeSubagentState;
  startedAt:      number;
  endedAt:        number | null;
  lastActivityAt: number;
  turnId?:        string;
}

export interface NativeSubagentStart {
  threadId:     string;
  invocationId: string;
  provider:     NativeSubagentProvider;
  role?:        string | null;
  label?:       string | null;
  turnId?:      string;
}

export interface NativeSubagentRegistryOptions { maxEntries?: number; terminalTtlMs?: number }

const MAX_TEXT = 80;

/** Bounded, in-memory presentation registry. Working entries are settled by the owning provider turn, never by TTL. */
export class NativeSubagentActivityRegistry {
  private readonly entries = new Map<string, NativeSubagentEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly maxEntries: number;
  private readonly terminalTtlMs: number;

  constructor(private readonly clock: () => number = Date.now, options: NativeSubagentRegistryOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 200);
    this.terminalTtlMs = Math.max(0, options.terminalTtlMs ?? 10 * 60_000);
  }

  static sanitize(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const text = value.replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, MAX_TEXT) : null;
  }

  start(input: NativeSubagentStart): void {
    if (!input.threadId || !input.invocationId) return;
    const now = this.clock();
    const key = this.key(input.threadId, input.invocationId);
    const role = NativeSubagentActivityRegistry.sanitize(input.role);
    const label = NativeSubagentActivityRegistry.sanitize(input.label);
    const existing = this.entries.get(key);
    if (existing && existing.state === 'working') {
      existing.role ??= role;
      existing.label ??= label;
      if (!existing.turnId && input.turnId) existing.turnId = input.turnId;
      existing.lastActivityAt = now;
    } else {
      if (existing) this.entries.delete(key);
      this.entries.set(key, {
        threadId: input.threadId, invocationId: input.invocationId, provider: input.provider, role, label,
        state: 'working', startedAt: now, endedAt: null, lastActivityAt: now,
        ...(input.turnId ? { turnId: input.turnId } : {}),
      });
      this.evict();
    }
    this.emit();
  }

  complete(threadId: string, invocationId: string, state: NativeSubagentTerminalState): void {
    const entry = this.entries.get(this.key(threadId, invocationId));
    if (!entry || entry.state !== 'working') return;
    this.settle(entry, state, this.clock());
    this.emit();
  }

  /** Settle every still-working entry of a provider turn so no row can stay `working` after the turn ends. */
  settleTurn(threadId: string, turnId: string | undefined, state: NativeSubagentTerminalState = 'stopped'): void {
    const now = this.clock();
    let changed = false;
    for (const entry of this.entries.values()) {
      if (entry.threadId !== threadId || entry.state !== 'working') continue;
      if (turnId !== undefined && entry.turnId !== turnId) continue;
      this.settle(entry, state, now);
      changed = true;
    }
    if (changed) this.emit();
  }

  list(): NativeSubagentEntry[] {
    const now = this.clock();
    for (const [key, entry] of this.entries) {
      if (entry.endedAt !== null && now - entry.endedAt > this.terminalTtlMs) this.entries.delete(key);
    }
    return [...this.entries.values()].map(entry => ({ ...entry }));
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener) };
  }

  private settle(entry: NativeSubagentEntry, state: NativeSubagentTerminalState, now: number): void {
    entry.state = state;
    entry.endedAt = now;
    entry.lastActivityAt = now;
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries) {
      const terminal = [...this.entries].find(([, entry]) => entry.state !== 'working');
      const victim = terminal?.[0] ?? this.entries.keys().next().value;
      if (victim === undefined) return;
      this.entries.delete(victim);
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try { listener() } catch { /* presentation listeners are best-effort */ }
    }
  }

  private key(threadId: string, invocationId: string): string { return `${ threadId }\u0000${ invocationId }` }
}

/** Process-wide instance shared by provider hooks (writers) and the agent-state projector (reader). */
export class NativeSubagentActivity {
  static readonly shared = new NativeSubagentActivityRegistry();
}
