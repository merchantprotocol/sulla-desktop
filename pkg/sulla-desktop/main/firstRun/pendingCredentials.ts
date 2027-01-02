// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron from 'electron';

import { getIntegrationService } from '@pkg/agent/services/IntegrationService';
import { getServiceLifecycleManager } from '@pkg/agent/services/ServiceLifecycleManager';
import { firstRunTrace } from '@pkg/main/firstRun/firstRunTrace';
import { getFirstRunState, updateFirstRunState } from '@pkg/main/firstRun/firstRunState';
import { classifyIntegrationSaveFailure, type IntegrationSaveFailure } from '@pkg/main/integrationSaveFailure';
import { PendingCloudSessionRefresher } from '@pkg/main/cloud/session/DesktopCloudSessionRefreshers';
import { ElectronCloudAccountTransport } from '@pkg/main/cloud/account/ElectronCloudAccountTransport';
import { SessionBindSigner } from '@pkg/main/cloud/device/SessionBindSigner';
import { usesContainerVaultAuthority, configuredVaultBrokerProvider } from '@pkg/vault-broker';
import { promoteMemoryCredentialToVault } from '@pkg/agent/services/oauth/custody/promote';
import {
  deleteAllFirstRunCredentials,
  deleteFirstRunCredential,
  deleteFirstRunCredentialsForIntegration,
  loadFirstRunCredentials,
  storeFirstRunCredential,
} from '@pkg/main/firstRun/firstRunCredentialStore';

export interface PendingCredential {
  integrationId: string;
  accountId: string;
  values: Record<string, string>;
  activate?: boolean;
  /** Sulla Cloud user the entry was captured under. Undefined only before any account has signed in. */
  cloudUserId?: string;
}

const pending = new Map<string, PendingCredential>();
export interface PendingCredentialFlushResult {
  flushed: string[];
  failed: string[];
  failures: Record<string, IntegrationSaveFailure>;
}

let flushRun: Promise<PendingCredentialFlushResult> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let hooksStarted = false;
let vaultUnlocked = false;
let vaultReady = false;
let retryDelayMs = 1_000;
let scheduleFlush: (() => void) | undefined;
/** The Cloud account currently signed in, as far as first-run holds are concerned. Set by sign-in, cleared by sign-out. */
let activeCloudUserId: string | undefined;
/** Sign-out happened: the encrypted staging table must be emptied before anything else is staged. */
let deleteAllStaged = false;

// Runtime Postgres is NOT up during most of first run (the VM is still
// starting). Memory is the source of truth for the current process; the
// encrypted Postgres copy is written, reloaded and deleted in the background
// and retried until the database answers. No caller ever fails because
// Postgres is not reachable yet.
const unsyncedWrites = new Map<string, PendingCredential>();
const unsyncedDeletes = new Set<string>();
let durableLoaded = false;
let durableTimer: ReturnType<typeof setTimeout> | undefined;
let durableDelayMs = 2_000;
let durableRun: Promise<boolean> | undefined;

function deleteKey(integrationId: string, accountId = '*'): string {
  return `${ integrationId }\0${ accountId }`;
}

