// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerPresenceOutcome, ConversationServerPresenceRequest } from '../../shared/conversationServerPresenceContract';
import type { ConversationTimers } from './ConversationInboxController';

/** The renderer's view of the presence IPC channels. Implementations must resolve, never reject. */
export interface ConversationServerPresenceIpc {
  heartbeat(request: ConversationServerPresenceRequest): Promise<ConversationServerPresenceOutcome>;
  release(request: ConversationServerPresenceRequest): Promise<ConversationServerPresenceOutcome>;
}

/**
 * Keeps this window counted as "online" in the server it has open (sulla-workers CLOUD-3): while a server
 * is open, the page is on screen (window focused, document visible, its tab shown) and the user is signed
 * in, it renews one lease about every 30 s. Losing the screen, leaving the server, signing out and closing
 * the page all release the lease at once; the 90 s TTL covers a release that never arrives. It goes quiet
 * for the rest of that visit when Cloud has no presence route (older Cloud) or the viewer is not a member.
 * Every failure is silent: presence only feeds an online count, never the UI.
 */
export class ConversationServerPresenceHeartbeat {
  static readonly DEFAULT_INTERVAL_MS = 30_000;
  private static readonly MIN_INTERVAL_MS = 10_000;
  private static readonly MAX_INTERVAL_MS = 60_000;

  private serverId: string | null = null;
  private focused = false;
  private signedIn = true;
  /** Cloud answered "signed out" to a renewal; cleared by any new server, focus, retry or Cloud status update. */
  private authRefused = false;
  private disposed = false;
  /** The server whose lease Cloud may still hold for this window, so losing the screen can release the lease. */
  private leasedServerId: string | null = null;
  /** The open server Cloud refused (no route, not a member, bad request); retried on the next visit. */
  private refusedServerId: string | null = null;
  private timer: number | null = null;
  /** A heartbeat request for the current generation is awaiting its answer. */
  private inFlight = false;
  private intervalMs = ConversationServerPresenceHeartbeat.DEFAULT_INTERVAL_MS;
  /** Bumped on every state change so a late answer for an old state is ignored. */
  private generation = 0;
  /** Requests go out one after another, so a release never overtakes the renewal it undoes. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly leaseId: string;

  constructor(
    private readonly ipc: ConversationServerPresenceIpc | null,
    private readonly timers: ConversationTimers,
    leaseIds: () => string = () => globalThis.crypto.randomUUID(),
  ) {
    this.leaseId = leaseIds();
  }

  /** The server the page has open, or null for DMs/Discover. */
  setServer(serverId: string | null): void {
    if (serverId === this.serverId) return;
    this.release();
    this.serverId = serverId;
    this.refusedServerId = null;
    this.authRefused = false;
    this.sync();
  }

  /** Whether the page is on screen: losing it releases the lease but keeps the server, so regaining it leases again. */
  setFocused(focused: boolean): void {
    if (focused === this.focused) return;
    this.focused = focused;
    if (focused) this.authRefused = false;
    else this.release();
    this.sync();
  }

  /** Sign-out releases the lease (best effort: the session may already be gone) and stops; sign-in resumes. */
  setSignedIn(signedIn: boolean): void {
    if (signedIn === this.signedIn) return;
    this.signedIn = signedIn;
    this.authRefused = false;
    if (!signedIn) this.release();
    this.sync();
  }

  /** Try the open server again: after the viewer joined it, or after any Cloud status update. */
  retry(): void {
    this.refusedServerId = null;
    this.authRefused = false;
    this.sync();
  }

  /** Page unmount: release the lease and never send again. */
  stop(): void {
    this.release();
    this.disposed = true;
    this.serverId = null;
  }

  /** True while a renewal is scheduled (for tests and diagnostics). */
  get running(): boolean { return this.timer !== null || this.inFlight; }

  private active(): boolean {
    return !!this.ipc && !this.disposed && this.focused && this.signedIn && !this.authRefused &&
      !!this.serverId && this.serverId !== this.refusedServerId;
  }

  private sync(): void {
    if (this.active() && this.timer === null && !this.inFlight) void this.beat();
  }

  private async beat(): Promise<void> {
    const serverId = this.serverId as string;
    const generation = ++this.generation;
    this.inFlight = true;
    this.leasedServerId = serverId;
    const outcome = await this.request('heartbeat', serverId);
    if (generation !== this.generation) return;
    this.inFlight = false;
    if (!outcome.ok && outcome.reason === 'signed_out') {
      this.authRefused = true;
      this.leasedServerId = null;
      return;
    }
    if (!outcome.ok && outcome.reason !== 'unavailable') {
      this.refusedServerId = serverId;
      this.leasedServerId = null;
      return;
    }
    if (outcome.ok) this.intervalMs = this.interval(outcome.renewIntervalSeconds);
    if (this.active()) this.timer = this.timers.setTimeout(() => { this.timer = null; this.sync(); }, this.intervalMs);
  }

  /** Stop renewing and release any lease Cloud may hold, after a renewal still in flight has settled. */
  private release(): void {
    this.generation += 1;
    this.inFlight = false;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    const leased = this.leasedServerId;
    this.leasedServerId = null;
    if (leased && this.ipc && !this.disposed) void this.request('release', leased);
  }

  private interval(seconds: number | null): number {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return ConversationServerPresenceHeartbeat.DEFAULT_INTERVAL_MS;
    const { MIN_INTERVAL_MS: min, MAX_INTERVAL_MS: max } = ConversationServerPresenceHeartbeat;
    return Math.min(max, Math.max(min, Math.round(seconds * 1000)));
  }

  private request(kind: 'heartbeat' | 'release', serverId: string): Promise<ConversationServerPresenceOutcome> {
    const next = this.queue.then(() => this.send(kind, serverId));
    this.queue = next;
    return next;
  }

  private async send(kind: 'heartbeat' | 'release', serverId: string): Promise<ConversationServerPresenceOutcome> {
    try {
      const outcome: unknown = await (this.ipc as ConversationServerPresenceIpc)[kind]({ serverId, leaseId: this.leaseId });
      // An older main process without the channel answers nothing: treat it as a Cloud without presence.
      if (!outcome || typeof outcome !== 'object' || typeof (outcome as { ok?: unknown }).ok !== 'boolean') return { ok: false, reason: 'unsupported' };
      return outcome as ConversationServerPresenceOutcome;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }
}
