// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type pg from 'pg';

const CHANNEL = 'sulla_collection_journal_changed';

export interface CollectionJournalWaitHandle {
  completion: Promise<boolean>;
  cancel(): void;
}

class CollectionJournalWaiter implements CollectionJournalWaitHandle {
  private settled = false;
  private timer?: NodeJS.Timeout;
  private resolveCompletion!: (changed:boolean) => void;
  readonly completion = new Promise<boolean>(resolve => { this.resolveCompletion = resolve });

  constructor(timeoutMs:number, private readonly complete:(waiter:CollectionJournalWaiter) => void) {
    this.timer = setTimeout(() => this.finish(false), timeoutMs);
    this.timer.unref?.();
  }

  wake():void { this.finish(true) }
  cancel():void { this.finish(false) }

  private finish(changed:boolean):void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.complete(this);
    this.resolveCompletion(changed);
  }
}

/** Routes committed collection-journal notifications to parked HTTP requests. */
export class CollectionJournalWakeup {
  private static readonly MAX_WAIT_MS = 25_000;
  private listener?: pg.PoolClient;
  private starting?: Promise<void>;
  private closed = false;
  private readonly waiters = new Map<string, Set<CollectionJournalWaiter>>();

  constructor(private readonly db:Pick<pg.Pool, 'connect'>,
    private readonly log:(message:string) => void = message => console.warn(`[SullaFiles] ${ message }`)) {}

  async wait(collectionId:string, waitMs:number):Promise<CollectionJournalWaitHandle> {
    if (this.closed) throw new Error('Files collection journal wakeup is closed');
    await this.ensureListener();
    if (this.closed) throw new Error('Files collection journal wakeup is closed');

    const requestedWait = Number.isFinite(waitMs) ? Math.floor(waitMs) : 0;
    const boundedWait = Math.max(1, Math.min(CollectionJournalWakeup.MAX_WAIT_MS, requestedWait));
    let collectionWaiters = this.waiters.get(collectionId);
    if (!collectionWaiters) {
      collectionWaiters = new Set();
      this.waiters.set(collectionId, collectionWaiters);
    }
    const waiter = new CollectionJournalWaiter(boundedWait, completed => this.remove(collectionId, completed));
    collectionWaiters.add(waiter);
    return waiter;
  }

  async close():Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const waiters of this.waiters.values()) for (const waiter of [...waiters]) waiter.cancel();
    const listener = this.listener;
    this.listener = undefined;
    this.starting = undefined;
    if (!listener) return;
    try { await listener.query(`UNLISTEN ${ CHANNEL }`) } catch { /* the pool may already be closing */ }
    listener.release();
  }

  private async ensureListener():Promise<void> {
    if (this.listener) return;
    if (this.starting) return this.starting;
    const starting = this.openListener();
    this.starting = starting;
    try { await starting } finally { if (this.starting === starting) this.starting = undefined }
  }

  private async openListener():Promise<void> {
    const listener = await this.db.connect();
    this.listener = listener;
    listener.on('notification', notification => this.onNotification(notification));
    listener.on('error', (error: Error) => this.onListenerError(listener, error));
    try {
      await listener.query(`LISTEN ${ CHANNEL }`);
      if (this.closed && this.listener === listener) {
        this.listener = undefined;
        listener.release();
      }
    } catch (error) {
      if (this.listener === listener) this.listener = undefined;
      listener.release(error instanceof Error ? error : new Error('Files journal listener could not start'));
      throw error;
    }
  }

  private onNotification(notification:{ channel:string; payload?:string | null }):void {
    if (notification.channel !== CHANNEL || typeof notification.payload !== 'string') return;
    for (const waiter of [...(this.waiters.get(notification.payload) ?? [])]) waiter.wake();
  }

  private onListenerError(listener:pg.PoolClient, error:Error):void {
    if (this.listener !== listener) return;
    this.listener = undefined;
    this.starting = undefined;
    this.log('collection journal listener disconnected; parked readers will reconnect');
    for (const waiters of this.waiters.values()) for (const waiter of [...waiters]) waiter.cancel();
    listener.release(error);
  }

  private remove(collectionId:string, waiter:CollectionJournalWaiter):void {
    const collectionWaiters = this.waiters.get(collectionId);
    collectionWaiters?.delete(waiter);
    if (collectionWaiters?.size === 0) this.waiters.delete(collectionId);
  }
}
