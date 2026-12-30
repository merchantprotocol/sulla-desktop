// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// src/models/SullaSettingsModel.ts

import crypto from 'crypto';
import * as fs from 'fs/promises';

import { ServiceSecretGenerator } from '../../app/Services/ServiceSecret/ServiceSecretGenerator';
import { assertWorkflowWrite } from '../../services/WorkflowWriteAuthority';
import { assertWorkerBindingsUnchanged } from '../../languagemodels/workerBindingAuthority';
import { assertConfirmedCliUpdate, assertProviderCliSelectionWriteAllowed } from '../../../shared/providerCliUpdateAuthority';
import { BaseModel } from '../BaseModel';
import { redisClient } from '../RedisClient';
import { PRIMARY_COLOR_SETTING_KEY, sanitizePrimaryColor } from '@pkg/config/primaryColor';
import { postgresClient } from '../PostgresClient';

import type { PoolClient } from 'pg';

import { SettingsBootstrapFile } from './SettingsBootstrapFile';

export { SettingsBootstrapFileCorruptError } from './SettingsBootstrapFile';

interface SettingsAttributes {
  property: string;
  value:    any;
  cast?:    string;
}

// ──────────────────────────────────────────────
// IPC Proxy: renderer processes delegate to main
// ──────────────────────────────────────────────

function isRendererProcess(): boolean {
  try {
    return typeof process !== 'undefined' && process.type === 'renderer';
  } catch {
    return false;
  }
}

let _ipcRenderer: any = null;

function getIpcRenderer(): any {
  if (!_ipcRenderer) {
    _ipcRenderer = require('electron').ipcRenderer;
  }
  return _ipcRenderer;
}

/**
 * Envelope stored in each field of the `sulla_settings` Redis hash so one field
 * carries the value and its cast together. A field without the marker is a
 * legacy bare value written by an older build; readers upgrade it on first read.
 */
export class CachedSettingRecord {
  /** Control-character prefix: no stored setting value (UI text, JSON, numbers) starts with it. */
  static readonly marker = '\u0001sulla.setting.v1\u0001';

  static encode(value: string, cast?: string | null): string {
    return CachedSettingRecord.marker + JSON.stringify({ value, cast: cast ?? null });
  }

  static decode(raw: string | null): { value: string; cast: string | null } | null {
    if (raw === null || !raw.startsWith(CachedSettingRecord.marker)) return null;
    try {
      const record = JSON.parse(raw.slice(CachedSettingRecord.marker.length)) as { value?: unknown; cast?: unknown };
      if (typeof record?.value !== 'string') return null;
      return { value: record.value, cast: typeof record.cast === 'string' ? record.cast : null };
    } catch {
      return null;
    }
  }
}

/**
 * SINGLE AUTHORITATIVE SETTINGS PATH.
 *
 * Reads: Redis `sulla_settings` hash as cache → Postgres on miss → backfill
 * Redis. Writes: through Postgres AND Redis. File-JSON fallback pre-DB.
 *
 * Do NOT read or write the `sulla_settings` Redis hash directly anywhere
 * else (code or agent redis tools) — a raw hget can serve a stale cache and
 * a raw hset desyncs the stores. Verified 2026-08-13: no product code
 * bypasses this model.
 */
export class SullaSettingsModel extends BaseModel<SettingsAttributes> {
  /** The one Redis hash that caches settings. Each field holds a CachedSettingRecord envelope (legacy fields hold a bare string). */
  private static readonly cacheHash = 'sulla_settings';
  /** NUL cannot be stored in a PostgreSQL text property, so this field is reserved for cache metadata. */
  private static readonly initializationMarkerField = '\u0000sulla_settings_pg_loaded_v1';
  private static readonly initializationMarkerLoaded = 'loaded';
  /** About 3x the observed ~3.6 s full settings read, so a dead loader blocks later bootstraps for at most this long. */
  private static readonly initializationMarkerLeaseMs = 10_000;
  /** A waiter stops waiting after this long and does its own unclaimed PostgreSQL load. */
  private static readonly initializationMarkerMaxWaitMs = 10_000;
  private static readonly initializationMarkerPollMs = 100;