async function runDurableSync(): Promise<boolean> {
  if (durableRun) return durableRun;
  durableRun = (async() => {
    try {
      if (deleteAllStaged) {
        await deleteAllFirstRunCredentials();
        deleteAllStaged = false;
        durableLoaded = true;
        // Rows staged after sign-out live only in `pending`; stage them again now that the table is clean.
        unsyncedWrites.clear();
        for (const [key, entry] of pending) unsyncedWrites.set(key, entry);
        firstRunTrace('pending', 'encrypted sign-in copies cleared on sign-out', { status: 'success' });
      }
      if (!durableLoaded) {
        const rows = await loadFirstRunCredentials();
        let merged = 0;
        let foreign = 0;
        for (const row of rows) {
          const key = keyFor(row);
          if (pending.has(key) || unsyncedDeletes.has(key) || unsyncedDeletes.has(deleteKey(row.integrationId))) continue;
          if (row.cloudUserId && activeCloudUserId === undefined) bindActiveAccount(row.cloudUserId);
          if (isForeign(row)) {
            unsyncedDeletes.add(deleteKey(row.integrationId, row.accountId));
            foreign++;
            continue;
          }
          pending.set(key, row);
          merged++;
        }
        durableLoaded = true;
        firstRunTrace('pending', 'loaded encrypted sign-ins from runtime Postgres', { status: 'success', integrations: rows.map(row => row.integrationId), merged, foreign });
      }
      for (const key of [...unsyncedDeletes]) {
        const [integrationId, accountId] = key.split('\0');
        if (accountId === '*') await deleteFirstRunCredentialsForIntegration(integrationId);
        else await deleteFirstRunCredential(integrationId, accountId);
        unsyncedDeletes.delete(key);
        firstRunTrace('pending', 'Postgres staging row deleted', { integrationId, accountId, status: 'success' });
      }
      for (const [key, entry] of [...unsyncedWrites]) {
        await storeFirstRunCredential(entry);
        if (unsyncedWrites.get(key) === entry) unsyncedWrites.delete(key);
        firstRunTrace('pending', 'Postgres custody write completed', { integrationId: entry.integrationId, accountId: entry.accountId, status: 'success' });
      }
      durableDelayMs = 2_000;
      return true;
    } catch (error) {
      firstRunTrace('pending', 'runtime Postgres not reachable yet; sign-ins stay in memory and the encrypted copy will retry', {
        status: 'postgres_unavailable', retryInMs: durableDelayMs, unsyncedWrites: unsyncedWrites.size, unsyncedDeletes: unsyncedDeletes.size, error,
      });
      return false;
    } finally {
      durableRun = undefined;
    }
  })();
  return durableRun;
}

function scheduleDurableSync(delayMs = 0): void {
  if (durableTimer) return;
  durableTimer = setTimeout(() => {
    durableTimer = undefined;
    void runDurableSync().then((ok) => {
      if (ok) {
        if (!durableLoaded || unsyncedWrites.size || unsyncedDeletes.size) scheduleDurableSync(durableDelayMs);
        else if (vaultUnlocked && vaultReady) scheduleFlush?.();
        return;
      }
      durableDelayMs = Math.min(durableDelayMs * 2, 60_000);
      scheduleDurableSync(durableDelayMs);
    });
  }, delayMs);
  durableTimer.unref?.();
}

class PendingSessionExpiredError extends Error {}

const pendingSessionRefresher = new PendingCloudSessionRefresher(
  // POST /auth/refresh {refreshToken}, one attempt, 20 s timeout, with this device's session-bind proof.
  new ElectronCloudAccountTransport({ sessionBind: SessionBindSigner.forDesktop(message => console.warn(message)) }).withSingleAttemptRefresh(),
  () => new PendingSessionExpiredError('Cloud session expired'),
);

function returnToCloudSignIn(): void {
  const state = getFirstRunState();
  updateFirstRunState({
    step: 0,
    credentialsSaved: false,
    choices: { ...state.choices, accountLinked: false, accountChoice: undefined },
  });
  firstRunTrace('pending', 'pending Cloud session expired; returning to sign-in');
  for (const window of Electron.BrowserWindow.getAllWindows()) {
    window.webContents.send('sulla-cloud:first-run-session-expired', { message: 'Sign in again to finish setup.' });
    window.webContents.reload();
  }
}

async function clearModelListCaches(): Promise<void> {
  try {
    const [{ clearBrokeredModelListCache }, { clearCodexModelCatalogCache }, { clearClaudeModelCatalogCache }] = await Promise.all([
      import('@pkg/agent/services/brokeredModelList'),
      import('@pkg/agent/languagemodels/codexModelCatalog'),
      import('@pkg/agent/languagemodels/claudeModelCatalog'),
    ]);
    clearBrokeredModelListCache();
    clearCodexModelCatalogCache();
    clearClaudeModelCatalogCache();
  } catch (err) {
    console.warn('[pendingCredentials] Could not clear model-list caches:', err);
  }
}

