// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import type { RedisClient } from '../database/RedisClient';
import type { HeartbeatWakeBatch } from './HeartbeatWakeCoalescer';

export const HEARTBEAT_RUN_LEASE_TTL_MS = 60_000;
export const HEARTBEAT_RUN_LEASE_RENEW_MS = 20_000;
/**
 * Hard cap on one leased Heartbeat cycle. Past this the owner stops renewing,
 * aborts the cycle and releases the lease so a hung graph run cannot hold the
 * singleton lock for the life of the process.
 */
export const HEARTBEAT_MAX_RUN_DURATION_MS = 45 * 60_000;
const HEARTBEAT_RUN_LEASE_KEY = 'sulla:heartbeat:run_lease:v1';

export interface HeartbeatRunLeaseOwner {
  bootId: string;
  hostId: string;
  processId: number;
  token: string;
}

export interface HeartbeatWorkflowRecoveryRequest {
  executionId: string;
  workflowId: string;
  workflowName: string;
}

export interface HeartbeatLeaseWork {
  count: number;
  reasons: string[];
  workflowRecoveries: HeartbeatWorkflowRecoveryRequest[];
}

export interface HeartbeatLeaseClaim {
  acquired: boolean;
  owner: HeartbeatRunLeaseOwner;
}

export interface HeartbeatLeaseHandoff {
  owner: HeartbeatRunLeaseOwner | null;
  work: HeartbeatLeaseWork;
}