  /**
   * Claims the load lease. The lease is stamped with Redis server TIME inside the
   * script, so it always starts at claim time no matter how long the caller waited.
   * Returns {2} when loaded, {1, token} when claimed (token is the exact stored
   * value the complete/release scripts compare against), {0} while another loader
   * holds a live lease.
   */
  private static readonly claimInitializationScript = `
    if redis.replicate_commands then pcall(redis.replicate_commands) end
    local current = redis.call('HGET', KEYS[1], ARGV[1])
    if current == ARGV[3] then return {2} end
    local time = redis.call('TIME')
    local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
    local startedAt = current and string.match(current, '^loading:(%d+):')
    if not current or not startedAt or nowMs - tonumber(startedAt) >= tonumber(ARGV[2]) then
      local token = 'loading:' .. string.format('%d', nowMs) .. ':' .. ARGV[4]
      redis.call('HSET', KEYS[1], ARGV[1], token)
      return {1, token}
    end
    return {0}
  `;
  private static readonly releaseInitializationScript = `
    if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
      return redis.call('HDEL', KEYS[1], ARGV[1])
    end
    return 0
  `;
  private static readonly completeInitializationScript = `
    if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
      return redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
    end
    return 0
  `;

  protected readonly tableName = 'sulla_settings';
  protected get tableRef(): string {
    return 'sulla_settings';
  }

  protected primaryKey = 'property';
  protected fillable: string[] = ['property', 'value', 'cast'];
  protected guarded:  string[] = [];
  protected timestamps = false;

  /**
   * Define casting rules for automatic type conversion
   */
  protected readonly casts: Record<string, string> = {
    value: 'string',
  };

  /**
   * Convert value to string based on cast type
   */
  private static toStringValue(value: any, cast: string): string {
    switch (cast) {
    case 'string':
    case 'slug':
      return String(value);
    case 'number':
      return String(value);
    case 'boolean':
      return String(value);
    case 'array':
    case 'json':
      return JSON.stringify(value);
    default:
      // For uncast values, treat as plain string (don't JSON stringify)
      return value;
    }
  }

  /**
   * Cast value back from string based on cast type
   */
  private static castValue(value: string, cast?: string): any {
    try {
      switch (cast) {
      case 'string':
      case 'slug':
        return value;
      case 'number':
        return Number(value);
      case 'boolean':
        const cleaned = value.toLowerCase();
        const truthyValues = ['true', '1', 'yes', 'on'];
        return truthyValues.includes(cleaned);
      case 'array':
      case 'json':
        return JSON.parse(value);
      default:
        // For uncast values, return as-is
        return value;
      }
    } catch (err) {
      console.error('Error casting value:', err);
      return value;
    }
  }

  // ──────────────────────────────────────────────
  // Persistent installation file path (decided once per process)
  // ──────────────────────────────────────────────

  // without this file, the system will demand to be installed again and again
  protected static installationLockFile: string | null = null;

  /** Returns the same fallback file path for the entire process lifetime */
  public static getFallbackFilePath(): string {
    if (SullaSettingsModel.installationLockFile) {
      return SullaSettingsModel.installationLockFile;
    }
    throw new Error('Fallback path not set');
  }