function keyFor(entry: Pick<PendingCredential, 'integrationId' | 'accountId'>): string {
  return `${ entry.integrationId }\0${ entry.accountId }`;
}

function clearValues(values: Record<string, string>): void {
  for (const property of Object.keys(values)) {
    values[property] = '';
    delete values[property];
  }
}

/** Overwrites secret bytes (Buffer/Uint8Array) and empties the value map. JS strings cannot be overwritten; they are dropped with their map. */
function wipeEntry(entry: PendingCredential): void {
  for (const value of Object.values(entry.values) as unknown[]) {
    if (ArrayBuffer.isView(value)) (value as Uint8Array).fill(0);
  }
  clearValues(entry.values);
}

/** True when an entry was captured under a Cloud account other than the one now signed in. */
function isForeign(entry: Pick<PendingCredential, 'cloudUserId'>): boolean {
  return !!entry.cloudUserId && activeCloudUserId !== undefined && entry.cloudUserId !== activeCloudUserId;
}

function dropForeignEntries(): void {
  let dropped = 0;
  for (const [key, entry] of [...pending]) {
    if (!isForeign(entry)) continue;
    pending.delete(key);
    unsyncedWrites.delete(key);
    unsyncedDeletes.add(deleteKey(entry.integrationId, entry.accountId));
    wipeEntry(entry);
    dropped++;
    firstRunTrace('pending', 'dropped sign-in captured under a different account', { integrationId: entry.integrationId, status: 'dropped' });
  }
  if (dropped) scheduleDurableSync();
}

/** A Cloud account became the signed-in one: first-run holds from any other account are dropped. */
function bindActiveAccount(cloudUserId: string): void {
  if (activeCloudUserId === cloudUserId) return;
  activeCloudUserId = cloudUserId;
  dropForeignEntries();
}

export async function queuePendingCredential(entry: PendingCredential): Promise<void> {
  firstRunTrace('pending', 'sign-in held in memory; encrypted runtime Postgres copy queued until the vault is ready', {
    integrationId: entry.integrationId, accountId: entry.accountId, fields: Object.keys(entry.values), vaultUnlocked, vaultReady,
  });
  if (entry.integrationId === 'sulla-cloud') {
    if (entry.accountId) bindActiveAccount(entry.accountId);
    for (const [candidateKey, candidate] of pending) {
      if (candidate.integrationId !== 'sulla-cloud') continue;
      pending.delete(candidateKey);
      unsyncedWrites.delete(candidateKey);
      wipeEntry(candidate);
    }
    unsyncedDeletes.add(deleteKey(entry.integrationId));
  }
  const key = keyFor(entry);
  const previous = pending.get(key);
  if (previous) wipeEntry(previous);
  const durableEntry: PendingCredential = {
    integrationId: entry.integrationId,
    accountId:     entry.accountId,
    values:        { ...entry.values },
    activate:      entry.activate,
    cloudUserId:   activeCloudUserId,
  };
  pending.set(key, durableEntry);
  unsyncedDeletes.delete(key);
  unsyncedWrites.set(key, durableEntry);
  firstRunTrace('pending', 'custody write started', { integrationId: entry.integrationId, accountId: entry.accountId, status: 'started' });
  scheduleDurableSync();
  void clearModelListCaches();
  if (vaultUnlocked && vaultReady) scheduleFlush?.();
}

export async function clearPendingCredential(integrationId: string): Promise<void> {
  for (const [key, entry] of pending) {
    if (entry.integrationId !== integrationId) continue;
    pending.delete(key);
    unsyncedWrites.delete(key);
    wipeEntry(entry);
  }
  unsyncedDeletes.add(deleteKey(integrationId));
  scheduleDurableSync();
}

/**
 * Sign-out (and any path that ends the Cloud session): every first-run hold goes, whatever integration it
 * belongs to. Secret bytes are overwritten, the scheduled flush retry is stopped, and the encrypted staging
 * table is emptied on the next durable sync.
 */
