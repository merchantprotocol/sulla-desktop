// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Session-token registry behind MCPServerHost: maps a Bearer token (handed to
 * a Claude Code / Codex process for its MCP config and `sulla` CLI calls) to
 * the live graph state those calls should act on.
 *
 * Kept free of express / MCP SDK imports so the expiry rules are unit-testable.
 */

import { randomBytes } from 'crypto';
import { toolSessionOrigin } from '@pkg/agent/services/ToolSessionOrigin';

import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';

// Default session lifetime. Claude Code calls are short (usually <60s), but
// workflow orchestration can take longer — 10 min leaves room.
export const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;

/**
 * A live Claude Code invocation bound to a specific graph instance. Tools
 * called over MCP during the invocation operate on `state` — they can
 * read/mutate the calling graph's metadata directly, which is the whole
 * point of the in-process bridge.
 */
export type ClerkSessionAuthority = 'ordinary' | 'local';

export interface ToolSessionBindingMatch {
  sub:         string;
  org_id?:     string;
  agent_id?:   string;
  pod_id?:     string;
  job_id?:     string;
  thread_id?:  string;
  task_index?: number;
  device_id?:  string;
}

export interface ToolSession {
  /** Never projected into tokens, graph metadata, or caller-supplied execution contexts. */
  clerk:             ClerkSessionAuthority;
  id:                string;
  /** Opaque Desktop-owned generation used to fence Clerk calls to this session issuance/rebind. */
  clerkGeneration:   string;
  /** Lease transport protocol attached by the Desktop launcher; absent means unverified. */
  transportVersion?: '1' | '2';
  state:             BaseThreadState;
  createdAt:         number;
  lastUsedAt:        number;
  expiresAt:         number;
  /** Idle lifetime: every use slides `expiresAt` to `now + ttlMs`. */
  ttlMs:             number;
  /** Verified container identity projected into in-process tool dispatch. */
  executionContext?: ToolExecutionContext;
  /**
   * Set once when the session is minted for a container binding and never cleared:
   * a rebind that drops the binding must not turn it into a host-local caller.
   */
  containerBound?: true;
}

export class ToolSessionRegistry {
  private readonly sessions = new Map<string, ToolSession>();
  private readonly invalidationListeners = new Map<string, Set<() => void>>();

  // Only launcher defaults outlive idle eviction. Revocation/stop invalidates the
  // captured owner marker even when the session record has already been swept.
  private readonly launcherOwners = new Map<string, symbol>();

  hasLauncherOwner(id: string): boolean {
    return this.launcherOwners.has(id);
  }

  ownLauncher(id: string): () => boolean {
    const session = this.peek(id);
    if (!session || this.launcherOwners.has(id)) throw new Error('Launcher session unavailable or already owned');
    const owner = Symbol();
    this.launcherOwners.set(id, owner);
    return () => this.launcherOwners.get(id) === owner;
  }

  register(
    state: BaseThreadState,
    ttlMs: number = DEFAULT_SESSION_TTL_MS,
    executionContext?: ToolExecutionContext,
    transportVersion?: '1' | '2',
  ): string {
    const id = randomBytes(24).toString('base64url');

    this.put(id, state, ttlMs, executionContext, false, transportVersion);
    return id;
  }

  revoke(id: string): void {
    this.invalidate(id);
    this.launcherOwners.delete(id);
    this.sessions.delete(id);
  }

  /** A caller bound to this issuance must be cancelled before the token is reused or removed. */
  watchInvalidation(id: string, generation: string, listener: () => void): () => void {
    const session = this.peek(id);
    if (session?.clerkGeneration !== generation) { listener(); return () => {} }
    const listeners = this.invalidationListeners.get(id) ?? new Set<() => void>();
    listeners.add(listener);
    this.invalidationListeners.set(id, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.invalidationListeners.delete(id);
    };
  }

