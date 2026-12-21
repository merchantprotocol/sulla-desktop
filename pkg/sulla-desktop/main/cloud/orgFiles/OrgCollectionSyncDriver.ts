// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { OrgFilesCloudClient } from './OrgFilesCloudClient';
import type { OrgFilesFilesClient, OrgFilesLocalCollection } from './OrgFilesFilesClient';
import type { OrgFilesKeyring } from './OrgFilesKeyring';
import type { OrgMembership, OrgMembershipDirectory } from '../../../agent/services/OrgMembershipDirectory';

export interface OrgCollectionSyncLogger { warn(message: string, error?: unknown): void }

/** Reconciles the signed-in user's Cloud org collections with local Files. */
export class OrgCollectionSyncDriver {
  private static readonly NON_RETRYABLE_CLIENT_STATUSES = new Set([400, 403, 409, 422]);
  private static readonly BACKOFF_BASE_MS = 60_000;
  private static readonly BACKOFF_MAX_MS = 15 * 60_000;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private running: Promise<void> | null = null;
  private readonly orgBackoff = new Map<string, { attempts: number; nextAttemptAt: number; lastSignature: string }>();
  private readonly lastWrapWarning = new Map<string, string>();

  constructor(
    private readonly memberships: Pick<OrgMembershipDirectory, 'refresh'>,
    private readonly cloud: Pick<OrgFilesCloudClient, 'collections' | 'getCollectionKeyWrap'>,
    private readonly keyring: Pick<OrgFilesKeyring, 'ensureRecipientKey' | 'wrapPendingMembers' | 'unwrapCollectionRoot'>,
    private readonly files: Pick<OrgFilesFilesClient, 'list' | 'enroll' | 'updateLevel' | 'unenroll' | 'pushRoot' | 'enableSync'>,
    private readonly logger: OrgCollectionSyncLogger = console,
    private readonly intervalMs = 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  start(): void { this.stopped = false; this.schedule(0); }
  wake(): void { if (!this.stopped) this.schedule(0); }
  stop(): void { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = null; }

  async tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.reconcile().finally(() => { this.running = null; });
    return this.running;
  }

  private async reconcile(): Promise<void> {
    let organizations: readonly OrgMembership[];
    try { organizations = await this.memberships.refresh(); }
    catch (error) { this.logger.warn('[OrgCollectionSyncDriver] Could not refresh org memberships', error); return; }
    const local = await this.files.list().catch(error => {
      this.logger.warn('[OrgCollectionSyncDriver] Could not list local org collections', error); return [] as OrgFilesLocalCollection[];
    });
    const localById = new Map(local.map(item => [item.id, item]));
    const found = new Set<string>();
    const completedOrgs = new Set<string>();
    const memberOrgs = new Set(organizations.map(org => org.orgId));
    for (const org of organizations) {
      const backoff = this.orgBackoff.get(org.orgId);

      if (backoff && this.now() < backoff.nextAttemptAt) continue;
      try {
        await this.keyring.ensureRecipientKey(org.orgId);
        try {
          await this.keyring.wrapPendingMembers(org.orgId);
          this.lastWrapWarning.delete(org.orgId);
        } catch (error) {
          const signature = this.errorSignature(error);

          if (this.isNotAllowed(error)) {
            if (this.lastWrapWarning.get(org.orgId) !== signature) {
              this.lastWrapWarning.set(org.orgId, signature);
              this.logger.warn(`[OrgCollectionSyncDriver] Cloud does not allow pending-member wraps for ${org.orgId}`);
            }
          } else if (this.isClientError(error)) {
            if (this.lastWrapWarning.get(org.orgId) !== signature) {
              this.lastWrapWarning.set(org.orgId, signature);
              this.logger.warn(`[OrgCollectionSyncDriver] Pending-member wraps failed for ${org.orgId}; continuing collection sync`, error);
            }
          } else {
            throw error;
          }
        }
        const remote = await this.cloud.collections(org.orgId);
        this.orgBackoff.delete(org.orgId);
        completedOrgs.add(org.orgId);
        for (const row of remote.collections) await this.syncCollection(org, row, localById, found);
      } catch (error) {
        const status = this.httpStatus(error);
        const signature = this.errorSignature(error);

        if (status !== undefined && OrgCollectionSyncDriver.NON_RETRYABLE_CLIENT_STATUSES.has(status)) {
          const prev = this.orgBackoff.get(org.orgId);
          const attempts = (prev?.attempts ?? 0) + 1;
          const delay = Math.min(
            OrgCollectionSyncDriver.BACKOFF_MAX_MS,
            OrgCollectionSyncDriver.BACKOFF_BASE_MS * Math.pow(2, attempts - 1),
          );

          this.orgBackoff.set(org.orgId, { attempts, nextAttemptAt: this.now() + delay, lastSignature: signature });
          if (prev?.lastSignature !== signature) {
            this.logger.warn(`[OrgCollectionSyncDriver] Org ${org.orgId} sync failed`, error);
          }
        } else {
          this.orgBackoff.delete(org.orgId);
          this.logger.warn(`[OrgCollectionSyncDriver] Org ${org.orgId} sync failed`, error);
        }
      }
    }
    for (const entry of local) {
      if (!found.has(entry.id) && (!memberOrgs.has(entry.orgId) || completedOrgs.has(entry.orgId))) {
        try { await this.files.unenroll(entry.id); }
        catch (error) { this.logger.warn(`[OrgCollectionSyncDriver] Could not unenroll collection ${entry.id}`, error); }
      }
    }
  }

  private async syncCollection(
    org: OrgMembership,
    row: Awaited<ReturnType<OrgFilesCloudClient['collections']>>['collections'][number],
    localById: Map<string, OrgFilesLocalCollection>,
    found: Set<string>,
  ): Promise<void> {
    const collection = row.collection;
    try {
      if (row.effectiveLevel === 'none') return;
      found.add(collection.collectionId);
      const current = localById.get(collection.collectionId);
      const body = { id: collection.collectionId, orgId: org.orgId, orgName: org.name,
        name: collection.name, creatorUserId: collection.creatorUserId, level: row.effectiveLevel } as const;
      if (!current) await this.files.enroll(body);
      else if (current.level !== row.effectiveLevel) await this.files.updateLevel(collection.collectionId, row.effectiveLevel);
      const wrap = await this.cloud.getCollectionKeyWrap(org.orgId, collection.collectionId);
      const root = await this.keyring.unwrapCollectionRoot(org.orgId, wrap);
      try {
        await this.files.pushRoot(collection.collectionId, collection.keyVersion, root);
        await this.files.enableSync(collection.collectionId, collection.keyVersion);
      } finally { root.fill(0); }
    } catch (error) { this.logger.warn(`[OrgCollectionSyncDriver] Collection ${collection.collectionId} sync failed`, error); }
  }

  private httpStatus(error: unknown): number | undefined {
    if (!error || typeof error !== 'object' || !('status' in error)) return undefined;
    const status = Number((error as { status: unknown }).status);

    return Number.isFinite(status) ? status : undefined;
  }

  private isClientError(error: unknown): boolean {
    const status = this.httpStatus(error);

    return status !== undefined && status >= 400 && status < 500;
  }

  private errorSignature(error: unknown): string {
    return `${ this.httpStatus(error) ?? 'err' }:${ error instanceof Error ? error.message : String(error) }`;
  }

  private isNotAllowed(error: unknown): boolean {
    return this.httpStatus(error) === 404;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.schedule(this.intervalMs));
    }, delay);
    this.timer.unref?.();
  }
}