export interface HeartbeatRunLeaseStore {
  claim(owner: HeartbeatRunLeaseOwner, reason: string, initialWork: HeartbeatLeaseWork, ttlMs: number): Promise<boolean>;
  queueWake(reason: string, workflowRecovery: HeartbeatWorkflowRecoveryRequest | undefined, ttlMs: number): Promise<boolean>;
  begin(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<HeartbeatLeaseWork | null>;
  renew(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<boolean>;
  complete(owner: HeartbeatRunLeaseOwner, nextOwner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<HeartbeatLeaseHandoff | null>;
  /** Token-fenced delete. Returns the wakes queued on the record, or null when another owner holds it. */
  release(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null>;
}

export interface HeartbeatLeaseProcessLiveness {
  isAlive(owner: Pick<HeartbeatRunLeaseOwner, 'hostId' | 'processId'>): boolean;
}

export class NodeHeartbeatLeaseProcessLiveness implements HeartbeatLeaseProcessLiveness {
  isAlive(owner: Pick<HeartbeatRunLeaseOwner, 'hostId' | 'processId'>): boolean {
    if (owner.hostId !== hostname()) return true;
    const processId = owner.processId;
    if (!Number.isSafeInteger(processId) || processId <= 0) return true;
    try {
      process.kill(processId, 0);
      return true;
    } catch (error) {
      // ESRCH is the only proof that the recorded owner process is gone. EPERM
      // and unknown errors conservatively leave the lease to Redis's TTL.
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }
}

interface RedisLeaseCommands {
  get(key: string): Promise<string | null>;
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
}

export interface HeartbeatLeaseRedisClientSource {
  initialize(): Promise<boolean>;
  getClient(): RedisLeaseCommands;
}

interface StoredLease {
  owner?: HeartbeatRunLeaseOwner;
}

/** Redis-backed repository: every transition is one Lua operation using Redis TTL time. */
export class RedisHeartbeatRunLeaseStore implements HeartbeatRunLeaseStore {
  constructor(
    private readonly clientSource: HeartbeatLeaseRedisClientSource,
    private readonly processLiveness: HeartbeatLeaseProcessLiveness,
  ) {}

  async claim(owner: HeartbeatRunLeaseOwner, reason: string, initialWork: HeartbeatLeaseWork, ttlMs: number): Promise<boolean> {
    const client = await this.client();
    for (let attempt = 0; attempt < 2; attempt++) {
      const existingRaw = await client.get(HEARTBEAT_RUN_LEASE_KEY);
      const takeoverAllowed = existingRaw ? this.isOwnerProcessGone(existingRaw) : false;
      const result = this.parseResult(await client.eval(RedisHeartbeatRunLeaseStore.CLAIM_SCRIPT, 1,
        HEARTBEAT_RUN_LEASE_KEY,
        JSON.stringify(owner),
        String(ttlMs),
        reason,
        JSON.stringify(initialWork),
        existingRaw ?? '',
        takeoverAllowed ? '1' : '0')) as { status?: string };
      if (result.status === 'acquired') return true;
      if (result.status === 'coalesced') return false;
      // A lease value can change between GET and EVAL; re-read once so a dead
      // process that queued immediately before takeover does not delay restart.
    }
    return false;
  }

  async queueWake(reason: string, workflowRecovery: HeartbeatWorkflowRecoveryRequest | undefined, ttlMs: number): Promise<boolean> {
    const client = await this.client();
    const raw = await client.get(HEARTBEAT_RUN_LEASE_KEY);
    if (!raw || this.isOwnerProcessGone(raw)) return false;
    const result = await client.eval(RedisHeartbeatRunLeaseStore.QUEUE_SCRIPT, 1,
      HEARTBEAT_RUN_LEASE_KEY,
      String(ttlMs),
      reason,
      JSON.stringify(workflowRecovery ? [workflowRecovery] : []));
    return Number(result) === 1;
  }

  async begin(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<HeartbeatLeaseWork | null> {
    const client = await this.client();
    const result = this.parseResult(await client.eval(RedisHeartbeatRunLeaseStore.BEGIN_SCRIPT, 1,
      HEARTBEAT_RUN_LEASE_KEY, owner.token, String(ttlMs))) as { status?: string } & HeartbeatLeaseWork;
    if (result.status !== 'begun') return null;
    return this.toWork(result);
  }

  async release(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null> {
    const client = await this.client();
    const result = this.parseResult(await client.eval(RedisHeartbeatRunLeaseStore.RELEASE_SCRIPT, 1,
      HEARTBEAT_RUN_LEASE_KEY, owner.token)) as { status?: string } & HeartbeatLeaseWork;
    if (result.status !== 'released') return null;
    return this.toWork(result);
  }

  async renew(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<boolean> {
    const client = await this.client();
    const result = await client.eval(RedisHeartbeatRunLeaseStore.RENEW_SCRIPT, 1,
      HEARTBEAT_RUN_LEASE_KEY, owner.token, String(ttlMs));
    return Number(result) === 1;
  }

  async complete(owner: HeartbeatRunLeaseOwner, nextOwner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<HeartbeatLeaseHandoff | null> {
    const client = await this.client();
    const result = this.parseResult(await client.eval(RedisHeartbeatRunLeaseStore.COMPLETE_SCRIPT, 1,
      HEARTBEAT_RUN_LEASE_KEY, owner.token, JSON.stringify(nextOwner), String(ttlMs))) as {
        status?: string;
        owner?: HeartbeatRunLeaseOwner | null;
      } & HeartbeatLeaseWork;
    if (result.status !== 'completed') return null;
    return { owner: result.owner ?? null, work: this.toWork(result) };
  }

  private toWork(result: Partial<HeartbeatLeaseWork>): HeartbeatLeaseWork {
    return {
      count: Number(result.count) || 0,
      reasons: Array.isArray(result.reasons) ? result.reasons.map(String) : [],
      workflowRecoveries: Array.isArray(result.workflowRecoveries) ? result.workflowRecoveries : [],
    };
  }

  private async client(): Promise<RedisLeaseCommands> {
    if (!await this.clientSource.initialize()) throw new Error('Heartbeat run lease Redis is unavailable.');
    return this.clientSource.getClient();
  }

  private isOwnerProcessGone(raw: string): boolean {
    try {
      const owner = (JSON.parse(raw) as StoredLease).owner;
      return !!owner && Number.isSafeInteger(owner.processId) && !this.processLiveness.isAlive(owner);
    } catch {
      return false;
    }
  }

  private parseResult(value: unknown): unknown {
    const raw = typeof value === 'string' ? value : String(value ?? '');
    return JSON.parse(raw);
  }

  private static readonly CLAIM_SCRIPT = `
local key = KEYS[1]
local raw = redis.call('GET', key)
local owner = cjson.decode(ARGV[1])
local ttl = tonumber(ARGV[2])
local reason = ARGV[3]
local incoming = cjson.decode(ARGV[4])
local expectedRaw = ARGV[5]
local takeoverAllowed = ARGV[6] == '1'
local function appendReason(record, value)
  record.pendingWakeReasons = record.pendingWakeReasons or {}
  if value and value ~= '' then
    local found = false
    for _, existing in ipairs(record.pendingWakeReasons) do if existing == value then found = true end end
    if not found and #record.pendingWakeReasons < 32 then table.insert(record.pendingWakeReasons, value) end
  end
end
local function appendWorkflow(record, workflow)
  record.pendingWorkflowRecoveries = record.pendingWorkflowRecoveries or {}
  local found = false
  for _, existing in ipairs(record.pendingWorkflowRecoveries) do
    if existing.executionId == workflow.executionId then found = true end
  end
  if not found then table.insert(record.pendingWorkflowRecoveries, workflow) end
end
local function appendIncoming(record)
  record.pendingWakeCount = (record.pendingWakeCount or 0) + (incoming.count or 0)
  for _, value in ipairs(incoming.reasons or {}) do appendReason(record, value) end
  for _, workflow in ipairs(incoming.workflowRecoveries or {}) do appendWorkflow(record, workflow) end
end
if not raw then
  local record = { owner = owner, started = false, pendingWakeCount = 0, pendingWakeReasons = {}, pendingWorkflowRecoveries = {} }
  appendIncoming(record)
  redis.call('SET', key, cjson.encode(record), 'PX', ttl)
  return cjson.encode({ status = 'acquired' })
end
if takeoverAllowed and raw == expectedRaw then
  local record = cjson.decode(raw)
  record.owner = owner
  record.started = false
  appendIncoming(record)
  redis.call('SET', key, cjson.encode(record), 'PX', ttl)
  return cjson.encode({ status = 'acquired', takeover = true })
end
local record = cjson.decode(raw)
if record.owner and record.owner.token == owner.token then
  return cjson.encode({ status = 'acquired' })
end
if (incoming.count and incoming.count > 0) or #(incoming.workflowRecoveries or {}) > 0 then appendIncoming(record)
elseif reason and reason ~= '' then
  record.pendingWakeCount = (record.pendingWakeCount or 0) + 1
  appendReason(record, reason)
end
local remaining = redis.call('PTTL', key)
redis.call('SET', key, cjson.encode(record), 'PX', remaining > 0 and remaining or ttl)
return cjson.encode({ status = 'coalesced' })
`;

  private static readonly QUEUE_SCRIPT = `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return 0 end
local record = cjson.decode(raw)
record.pendingWakeCount = (record.pendingWakeCount or 0) + 1
record.pendingWakeReasons = record.pendingWakeReasons or {}
local reason = ARGV[2]
local found = false
for _, existing in ipairs(record.pendingWakeReasons) do if existing == reason then found = true end end
if reason ~= '' and not found and #record.pendingWakeReasons < 32 then table.insert(record.pendingWakeReasons, reason) end
record.pendingWorkflowRecoveries = record.pendingWorkflowRecoveries or {}
for _, workflow in ipairs(cjson.decode(ARGV[3])) do
  local duplicate = false
  for _, existing in ipairs(record.pendingWorkflowRecoveries) do if existing.executionId == workflow.executionId then duplicate = true end end
  if not duplicate then table.insert(record.pendingWorkflowRecoveries, workflow) end
end
local remaining = redis.call('PTTL', key)
redis.call('SET', key, cjson.encode(record), 'PX', remaining > 0 and remaining or tonumber(ARGV[1]))
return 1
`;

  private static readonly BEGIN_SCRIPT = `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return cjson.encode({ status = 'lost' }) end
local record = cjson.decode(raw)
if not record.owner or record.owner.token ~= ARGV[1] then return cjson.encode({ status = 'lost' }) end
record.started = true
local work = {
  status = 'begun',
  count = record.pendingWakeCount or 0,
  reasons = record.pendingWakeReasons or {},
  workflowRecoveries = record.pendingWorkflowRecoveries or {}
}
record.pendingWakeCount = 0
record.pendingWakeReasons = {}
record.pendingWorkflowRecoveries = {}
local remaining = redis.call('PTTL', key)
redis.call('SET', key, cjson.encode(record), 'PX', remaining > 0 and remaining or tonumber(ARGV[2]))
return cjson.encode(work)
`;

  private static readonly RELEASE_SCRIPT = `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return cjson.encode({ status = 'lost' }) end
local record = cjson.decode(raw)
if not record.owner or record.owner.token ~= ARGV[1] then return cjson.encode({ status = 'lost' }) end
redis.call('DEL', key)
return cjson.encode({
  status = 'released',
  count = record.pendingWakeCount or 0,
  reasons = record.pendingWakeReasons or {},
  workflowRecoveries = record.pendingWorkflowRecoveries or {}
})
`;

  private static readonly RENEW_SCRIPT = `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return 0 end
local record = cjson.decode(raw)
if not record.owner or record.owner.token ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', key, tonumber(ARGV[2]))
`;

  private static readonly COMPLETE_SCRIPT = `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return cjson.encode({ status = 'lost' }) end
local record = cjson.decode(raw)
if not record.owner or record.owner.token ~= ARGV[1] then return cjson.encode({ status = 'lost' }) end
local count = record.pendingWakeCount or 0
local reasons = record.pendingWakeReasons or {}
local workflows = record.pendingWorkflowRecoveries or {}
if count > 0 or #workflows > 0 then
  record.owner = cjson.decode(ARGV[2])
  record.started = false
  record.pendingWakeCount = 0
  record.pendingWakeReasons = {}
  record.pendingWorkflowRecoveries = {}
  redis.call('SET', key, cjson.encode(record), 'PX', tonumber(ARGV[3]))
  return cjson.encode({ status = 'completed', owner = record.owner, count = count, reasons = reasons, workflowRecoveries = workflows })
end
redis.call('DEL', key)
return cjson.encode({ status = 'completed', owner = cjson.null, count = 0, reasons = {}, workflowRecoveries = {} })
`;
}

export interface HeartbeatLeaseRenewal {
  stop(): void;
}

/** Receives the two ways a leased cycle can end without its own completion. */
export interface HeartbeatLeaseRenewalListener {
  /** Redis no longer holds this owner's token (or renewal errored). */
  onLeaseLost(error?: unknown): void;
  /** The cycle ran past the max run duration; renewal has already stopped. */
  onRunDurationExceeded(elapsedMs: number): void;
}

/** One cycle's renewal loop: renews every interval until stopped, lost, or capped. */
export class HeartbeatLeaseRenewalLoop implements HeartbeatLeaseRenewal {
  private stopped = false;
  private inFlight = false;
  private readonly startedMs: number;
  private readonly renewTimer: ReturnType<typeof setInterval>;
  private readonly capTimer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly store: HeartbeatRunLeaseStore,
    private readonly owner: HeartbeatRunLeaseOwner,
    private readonly listener: HeartbeatLeaseRenewalListener,
    private readonly ttlMs: number,
    renewEveryMs: number,
    maxRunMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.startedMs = this.now();
    this.renewTimer = setInterval(() => this.renew(), renewEveryMs);
    this.capTimer = setTimeout(() => this.expire(), maxRunMs);
    (this.renewTimer as any).unref?.();
    (this.capTimer as any).unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.renewTimer);
    clearTimeout(this.capTimer);
  }

  private renew(): void {
    if (this.stopped || this.inFlight) return;
    this.inFlight = true;
    void this.store.renew(this.owner, this.ttlMs)
      .then(renewed => { if (!renewed) this.lose(new Error('Heartbeat run lease ownership was lost.')); })
      .catch(error => this.lose(error))
      .finally(() => { this.inFlight = false; });
  }

  private lose(error: unknown): void {
    if (this.stopped) return;
    this.stop();
    this.listener.onLeaseLost(error);
  }

  private expire(): void {
    if (this.stopped) return;
    this.stop();
    this.listener.onRunDurationExceeded(this.now() - this.startedMs);
  }
}

/** Owns per-process identity and lease renewal policy; all expiry is Redis-side. */
export class HeartbeatRunLease {
  private static readonly processBootId = randomUUID();
  private readonly hostId = hostname();

  static withRedis(redis: RedisClient): HeartbeatRunLease {
    return new HeartbeatRunLease(new RedisHeartbeatRunLeaseStore(redis, new NodeHeartbeatLeaseProcessLiveness()));
  }

  constructor(
    private readonly store: HeartbeatRunLeaseStore,
    private readonly processId = process.pid,
    private readonly ttlMs = HEARTBEAT_RUN_LEASE_TTL_MS,
    private readonly renewEveryMs = HEARTBEAT_RUN_LEASE_RENEW_MS,
    readonly maxRunMs = HEARTBEAT_MAX_RUN_DURATION_MS,
  ) {}

  async claim(reason: string, initialWork: HeartbeatWakeBatch): Promise<HeartbeatLeaseClaim> {
    const owner: HeartbeatRunLeaseOwner = {
      bootId: HeartbeatRunLease.processBootId,
      hostId: this.hostId,
      processId: this.processId,
      token: randomUUID(),
    };
    const work: HeartbeatLeaseWork = {
      count: initialWork.count,
      reasons: [...initialWork.reasons],
      workflowRecoveries: initialWork.workflowRecoveries.map(item => ({ ...item })),
    };
    const acquired = await this.store.claim(owner, reason, work, this.ttlMs);
    return { acquired, owner };
  }

  queueWake(reason: string, workflowRecovery?: HeartbeatWorkflowRecoveryRequest): Promise<boolean> {
    return this.store.queueWake(reason, workflowRecovery, this.ttlMs);
  }

  begin(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null> {
    return this.store.begin(owner, this.ttlMs);
  }

  release(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null> {
    return this.store.release(owner);
  }

  complete(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseHandoff | null> {
    const nextOwner = { ...owner, token: randomUUID() };
    return this.store.complete(owner, nextOwner, this.ttlMs);
  }

  renewPeriodically(owner: HeartbeatRunLeaseOwner, listener: HeartbeatLeaseRenewalListener): HeartbeatLeaseRenewal {
    return new HeartbeatLeaseRenewalLoop(this.store, owner, listener, this.ttlMs, this.renewEveryMs, this.maxRunMs);
  }
}