  public static setFallbackFilePath(path: string): void {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new Error('Invalid path: must be a non-empty string');
    }
    SullaSettingsModel.installationLockFile = path.trim();
  }

  // ──────────────────────────────────────────────
  // Bootstrap / Offline-First Fallback Layer
  // ──────────────────────────────────────────────

  private static isReady = false;
  // Writes made while the renderer is using its file snapshot must win over
  // the older snapshot when the database becomes available.
  private static readonly pendingBootstrapWrites = new Map<string, unknown>();

  // Redis is the shared cache, but every read still used to query PostgreSQL
  // for cast metadata. Keep a short local cache to avoid per-second hot loops
  // turning into sequential scans while retaining bounded cross-process staleness.
  private static readonly localCache = new Map<string, { value: any; expiresAt: number }>();
  private static readonly localCacheTtlMs = 5_000;

  private static invalidateLocal(property: string): void {
    this.localCache.delete(property);
  }

  private static assertUserSettingProperty(property: string): void {
    if (property === this.initializationMarkerField) {
      throw new Error('Setting property is reserved for settings cache metadata');
    }
  }

  /** Primary color is renderer-controlled CSS input and is normalized at every model boundary. */
  private static sanitizeSettingValue(property: string, value: unknown, fallback: unknown): unknown {
    if (property !== PRIMARY_COLOR_SETTING_KEY) return value;

    return sanitizePrimaryColor(value) ?? sanitizePrimaryColor(fallback);
  }

  // Redis is only a cache in front of PostgreSQL. When it's restarting or in its
  // reconnect cooldown, reads and writes go straight to PostgreSQL instead of
  // failing the caller (a cooldown during boot used to abort startup). Keys whose
  // cache write was missed skip Redis until a later write lands, so a stale
  // cached value is never served; bootstrap re-syncs everything on next launch.
  private static readonly redisStale = new Set<string>();

  /** Raw field from the settings hash: an envelope, a legacy bare value, or null. */
  private static async cacheGetRaw(property: string): Promise<string | null> {
    if (this.redisStale.has(property)) return null;
    try {
      return await redisClient.hget(this.cacheHash, property);
    } catch (err) {
      console.warn(`[SullaSettingsModel] Redis read skipped for ${ property }; using PostgreSQL:`, err instanceof Error ? err.message : err);

      return null;
    }
  }

  private static async cachePut(property: string, value: string, cast?: string): Promise<void> {
    try {
      const pipeline = redisClient.pipeline();
      pipeline.hset(this.cacheHash, property, CachedSettingRecord.encode(value, cast));
      await pipeline.exec();
      this.redisStale.delete(property);
    } catch (err) {
      this.redisStale.add(property);
      console.warn(`[SullaSettingsModel] Redis write skipped for ${ property }:`, err instanceof Error ? err.message : err);
    }
  }

  private static async cacheDelete(properties: readonly string[]): Promise<void> {
    if (properties.length === 0) return;
    try {
      const pipeline = redisClient.pipeline();
      pipeline.hdel(this.cacheHash, ...properties);
      await pipeline.exec();
      for (const property of properties) this.redisStale.delete(property);
    } catch {
      for (const property of properties) this.redisStale.add(property);
    }
  }

  // Retry policy for bootstrap (overridable in tests).
  // Delay before retry N (1-indexed) = min(baseDelayMs * 2^(N-1), maxDelayMs).
  public static bootstrapMaxAttempts = 5;
  public static bootstrapBaseDelayMs = 500;
  public static bootstrapMaxDelayMs = 8000;

  // ──────────────────────────────────────────────
  // Bootstrap: sync fallback → real backends
  // Call once after PG + Redis are confirmed ready
  // ──────────────────────────────────────────────

  /**
   * Full bootstrap: call when DBs are ready.
   *
   * Fails LOUD, not silent. A transient PG/Redis unavailability during the
   * restart window used to leave `isReady=false` forever with the error
   * swallowed, so every later read (e.g. `heartbeatEnabled`) silently fell
   * back to the caller default (`false`) while PG/Redis still held `true` —
   * the operator quietly turned itself off. We now retry with backoff and, if
   * every attempt fails, THROW so the `database-manager` lifecycle gate fails
   * visibly instead of the heartbeat reading defaults. See
   * `~/sulla/projects/dual-store-heartbeat-trace.md`.
   *
   * @returns
   */
  /** True once settings are served from the database rather than the startup fallback file. */
  public static get ready(): boolean {
    return this.isReady;
  }

  public static async bootstrap(): Promise<void> {
    if (this.isReady) return;
    if (!this.installationLockFile) {
      throw new Error('Installation lock file not set for bootstrap');
    }

    const maxAttempts = Math.max(1, this.bootstrapMaxAttempts);
    let lastErr: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        console.log(`SullaSettingsModel: full bootstrap starting (attempt ${ attempt }/${ maxAttempts })`);

        // PG → Redis
        // now that the system is ready we can write to persistent storage
        await this.initialize();
        this.isReady = true;

        if (!(await this.getSetting('sullaInstalled', false))) {
          // Read from installation lock file and sync to persistent storage
          try {
            const content = await fs.readFile(this.getFallbackFilePath(), 'utf8');
            const data = JSON.parse(content) as Record<string, any>;
            for (const [property, value] of Object.entries(data)) {
              // The service secret's provider converges it (the database wins on a mismatch).
              if (property === 'sullaServicePassword') continue;
              await this.setSetting(property, value);
            }
            console.log(`SullaSettingsModel: synced ${ Object.keys(data).length } settings from lock file`);
          } catch (err) {
            console.log('SullaSettingsModel: no lock file to sync or error reading:', err);
          }

          await this.setSetting('sullaInstalled', true, 'boolean');

          // do not delete the fallback file. it acts as our installation lock file
          console.log('SullaSettingsModel: full bootstrap complete');
        }

        // A setting can be changed before the DB gate opens even on an
        // already-installed profile. Reconcile just those user writes (not
        // the whole fallback snapshot) exactly once into the authoritative DB.
        const pendingWrites = [...this.pendingBootstrapWrites.entries()];
        for (const [property, value] of pendingWrites) {
          await this.setSetting(property, value);
          if (this.pendingBootstrapWrites.get(property) === value) this.pendingBootstrapWrites.delete(property);
        }

        return; // success
      } catch (err) {
        lastErr = err;
        // A failure mid-bootstrap must NOT leave a half-ready process reading
        // stale/default values — force a clean retry from the top.
        this.isReady = false;

        const delayMs = Math.min(this.bootstrapBaseDelayMs * 2 ** (attempt - 1), this.bootstrapMaxDelayMs);
        console.error(
          `SullaSettingsModel: bootstrap attempt ${ attempt }/${ maxAttempts } failed` +
          (attempt < maxAttempts ? `; retrying in ${ delayMs }ms` : ''),
          err,
        );
        if (attempt < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      }
    }

    // All attempts exhausted — fail LOUD so the lifecycle gate fails visibly
    // instead of the heartbeat silently reading default-`false` forever.
    throw new Error(
      `SullaSettingsModel: bootstrap failed after ${ maxAttempts } attempts — settings backends ` +
      '(PostgreSQL/Redis) did not become ready. Refusing to run with silent file-fallback ' +
      'defaults for critical flags (e.g. heartbeatEnabled). Last error: ' +
      `${ lastErr instanceof Error ? lastErr.message : String(lastErr) }`,
    );
  }

  // ──────────────────────────────────────────────
  // Sync PG → Redis on startup or after bootstrap
  // ──────────────────────────────────────────────

  /**
   * Sync all settings from PostgreSQL to Redis
   * @returns
   */
  public static async initialize(): Promise<void> {
    await this.initializeSettingsHash();
  }

  private static async initializeSettingsHash(): Promise<void> {
    try {
      const cleanupPipeline = this.createLegacyCleanupPipeline();
      let marker: string | null;
      try {
        marker = await redisClient.hget(this.cacheHash, this.initializationMarkerField);
      } catch {
        // Keep the existing PG → Redis path when Redis is unavailable. Its pipeline
        // still fails loudly if Redis cannot accept the cache writes.
        await this.loadSettingsFromPostgres(cleanupPipeline);
        return;
      }

      if (marker === this.initializationMarkerLoaded) {
        try {
          this.warnPipelineErrors('legacy cache cleanup', await this.executeSettingsPipeline(cleanupPipeline));
          return;
        } catch {
          // A Redis drop between the marker read and legacy cleanup follows the
          // same PG-backed failure path as the original bootstrap.
          await this.loadSettingsFromPostgres(this.createLegacyCleanupPipeline());
          return;
        }
      }

      let claim: { status: 'ready' } | { status: 'claimed'; token: string };
      try {
        claim = await this.claimInitializationMarker();
      } catch {
        // ACL / connection failures, or a waiter that hit its max wait, must not
        // turn a cache miss into a skipped PG load.
        await this.loadSettingsFromPostgres(cleanupPipeline);
        return;
      }
      if (claim.status === 'ready') {
        try {
          this.warnPipelineErrors('legacy cache cleanup', await this.executeSettingsPipeline(cleanupPipeline));
        } catch {
          await this.loadSettingsFromPostgres(this.createLegacyCleanupPipeline());
        }
        return;
      }

      await this.loadSettingsFromPostgres(cleanupPipeline, claim.token);
    } catch (error) {
      throw new Error(`Failed to initialize settings in Redis: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }

  private static createLegacyCleanupPipeline(): ReturnType<typeof redisClient.pipeline> {
    const pipeline = redisClient.pipeline();
    // Drop the short-lived second hash an earlier build of this epic wrote; settings now live only in `sulla_settings`.
    pipeline.del('sulla_settings_records');
    // Migration 0211 deletes heartbeatPrompt and may merge a customized value into
    // heartbeatMobileInstructions; evict both so the next read comes from PostgreSQL.
    pipeline.hdel(this.cacheHash, 'heartbeatPrompt', 'heartbeatMobileInstructions');
    // Migration 0212 may remove the un-owned heartbeat binding from modelRouting;
    // evict it so no process keeps serving the stale pin from Redis.
    pipeline.hdel(this.cacheHash, 'modelRouting');
    return pipeline;
  }

  /**
   * Runs a settings pipeline. Rejects only when exec itself rejects (connection
   * loss). Per-command errors (OOM under noeviction, ACL NOPERM) are returned so
   * the caller can tolerate them, as the original initialize did.
   */
  private static async executeSettingsPipeline(
    pipeline: ReturnType<typeof redisClient.pipeline>,
    fromIndex = 0,
  ): Promise<Error[]> {
    const results = await pipeline.exec();
    return (results ?? []).slice(fromIndex).flatMap(([error]) => (error ? [error] : []));
  }

  private static warnPipelineErrors(context: string, errors: readonly Error[]): void {
    if (errors.length === 0) return;
    console.warn(`[SullaSettingsModel] ${ context }: Redis rejected ${ errors.length } command(s); continuing:`, errors[0].message);
  }

  private static async claimInitializationMarker(): Promise<{ status: 'ready' } | { status: 'claimed'; token: string }> {
    const deadline = Date.now() + this.initializationMarkerMaxWaitMs;

    while (true) {
      // A fresh nonce per attempt; the script stamps the lease start with Redis TIME.
      const result = await redisClient.getClient().eval(
        this.claimInitializationScript,
        1,
        this.cacheHash,
        this.initializationMarkerField,
        String(this.initializationMarkerLeaseMs),
        this.initializationMarkerLoaded,
        crypto.randomUUID(),
      ) as [number | string, string?] | null;
      const status = Number(result?.[0]);
      if (status === 2) return { status: 'ready' };
      if (status === 1 && typeof result?.[1] === 'string') return { status: 'claimed', token: result[1] };
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the Redis settings load marker');
      await new Promise(resolve => setTimeout(resolve, this.initializationMarkerPollMs));
    }
  }

  private static async releaseInitializationMarker(token: string): Promise<void> {
    try {
      await redisClient.getClient().eval(
        this.releaseInitializationScript,
        1,
        this.cacheHash,
        this.initializationMarkerField,
        token,
      );
    } catch {
      // Preserve the original PG / Redis error. The lease makes abandoned claims recoverable.
    }
  }

  private static async loadSettingsFromPostgres(
    pipeline: ReturnType<typeof redisClient.pipeline>,
    claimToken?: string,
  ): Promise<void> {
    try {
      // Legacy cleanup commands queued ahead of the loads are best-effort and never
      // decide whether the hash is complete.
      const cleanupCommandCount = pipeline.length;
      const all = await this.all();
      console.log('SullaSettingsModel: initializing with', all.length, 'settings');
      for (const setting of all) {
        const property = setting.attributes.property!;
        const value = setting.attributes.value;
        pipeline.hset(this.cacheHash, property, CachedSettingRecord.encode(String(value), setting.attributes.cast ?? undefined));
      }
      const commandErrors = await this.executeSettingsPipeline(pipeline, cleanupCommandCount);
      if (commandErrors.length > 0) {
        // Never mark 'loaded' over a partial hash: release so a later bootstrap reloads.
        this.warnPipelineErrors('settings cache load', commandErrors);
        if (claimToken) await this.releaseInitializationMarker(claimToken);
        return;
      }
      if (claimToken) {
        await redisClient.getClient().eval(
          this.completeInitializationScript,
          1,
          this.cacheHash,
          this.initializationMarkerField,
          claimToken,
          this.initializationMarkerLoaded,
        );
      }
    } catch (error) {
      if (claimToken) await this.releaseInitializationMarker(claimToken);
      throw error;
    }
  }

  // ──────────────────────────────────────────────
  // Core Get / Set with fallback → redis → pg
  // ──────────────────────────────────────────────

  /**
   *
   * @param property
   * @param _default
   * @returns
   */
  public static async getSetting(property: string, _default: any = null): Promise<any> {
    if (property === this.initializationMarkerField) return _default;

    if (this.isReady) {
      const local = this.localCache.get(property);
      if (local && local.expiresAt > Date.now()) return this.sanitizeSettingValue(property, local.value, _default);
      this.localCache.delete(property);

      // The Redis field carries value and cast together, so a warm read never
      // touches PostgreSQL to recover cast metadata.
      const raw = await this.cacheGetRaw(property);
      const record = CachedSettingRecord.decode(raw);
      if (record) {
        const value = this.sanitizeSettingValue(property, this.castValue(record.value, record.cast ?? undefined), _default);
        this.localCache.set(property, { value, expiresAt: Date.now() + this.localCacheTtlMs });
        return value;
      }

      // Legacy Redis fields hold a bare value with no cast. Upgrade them in place once.
      const cached = raw;
      if (cached !== null) {
        const setting = await this.find(property);
        if (setting) {
          const cast = setting.attributes.cast;
          await this.cachePut(property, cached, cast);
          const value = this.sanitizeSettingValue(property, this.castValue(cached, cast), _default);
          this.localCache.set(property, { value, expiresAt: Date.now() + this.localCacheTtlMs });
          return value;
        }
        const value = this.sanitizeSettingValue(property, this.castValue(cached), _default); // fallback without cast
        this.localCache.set(property, { value, expiresAt: Date.now() + this.localCacheTtlMs });
        return value;
      }
      const setting = await this.find(property);
      if (setting) {
        const value = setting.attributes.value;
        const cast = setting.attributes.cast;
        await this.cachePut(property, value, cast);
        const castValue = this.sanitizeSettingValue(property, this.castValue(value, cast), _default);
        this.localCache.set(property, { value: castValue, expiresAt: Date.now() + this.localCacheTtlMs });
        return castValue;
      }
      const fallback = this.sanitizeSettingValue(property, _default, _default);
      this.localCache.set(property, { value: fallback, expiresAt: Date.now() + this.localCacheTtlMs });
      return fallback;
    }

    // Fallback: always read fresh from disk
    const filePath = this.getFallbackFilePath();
    try {
      const content = await fs.readFile(filePath, 'utf8');
      const data = JSON.parse(content) as Record<string, any>;
      return this.sanitizeSettingValue(property, property in data ? data[property] : _default, _default);
    } catch (err) {
      // File missing or invalid — return default silently
      return this.sanitizeSettingValue(property, _default, _default);
    }
  }

  /**
   *
   * @param property
   * @param value
   * @returns
   */
  public static async setSetting(property: string, value: any, cast?: string): Promise<void> {
    this.assertUserSettingProperty(property);

    if (property === PRIMARY_COLOR_SETTING_KEY) {
      const sanitized = sanitizePrimaryColor(value);
      if (!sanitized) return;
      value = sanitized;
      cast = 'string';
    }
    assertWorkflowWrite(property);
    if (property === 'approvedProviderCliVersions') assertProviderCliSelectionWriteAllowed();
    if (property === 'modelRouting') {
      const previous = await this.get(property, null);
      assertWorkerBindingsUnchanged(previous?.workerBindings, value?.workerBindings);
      assertWorkerBindingsUnchanged(previous?.workerInheritance, value?.workerInheritance);
    }
    const valueCast = cast || typeof value;
    const stringValue = this.toStringValue(value, valueCast);

    if (this.isReady) {
      // Atomic upsert avoids a read-before-write SELECT and its race with a
      // concurrent setting creator. The WHERE guard skips the UPDATE when value
      // and cast are unchanged, so hot callers that re-save identical state (A2A
      // ledgers, LRU touches, tool re-sets) create no new row version or dead
      // tuple. The conflicting row is still briefly locked. Redis remains the
      // shared read cache and is still refreshed.
      await postgresClient.query(
        `INSERT INTO sulla_settings (property, value, "cast") VALUES ($1, $2, $3)
         ON CONFLICT (property) DO UPDATE SET value = EXCLUDED.value, "cast" = EXCLUDED."cast"
         WHERE sulla_settings.value IS DISTINCT FROM EXCLUDED.value
            OR sulla_settings."cast" IS DISTINCT FROM EXCLUDED."cast"`,
        [property, stringValue, cast ?? null],
      );
      await this.cachePut(property, stringValue, cast);
      const localValue = this.sanitizeSettingValue(property, this.castValue(stringValue, cast), value);
      this.localCache.set(property, { value: localValue, expiresAt: Date.now() + this.localCacheTtlMs });
      return;
    }

    this.pendingBootstrapWrites.set(property, value);
    await this.writeBootstrapSetting(property, value);
  }

  /** Commit a routing change and its published definition together, using the primary settings row. */
  public static async projectModelRouting(
    project: (client: PoolClient, current: any) => Promise<unknown>,
  ): Promise<void> {
    const property = 'modelRouting';
    if (!this.isReady) throw new Error('Routing settings are still loading. The file publication will be retried.');
    const value = await postgresClient.transaction(async client => {
      const row = (await client.query<{ value: string }>('SELECT value FROM sulla_settings WHERE property=$1 FOR UPDATE', [property])).rows[0];
      if (!row) throw new Error('Routing settings are not initialized. The file publication will be retried.');
      const current = JSON.parse(row.value);
      const next = await project(client, current);
      const routing = next as { workerBindings?: unknown; workerInheritance?: unknown };
      assertWorkerBindingsUnchanged(current?.workerBindings, routing.workerBindings);
      assertWorkerBindingsUnchanged(current?.workerInheritance, routing.workerInheritance);
      const serialized = JSON.stringify(next);
      await client.query('UPDATE sulla_settings SET value=$2,"cast"=$3 WHERE property=$1', [property, serialized, 'json']);
      return serialized;
    });
    this.invalidateLocal(property);
    await this.cachePut(property, value, 'json');
    this.invalidateLocal(property);
  }

  // The pre-database settings file: atomic, serialised, corruption-safe I/O.
  private static readonly bootstrapFile = new SettingsBootstrapFile(() => SullaSettingsModel.getFallbackFilePath());

  /** The bootstrap file's contents; null when it does not exist, throws when unreadable. */
  public static readBootstrapFile(): Promise<Record<string, unknown> | null> {
    return this.bootstrapFile.read();
  }

  /** Rewrite a corrupt bootstrap file, keeping the damaged copy aside and its readable keys. */
  public static repairBootstrapFile(): Promise<void> {
    return this.bootstrapFile.update(() => undefined);
  }

  /** Write one property to the bootstrap file, whether or not the database is ready. */
  public static writeBootstrapSetting(property: string, value: unknown): Promise<void> {
    this.assertUserSettingProperty(property);

    if (property === PRIMARY_COLOR_SETTING_KEY) {
      const sanitized = sanitizePrimaryColor(value);
      if (!sanitized) return Promise.resolve();
      value = sanitized;
    }

    return this.bootstrapFile.write(property, value);
  }

  /**
   * Public API — renderer processes proxy through IPC to main
   */
  public static async get(property: string, defaultValue: any = null): Promise<any> {
    if (isRendererProcess()) {
      return getIpcRenderer().invoke('sulla-settings-get', property, defaultValue);
    }
    return this.getSetting(property, defaultValue);
  }

  /**
   * Public API — renderer processes proxy through IPC to main
   */
  public static async set(property: string, value: any, cast?: string): Promise<void> {
    if (isRendererProcess()) {
      return getIpcRenderer().invoke('sulla-settings-set', property, value, cast);
    }
    return this.setSetting(property, value, cast);
  }

  // ──────────────────────────────────────────────
  // Utils
  // ──────────────────────────────────────────────

  public static async delete(property: string): Promise<void> {
    this.assertUserSettingProperty(property);

    assertWorkflowWrite(property);
    if (property === 'approvedProviderCliVersions') assertConfirmedCliUpdate();
    if (property === 'modelRouting') {
      const previous = await this.get(property, null);
      assertWorkerBindingsUnchanged(previous?.workerBindings, undefined);
      assertWorkerBindingsUnchanged(previous?.workerInheritance, undefined);
    }
    if (isRendererProcess()) {
      return getIpcRenderer().invoke('sulla-settings-delete', property);
    }
    if (!this.isReady) {
      await this.bootstrapFile.remove(property);
      return;
    }

    const model = new this();
    model.attributes.property = property;
    await model.delete();
    await this.cacheDelete([property]);
    this.invalidateLocal(property);
  }

  /** @deprecated use ServiceSecretGenerator (ServiceSecretProvider) — removed in the final OOP cleanup PR */
  public static generatePassword(_length = 16): string {
    return new ServiceSecretGenerator().generate();
  }

  /**
   * Return the installation's shared service password.
   *
   * Thin delegate kept for callers owned by other epics. The resolution
   * (wait for a readable store, generate once on a confirmed-absent value,
   * never a hardcoded credential) lives in ServiceSecretProvider.
   */
  public static async getServicePassword(): Promise<string> {
    // Loaded on use: the provider's repository imports this model.
    const { serviceSecretProvider } = await import('../../app/Providers/ServiceSecretServiceProvider');

    return serviceSecretProvider.get();
  }

  public static generateEncryptionKey(length = 32): string {
    return crypto.randomBytes(length).toString('base64');
  }

  public static generateId(): string {
    return crypto.randomUUID();
  }

  // ──────────────────────────────────────────────
  // Pattern-based querying for active plans
  // ──────────────────────────────────────────────

  /**
   * Get all settings matching a key pattern
   * Pattern examples: 'active_plan:*', 'active_plan:thread_123:*'
   */
  public static async getByPattern(pattern: string): Promise<Record<string, any>> {
    if (this.isReady) {
      // Match fields inside the one settings hash (SCAN would list top-level Redis keys instead).
      const glob = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      const cached = await redisClient.hgetall(this.cacheHash);
      const matched = Object.entries(cached).filter(([field]) => field !== this.initializationMarkerField && glob.test(field));
      if (matched.length > 0) {
        const result: Record<string, any> = {};

        for (const [key, value] of matched) {
          let record = CachedSettingRecord.decode(value);
          if (!record) {
            const setting = await this.find(key);
            const cast = setting?.attributes.cast;
            await this.cachePut(key, value!, cast);
            record = { value: value!, cast: cast ?? null };
          }
          const clean = this.sanitizeSettingValue(key, this.castValue(record.value, record.cast ?? undefined), null);
          if (key !== PRIMARY_COLOR_SETTING_KEY || clean !== null) result[key] = clean;
        }
        return result;
      }

      // Fallback to PostgreSQL pattern matching
      try {
        const settings = await this.query(`
          SELECT property, value, "cast"
          FROM sulla_settings
          WHERE property LIKE $1
        `, [pattern.replace('*', '%')]);

        const result: Record<string, any> = {};
        for (const setting of settings) {
          const clean = this.sanitizeSettingValue(setting.property, this.castValue(setting.value, setting.cast), null);
          if (setting.property !== PRIMARY_COLOR_SETTING_KEY || clean !== null) result[setting.property] = clean;
        }
        return result;
      } catch (error) {
        console.error('PostgreSQL pattern query failed:', error);
        return {};
      }
    }

    // File fallback - load entire file and filter
    try {
      const filePath = this.getFallbackFilePath();
      const content = await fs.readFile(filePath, 'utf8');
      const data = JSON.parse(content) as Record<string, any>;

      const regex = new RegExp('^' + pattern.replace('*', '.*') + '$');
      const result: Record<string, any> = {};

      for (const [key, value] of Object.entries(data)) {
        if (regex.test(key)) {
          const clean = this.sanitizeSettingValue(key, value, null);
          if (key !== PRIMARY_COLOR_SETTING_KEY || clean !== null) result[key] = clean;
        }
      }

      return result;
    } catch (error) {
      console.warn('File pattern query failed:', error);
      return {};
    }
  }

  /**
   * Delete all settings matching a pattern
   */
  public static async deleteByPattern(pattern: string): Promise<number> {
    if (this.isReady) {
      // Return the authoritative deleted keys so even cache-missed settings
      // invalidate this process's cache and both shared Redis records.
      try {
        const deleted = await this.query(`
          DELETE FROM sulla_settings
          WHERE property LIKE $1
          RETURNING property
        `, [pattern.replace('*', '%')]);
        const properties = deleted.map(row => String(row.property));
        await this.cacheDelete(properties);
        for (const property of properties) this.invalidateLocal(property);
        return properties.length;
      } catch (error) {
        console.error('Pattern deletion failed:', error);
        return 0;
      }
    }

    // File fallback
    try {
      const filePath = this.getFallbackFilePath();
      const content = await fs.readFile(filePath, 'utf8');
      const data = JSON.parse(content) as Record<string, any>;
      const regex = new RegExp('^' + pattern.replace('*', '.*') + '$');
      const properties = Object.keys(data).filter(property => regex.test(property));
      for (const property of properties) delete data[property];
      await fs.writeFile(filePath, JSON.stringify(data, null, 2));
      return properties.length;
    } catch (error) {
      console.warn('File pattern deletion failed:', error);
      return 0;
    }
  }

  /**
   * Check if any settings exist matching pattern
   */
  public static async existsByPattern(pattern: string): Promise<boolean> {
    const matches = await this.getByPattern(pattern);
    return Object.keys(matches).length > 0;
  }
}