export async function clearAllPendingCredentials(): Promise<void> {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  retryDelayMs = 1_000;
  for (const entry of pending.values()) wipeEntry(entry);
  for (const entry of unsyncedWrites.values()) wipeEntry(entry);
  pending.clear();
  unsyncedWrites.clear();
  unsyncedDeletes.clear();
  activeCloudUserId = undefined;
  deleteAllStaged = true;
  firstRunTrace('pending', 'all first-run sign-ins cleared on sign-out', { status: 'cleared' });
  scheduleDurableSync();
}

export function hasPendingCredential(integrationId: string): boolean {
  return [...pending.values()].some(entry => entry.integrationId === integrationId);
}

export function pendingIntegrationIds(): string[] {
  return [...new Set([...pending.values()].map(entry => entry.integrationId))];
}

/** Main-process-only read used while the vault copy is still pending. */
export function getPendingCredential(integrationId: string, accountId?: string): PendingCredential | undefined {
  return [...pending.values()].find(candidate => candidate.integrationId === integrationId && (!accountId || candidate.accountId === accountId));
}

async function writeEntry(entry: PendingCredential): Promise<void> {
  if (!(Electron.app?.isPackaged ?? true) && process.env.SULLA_E2E === '1' && process.env.SULLA_E2E_VAULT_URL) {
    if (process.env.SULLA_E2E_VAULT === 'absent') throw new Error('Fake vault is absent');
    const response = await fetch(process.env.SULLA_E2E_VAULT_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ integrationId: entry.integrationId, accountId: entry.accountId, values: entry.values }),
    });
    if (!response.ok) throw new Error(`Fake vault returned ${ response.status }`);
    return;
  }
  if (usesContainerVaultAuthority() && entry.integrationId === 'sulla-cloud') {
    await pendingSessionRefresher.refreshIfExpiring(entry);
    const accessToken = entry.values.access_token;
    const refreshToken = entry.values.refresh_token;
    const client = configuredVaultBrokerProvider.getConfiguredApprovalClient();
    if (!client) throw new Error('Desktop vault session service is unavailable');
    await client.adoptSullaCloudSession({
      userId:             entry.values.user_id,
      activeContractorId: entry.values.active_contractor_id,
      contractors:        JSON.parse(entry.values.contractors_json || '[]'),
      accessToken,
      refreshToken,
    });
    return;
  }

  if (usesContainerVaultAuthority()) {
    await promoteMemoryCredentialToVault(entry);
    return;
  }

  const service = getIntegrationService();
  await service.setMultipleValues(Object.entries(entry.values).map(([property, value]) => ({
    integration_id: entry.integrationId,
    account_id:     entry.accountId,
    property,
    value,
  })));
  if (entry.activate !== false) await service.setConnectionStatus(entry.integrationId, true, entry.accountId);
}

interface PendingSullaCloudSessionFlusherPorts {
  findPending(): [string, PendingCredential] | undefined;
  isCurrent(key: string, entry: PendingCredential): boolean;
  write(entry: PendingCredential): Promise<void>;
  complete(key: string, entry: PendingCredential): boolean;
  expire(key: string, entry: PendingCredential): boolean;
  notifyAdopted(): Promise<void>;
}

type PendingSullaCloudSessionFlushResult = 'adopted' | 'expired' | 'none';

/** Flushes only the pending Sulla Cloud session, without waiting for Postgres-backed vault readiness. */
export class PendingSullaCloudSessionFlusher {
  private inFlight: Promise<PendingSullaCloudSessionFlushResult> | null = null;

  constructor(private readonly ports: PendingSullaCloudSessionFlusherPorts) {}

  flushPendingSullaCloudSession(): Promise<PendingSullaCloudSessionFlushResult> {
    if (this.inFlight) return this.inFlight;
    const wrapped = Promise.resolve().then(() => this.flushOnePendingSession()).finally(() => { this.inFlight = null });
    this.inFlight = wrapped;
    return wrapped;
  }

  notifySessionAdopted(): void {
    void this.ports.notifyAdopted().catch(error => {
      console.warn('[pendingCredentials] Cloud session adopted but follow-up notification failed:', error);
    });
  }

