// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  HeartbeatRunLeaseOwner,
  HeartbeatWorkflowRecoveryRequest,
  HeartbeatLeaseWork,
  HeartbeatLeaseCompletion,
  HeartbeatRunLeaseStore,
  HeartbeatLeaseProcessLiveness,
} from '../../services/HeartbeatRunLease';

export const HEARTBEAT_RUN_LEASE_KEY = 'sulla:heartbeat:run_lease:v1';
/**
 * Pending wakes and workflow recoveries. Deliberately NOT expiring and kept
 * outside the TTL'd lease record, so queued work survives lease expiry (hang,
 * sleep, crash, shutdown overlap) and is drained only by a cycle's BEGIN.
 */
export const HEARTBEAT_PENDING_WORK_KEY = 'sulla:heartbeat:pending_work:v1';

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

/**
 * Redis-backed repository: every transition is one Lua operation over the TTL'd
 * lease key (KEYS[1], Redis-clock expiry, token fenced) and the non-expiring
 * pending-work key (KEYS[2]).
 */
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
      const result = this.parseResult(await this.eval(client, RedisHeartbeatRunLeaseStore.CLAIM_SCRIPT,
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

  async queueWake(reason: string, workflowRecovery: HeartbeatWorkflowRecoveryRequest | undefined, _ttlMs: number): Promise<boolean> {
    const client = await this.client();
    const raw = await client.get(HEARTBEAT_RUN_LEASE_KEY);
    if (!raw || this.isOwnerProcessGone(raw)) return false;
    const result = await this.eval(client, RedisHeartbeatRunLeaseStore.QUEUE_SCRIPT,
      reason,
      JSON.stringify(workflowRecovery ? [workflowRecovery] : []));
    return Number(result) === 1;
  }

  async defer(work: HeartbeatLeaseWork): Promise<void> {
    if (!work.count && !work.workflowRecoveries.length) return;
    const client = await this.client();
    await this.eval(client, RedisHeartbeatRunLeaseStore.DEFER_SCRIPT, JSON.stringify(work));
  }

  async pending(): Promise<HeartbeatLeaseWork> {
    const client = await this.client();
    const raw = await client.get(HEARTBEAT_PENDING_WORK_KEY);
    if (!raw) return this.toWork({});
    try {
      return this.toWork(JSON.parse(raw) as Partial<HeartbeatLeaseWork>);
    } catch {
      return this.toWork({});
    }
  }

  async begin(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<HeartbeatLeaseWork | null> {
    const client = await this.client();
    const result = this.parseResult(await this.eval(client, RedisHeartbeatRunLeaseStore.BEGIN_SCRIPT,
      owner.token, String(ttlMs))) as { status?: string } & HeartbeatLeaseWork;
    if (result.status !== 'begun') return null;
    return this.toWork(result);
  }

  async release(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null> {
    const client = await this.client();
    const result = this.parseResult(await this.eval(client, RedisHeartbeatRunLeaseStore.RELEASE_SCRIPT,
      owner.token)) as { status?: string } & HeartbeatLeaseWork;
    if (result.status !== 'released') return null;
    return this.toWork(result);
  }

  async renew(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<boolean> {
    const client = await this.client();
    const result = await this.eval(client, RedisHeartbeatRunLeaseStore.RENEW_SCRIPT, owner.token, String(ttlMs));
    return Number(result) === 1;
  }

  async complete(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseCompletion | null> {
    const client = await this.client();
    const result = this.parseResult(await this.eval(client, RedisHeartbeatRunLeaseStore.RELEASE_SCRIPT,
      owner.token)) as { status?: string } & HeartbeatLeaseWork;
    if (result.status !== 'released') return null;
    return { pending: this.toWork(result) };
  }

  private eval(client: RedisLeaseCommands, script: string, ...args: string[]): Promise<unknown> {
    return client.eval(script, 2, HEARTBEAT_RUN_LEASE_KEY, HEARTBEAT_PENDING_WORK_KEY, ...args);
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

  /** Shared Lua helpers for the non-expiring pending-work record (KEYS[2]). */
  private static readonly PENDING_LUA = `
local pendingKey = KEYS[2]
local function emptyPending() return { count = 0, reasons = {}, workflowRecoveries = {} } end
local function readPending()
  local raw = redis.call('GET', pendingKey)
  if not raw then return emptyPending() end
  local ok, decoded = pcall(cjson.decode, raw)
  if not ok or type(decoded) ~= 'table' then return emptyPending() end
  decoded.count = tonumber(decoded.count) or 0
  if type(decoded.reasons) ~= 'table' then decoded.reasons = {} end
  if type(decoded.workflowRecoveries) ~= 'table' then decoded.workflowRecoveries = {} end
  return decoded
end
local function writePending(pending)
  if (pending.count or 0) <= 0 and #pending.workflowRecoveries == 0 then
    redis.call('DEL', pendingKey)
  else
    redis.call('SET', pendingKey, cjson.encode(pending))
  end
end
local function appendReason(pending, value)
  if value and value ~= '' then
    for _, existing in ipairs(pending.reasons) do if existing == value then return end end
    if #pending.reasons < 32 then table.insert(pending.reasons, value) end
  end
end
local function appendWorkflow(pending, workflow)
  for _, existing in ipairs(pending.workflowRecoveries) do
    if existing.executionId == workflow.executionId then return end
  end
  table.insert(pending.workflowRecoveries, workflow)
end
local function appendWork(pending, work)
  pending.count = (pending.count or 0) + (tonumber(work.count) or 0)
  for _, value in ipairs(work.reasons or {}) do appendReason(pending, value) end
  for _, workflow in ipairs(work.workflowRecoveries or {}) do appendWorkflow(pending, workflow) end
end
local function pendingResult(status, pending)
  return cjson.encode({ status = status, count = pending.count or 0, reasons = pending.reasons, workflowRecoveries = pending.workflowRecoveries })
end
`;

  private static readonly CLAIM_SCRIPT = RedisHeartbeatRunLeaseStore.PENDING_LUA + `
local key = KEYS[1]
local raw = redis.call('GET', key)
local owner = cjson.decode(ARGV[1])
local ttl = tonumber(ARGV[2])
local reason = ARGV[3]
local incoming = cjson.decode(ARGV[4])
local expectedRaw = ARGV[5]
local takeoverAllowed = ARGV[6] == '1'
local hasIncoming = (tonumber(incoming.count) or 0) > 0 or #(incoming.workflowRecoveries or {}) > 0
local pending = readPending()
if not raw then
  if hasIncoming then appendWork(pending, incoming); writePending(pending) end
  redis.call('SET', key, cjson.encode({ owner = owner, started = false }), 'PX', ttl)
  return cjson.encode({ status = 'acquired' })
end
if takeoverAllowed and raw == expectedRaw then
  if hasIncoming then appendWork(pending, incoming); writePending(pending) end
  redis.call('SET', key, cjson.encode({ owner = owner, started = false }), 'PX', ttl)
  return cjson.encode({ status = 'acquired', takeover = true })
end
local record = cjson.decode(raw)
if record.owner and record.owner.token == owner.token then
  return cjson.encode({ status = 'acquired' })
end
if hasIncoming then appendWork(pending, incoming)
elseif reason and reason ~= '' and (pending.count or 0) == 0 then
  -- A reason-only claim records at most one wake; it never re-appends work
  -- already pending (callers may echo durable reasons back as the reason).
  pending.count = 1
  appendReason(pending, reason)
end
writePending(pending)
return cjson.encode({ status = 'coalesced' })
`;

  private static readonly QUEUE_SCRIPT = RedisHeartbeatRunLeaseStore.PENDING_LUA + `
if not redis.call('GET', KEYS[1]) then return 0 end
local pending = readPending()
pending.count = (pending.count or 0) + 1
appendReason(pending, ARGV[1])
for _, workflow in ipairs(cjson.decode(ARGV[2])) do appendWorkflow(pending, workflow) end
writePending(pending)
return 1
`;

  private static readonly DEFER_SCRIPT = RedisHeartbeatRunLeaseStore.PENDING_LUA + `
local pending = readPending()
appendWork(pending, cjson.decode(ARGV[1]))
writePending(pending)
return 1
`;

  private static readonly BEGIN_SCRIPT = RedisHeartbeatRunLeaseStore.PENDING_LUA + `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return cjson.encode({ status = 'lost' }) end
local record = cjson.decode(raw)
if not record.owner or record.owner.token ~= ARGV[1] then return cjson.encode({ status = 'lost' }) end
record.started = true
local remaining = redis.call('PTTL', key)
redis.call('SET', key, cjson.encode(record), 'PX', remaining > 0 and remaining or tonumber(ARGV[2]))
local pending = readPending()
redis.call('DEL', KEYS[2])
return pendingResult('begun', pending)
`;

  /** Token-fenced lease delete. Pending work stays durable for the next gated cycle. */
  private static readonly RELEASE_SCRIPT = RedisHeartbeatRunLeaseStore.PENDING_LUA + `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return cjson.encode({ status = 'lost' }) end
local record = cjson.decode(raw)
if not record.owner or record.owner.token ~= ARGV[1] then return cjson.encode({ status = 'lost' }) end
redis.call('DEL', key)
return pendingResult('released', readPending())
`;

  private static readonly RENEW_SCRIPT = `
local key = KEYS[1]
local raw = redis.call('GET', key)
if not raw then return 0 end
local record = cjson.decode(raw)
if not record.owner or record.owner.token ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', key, tonumber(ARGV[2]))
`;
}