  /**
   * Re-point a token at a new graph state and refresh its TTL. A token that
   * was reaped while its process sat idle is revived under the same id — the
   * process cannot pick up a replacement, so minting a new one would leave
   * every CLI/MCP call in the turn on "Expired tool session". Keeps the
   * session's own TTL unless one is passed.
   */
  rebind(id: string, state: BaseThreadState, ttlMs?: number, executionContext?: ToolExecutionContext, transportVersion?: '1' | '2'): boolean {
    if (!id) return false;
    const session = this.peek(id);
    if (!session) {
      // A revived token cannot prove it was originally a host-local root.
      this.put(id, state, ttlMs ?? DEFAULT_SESSION_TTL_MS, executionContext, true, transportVersion);
      return true;
    }
    const now = Date.now();
    this.invalidate(id);
    if (ttlMs !== undefined) session.ttlMs = ttlMs;
    // Losing a container binding must never turn its process into a trusted desktop root.
    session.clerk = this.initialAuthority(executionContext, session.clerk !== 'local' || !!session.executionContext);
    session.state = state;
    session.executionContext = executionContext;
    session.clerkGeneration = randomBytes(24).toString('hex');
    session.transportVersion = transportVersion;
    session.lastUsedAt = now;
    session.expiresAt = now + session.ttlMs;
    return true;
  }

  /**
   * Extend a live, ordinary container session's TTL and capability expiry in place
   * without rotating `jti` / `clerkGeneration` or firing invalidation listeners.
   * Fails closed unless the session is live, ordinary, pinned to the exact graph state,
   * and matches every live container binding claim.
   */
  extendTtl(
    id: string,
    expectedState: BaseThreadState,
    ttlMs: number,
    expectedBinding: ToolSessionBindingMatch,
  ): ToolSession | null {
    if (!id || !Number.isFinite(ttlMs) || ttlMs <= 0 || !expectedBinding) return null;
    const now = Date.now();
    const session = this.peek(id, now);
    if (!session) return null;
    if (session.state !== expectedState || session.clerk !== 'ordinary') return null;
    const ctx = session.executionContext;
    if (!ctx || !ctx.jti || !Number.isFinite(ctx.exp) || ctx.exp * 1_000 <= now) return null;
    if (
      ctx.sub !== expectedBinding.sub
      || ctx.org_id !== expectedBinding.org_id
      || ctx.agent_id !== expectedBinding.agent_id
      || ctx.pod_id !== expectedBinding.pod_id
      || ctx.job_id !== expectedBinding.job_id
      || ctx.thread_id !== expectedBinding.thread_id
      || ctx.task_index !== expectedBinding.task_index
      || ctx.device_id !== expectedBinding.device_id
    ) {
      return null;
    }
    session.lastUsedAt = now;
    session.ttlMs = Math.max(session.ttlMs, ttlMs);
    session.expiresAt = Math.max(session.expiresAt, now + ttlMs);
    session.executionContext = {
      ...ctx,
      exp: Math.max(ctx.exp, Math.ceil((now + ttlMs) / 1000)),
    };
    return session;
  }

  /** Maintenance lookup must not keep an idle provider session alive. */
  peek(id: string, now = Date.now()): ToolSession | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.invalidate(id);
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  get(id: string): ToolSession | null {
    const now = Date.now();
    const session = this.peek(id, now);
    if (!session) return null;
    // Sliding expiry: a session in active use never times out mid-turn.
    session.lastUsedAt = now;
    session.expiresAt = Math.max(session.expiresAt, now + session.ttlMs);
    return session;
  }

  sweepExpired(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.invalidate(id);
        this.sessions.delete(id);
      }
    }
  }

  get size(): number {
    return this.sessions.size;
  }

  clear(): void {
    for (const id of this.sessions.keys()) this.invalidate(id);
    this.launcherOwners.clear();
    this.sessions.clear();
  }

  private invalidate(id: string): void {
    const listeners = this.invalidationListeners.get(id);
    if (!listeners) return;
    this.invalidationListeners.delete(id);
    for (const listener of listeners) {
      try { listener() } catch { /* A faulty observer cannot block session revocation. */ }
    }
  }

  private initialAuthority(context: ToolExecutionContext | undefined, ordinaryOnly = false): ClerkSessionAuthority {
    return context || ordinaryOnly || toolSessionOrigin.ordinaryOnly ? 'ordinary' : 'local';
  }

  private put(
    id: string,
    state: BaseThreadState,
    ttlMs: number,
    executionContext?: ToolExecutionContext,
    ordinaryOnly = false,
    transportVersion?: '1' | '2',
  ): void {
    const now = Date.now();

    this.sessions.set(id, {
      id,
      state,
      clerk:           this.initialAuthority(executionContext, ordinaryOnly),
      clerkGeneration: randomBytes(24).toString('hex'),
      transportVersion,
      createdAt:       now,
      lastUsedAt:      now,
      expiresAt:       now + ttlMs,
      ttlMs,
      executionContext,
      ...(executionContext ? { containerBound: true as const } : {}),
    });
  }
}