  private async flushOnePendingSession(): Promise<PendingSullaCloudSessionFlushResult> {
    const pendingSession = this.ports.findPending();
    if (!pendingSession) return 'none';
    const [key, entry] = pendingSession;
    if (!this.ports.isCurrent(key, entry)) return 'none';
    firstRunTrace('pending', 'saving pending Sulla Cloud session directly into the vault container', { integrationId: 'sulla-cloud', accountId: entry.accountId });
    try {
      await this.ports.write(entry);
      const completed = this.ports.complete(key, entry);
      if (completed) {
        firstRunTrace('pending', 'Sulla Cloud session adopted by the vault container', { integrationId: 'sulla-cloud', status: 'success' });
      }
      this.notifySessionAdopted();
      void import('@pkg/main/sullaCloudAuth').then(({ signalSullaCloudStartupRestore }) => signalSullaCloudStartupRestore()).catch(() => undefined);
      return completed ? 'adopted' : 'none';
    } catch (error) {
      if (error instanceof PendingSessionExpiredError) {
        if (this.ports.expire(key, entry)) return 'expired';
        return 'none';
      }
      firstRunTrace('pending', 'direct Sulla Cloud session adoption failed; the pending session remains queued', { integrationId: 'sulla-cloud', status: 'failed', errorName: error instanceof Error ? error.name : 'unknown' });
      throw error;
    }
  }
}

export const pendingSullaCloudSessionFlusher = new PendingSullaCloudSessionFlusher({
  findPending: () => {
    dropForeignEntries();
    return [...pending.entries()].find(([, entry]) => entry.integrationId === 'sulla-cloud');
  },
  isCurrent: (key, entry) => pending.get(key) === entry,
  write: writeEntry,
  complete: (key, entry) => {
    if (pending.get(key) !== entry) return false;
    unsyncedWrites.delete(key);
    unsyncedDeletes.add(deleteKey(entry.integrationId, entry.accountId));
    scheduleDurableSync();
    pending.delete(key);
    wipeEntry(entry);
    return true;
  },
  expire: (key, entry) => {
    if (pending.get(key) !== entry) return false;
    pending.delete(key);
    unsyncedWrites.delete(key);
    unsyncedDeletes.add(deleteKey(entry.integrationId, entry.accountId));
    scheduleDurableSync();
    wipeEntry(entry);
    returnToCloudSignIn();
    return true;
  },
  notifyAdopted: async() => {
    const { vaultSyncAdoptionService } = await import('@pkg/main/cloud/VaultSyncAdoptionService');
    await vaultSyncAdoptionService.onVaultUnlockedOrSessionReady();
  },
});

export async function flushPendingCredentials(): Promise<PendingCredentialFlushResult> {
  if (flushRun) return flushRun;
  flushRun = (async() => {
    const flushed: string[] = [];
    const failed: string[] = [];
    const failures: Record<string, IntegrationSaveFailure> = {};
    // Keep draining: a refresh or a concurrent sign-in may replace an entry
    // while an earlier snapshot is being written.
    while (true) {
      dropForeignEntries();
      const snapshot = [...pending.entries()];
      if (!snapshot.length) break;
      let madeProgress = false;
      for (const [key, entry] of snapshot) {
        // Cleared or dropped (sign-out, another account) since the snapshot: never write it.
        if (pending.get(key) !== entry) continue;
        if (entry.integrationId === 'sulla-cloud') {
          try {
            const result = await pendingSullaCloudSessionFlusher.flushPendingSullaCloudSession();
            if (result === 'adopted') {
              flushed.push(entry.integrationId);
              madeProgress = true;
            } else if (result === 'expired') {
              madeProgress = true;
            }
          } catch (error) {
            firstRunTrace('pending', 'saving sign-in into the vault failed; will retry', { integrationId: entry.integrationId, accountId: entry.accountId, error });
            failed.push(entry.integrationId);
            failures[entry.integrationId] = classifyIntegrationSaveFailure(error);
          }
          continue;
        }
        try {
          firstRunTrace('pending', 'saving sign-in into the vault', { integrationId: entry.integrationId, accountId: entry.accountId });
          await writeEntry(entry);
          firstRunTrace('pending', 'vault custody confirmed', { integrationId: entry.integrationId, accountId: entry.accountId, status: 'success' });
          // First run keeps Codex tokens only in this main-process map. Once
          // the vault accepts them, materialize the CLI file exactly once and
          // copy it into the guest before clearing the in-memory token set.
          if (entry.integrationId === 'codex') {
            const { prepareCodexAuthAfterExchange } = await import('@pkg/agent/util/codexAuthFile');
            const prepared = await prepareCodexAuthAfterExchange(entry.values, usesContainerVaultAuthority());
            firstRunTrace('codex', 'credentials prepared after vault flush', prepared);
          }
          firstRunTrace('pending', 'sign-in saved into the vault', { integrationId: entry.integrationId, accountId: entry.accountId });
          if (pending.get(key) !== entry) continue;
          // The vault write above is the durability handoff. Delete the
          // encrypted staging row only after that write (and any required
          // Codex preparation) has confirmed.
          unsyncedWrites.delete(key);
          unsyncedDeletes.add(deleteKey(entry.integrationId, entry.accountId));
          scheduleDurableSync();
          pending.delete(key);
          wipeEntry(entry);
          flushed.push(entry.integrationId);
          madeProgress = true;
        } catch (error) {
          if (error instanceof PendingSessionExpiredError && entry.integrationId === 'sulla-cloud') {
            if (pending.get(key) === entry) pending.delete(key);
            wipeEntry(entry);
            returnToCloudSignIn();
            madeProgress = true;
            continue;
          }
          firstRunTrace('pending', 'saving sign-in into the vault failed; will retry', { integrationId: entry.integrationId, accountId: entry.accountId, error });
          failed.push(entry.integrationId);
          failures[entry.integrationId] = classifyIntegrationSaveFailure(error);
        }
      }
      if (!madeProgress) break;
    }
    if (flushed.length) await clearModelListCaches();
    return { flushed: [...new Set(flushed)], failed: [...new Set(failed)], failures };
  })().finally(() => { flushRun = undefined });
  return flushRun;
}

export function startPendingCredentialFlush(): void {
  if (hooksStarted) return;
  hooksStarted = true;
  // Never block startup or the wizard on runtime Postgres: try once now and
  // keep retrying in the background until it answers.
  scheduleDurableSync();
  const lifecycle = getServiceLifecycleManager();
  vaultUnlocked = lifecycle.isVaultUnlocked();
  vaultReady = lifecycle.serviceStatuses().some(({ name, status }) => name === 'vault' && status === 'ready');
  const schedule = () => {
    if (!pending.size || !vaultUnlocked || !vaultReady || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void flushPendingCredentials().then(result => {
        if (result.failed.length) {
          retryDelayMs = Math.min(retryDelayMs * 2, 60_000);
          schedule();
        } else {
          retryDelayMs = 1_000;
        }
      });
    }, retryDelayMs);
    firstRunTrace('pending', 'vault flush retry scheduled', { status: 'scheduled', retryInMs: retryDelayMs, pending: pending.size });
  };
  scheduleFlush = schedule;
  lifecycle.on('vault:state', (unlocked: boolean) => {
    vaultUnlocked = unlocked;
    firstRunTrace('vault', unlocked ? 'vault unlocked (published)' : 'vault locked (published)', { pending: [...pending.values()].map(e => e.integrationId) });
    if (!unlocked && retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (unlocked) schedule();
  });
  lifecycle.on('service:ready', (name: string) => {
    if (name !== 'vault') return;
    vaultReady = true;
    firstRunTrace('vault', 'vault service ready', { vaultUnlocked, pending: [...pending.values()].map(e => e.integrationId) });
    if (vaultUnlocked) schedule();
  });
  lifecycle.on('service:stopped', (name: string) => {
    if (name === 'vault') vaultReady = false;
  });
  if (vaultUnlocked && vaultReady) schedule();
}
