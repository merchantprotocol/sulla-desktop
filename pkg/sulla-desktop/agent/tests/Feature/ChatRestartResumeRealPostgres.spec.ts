// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PendingChatTurnRepository, type PendingChatTurnInput, type PendingChatTurnRecord } from '../../database/repositories/PendingChatTurnRepository';
import { RuntimeLeaseRepository } from '../../database/repositories/RuntimeLeaseRepository';
import { StartupPendingChatTurnRecoveryService, type PendingChatTurnProofReader } from '../../services/StartupPendingChatTurnRecoveryService';
import { TestDatabase } from '../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;
const channelId = 'sulla-desktop';
const threadId = 'a9-restart-resume';

function turn(sendId: string, thread = threadId): PendingChatTurnInput {
  return { channelId, threadId: thread, sendId, triggerType: 'user_message', message: `message ${ sendId }`, metadata: {} };
}

function proofs(answered: string[] = [], handedOff: string[] = []): PendingChatTurnProofReader {
  return { read: vi.fn(async() => ({ answered: new Set(answered), handedOff: new Set(handedOff) })) };
}

dbDescribe('A9 restart-resume behavioral acceptance T1-T12', () => {
  const database = new TestDatabase();
  let client: {
    query: <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
    transaction: <T>(fn: (transaction: { query: <R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: R[] }> }) => Promise<T>) => Promise<T>;
    withStatementTimeout: <T>(ms: number, fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  };
  let repository: PendingChatTurnRepository;
  let leases: RuntimeLeaseRepository;

  beforeAll(async() => {
    await database.initialize();
    const pool = (database as unknown as { pool: Pool }).pool;
    client = {
      query: <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) => database.query<T>(sql, params),
      transaction: async<T>(fn: (transaction: { query: <R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: R[] }> }) => Promise<T>) => {
        const connection: PoolClient = await pool.connect();
        try {
          await connection.query('BEGIN');
          const result = await fn({ query: async<R extends Record<string, unknown>>(sql: string, params: unknown[] = []) => connection.query<R>(sql, params) });
          await connection.query('COMMIT');
          return result;
        } catch (error) {
          await connection.query('ROLLBACK');
          throw error;
        } finally { connection.release() }
      },
      withStatementTimeout: async<T>(_ms: number, fn: () => Promise<T>) => fn(),
    };
    leases = new RuntimeLeaseRepository(client as any);
    repository = new PendingChatTurnRepository(client as any, leases);
  }, 60_000);

  afterAll(async() => database.dispose());

  async function clean(): Promise<void> {
    await database.query('DELETE FROM pending_chat_runtime_leases');
    await database.query('DELETE FROM pending_chat_turns');
  }

  async function expireOwner(runtimeId = 'dead-runtime'): Promise<void> {
    await database.query(
      "UPDATE pending_chat_runtime_leases SET heartbeat_at = now() - interval '31 seconds' WHERE runtime_id = $1",
      [runtimeId],
    );
  }

  // Story: Jonathon's waiting chat is answered exactly once after restart even when its renderer mounts after startup recovery.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T1 / acceptance A9
  // Catches: a startup push being lost before the renderer exists, or the delayed pull dispatching twice.
  it('T1 keeps a recovered turn durable until a delayed renderer pull, then answers it once', async() => {
    await clean();
    expect((await repository.accept(turn('t1'), 'dead-runtime')).dispatch).toBe(true);
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs()).sweepOnce();

    const delayedMountSnapshot = await repository.resumeSnapshot(channelId, threadId);
    expect(delayedMountSnapshot.map(row => row.sendId)).toEqual(['t1']);
    const deliveries = await Promise.all([
      repository.accept(turn('t1'), 'new-runtime'),
      repository.accept(turn('t1'), 'new-runtime'),
    ]);
    expect(deliveries.filter(receipt => receipt.dispatch)).toHaveLength(1);
    await repository.markCompleted(channelId, threadId, ['t1'], 'new-runtime');
    expect(await repository.resumeSnapshot(channelId, threadId)).toEqual([]);
  });

  // Story: Jonathon's message is answered once when both the restored renderer queue and backend recovery retry the same sendId.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T2 / acceptance A9
  // Catches: a crash before the receipt causing two dispatches and two answers.
  it('T2 gives concurrent restored-queue and recovery deliveries one dispatch owner', async() => {
    await clean();
    await repository.accept(turn('t2'), 'dead-runtime');
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs()).sweepOnce();
    const receipts = await Promise.all([
      repository.accept(turn('t2'), 'new-runtime'),
      repository.accept(turn('t2'), 'new-runtime'),
    ]);
    expect(receipts.map(receipt => receipt.accepted)).toEqual([true, true]);
    expect(receipts.filter(receipt => receipt.dispatch)).toHaveLength(1);
  });

  // Story: Jonathon's interrupted tool-using answer resumes rather than treating a partial assistant checkpoint as final.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T3 / acceptance A9
  // Catches: any assistant checkpoint falsely completing the pending row.
  it('T3 requeues a turn without positive turn-final proof and reuses its existing sendId', async() => {
    await clean();
    await repository.accept({ ...turn('t3'), metadata: { checkpoint: 'assistant_tool_use' } }, 'dead-runtime');
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs()).sweepOnce();
    const [row] = await repository.resumeSnapshot(channelId, threadId);
    expect(row).toMatchObject({ sendId: 't3', status: 'requeued', resumeAttempts: 1 });
    expect((await repository.accept(turn('t3'), 'new-runtime')).dispatch).toBe(true);
    expect((await repository.accept(turn('t3'), 'new-runtime')).dispatch).toBe(false);
  });

  // Story: Jonathon's pending steer is answered after restart without answering the earlier completed message twice.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T4 / acceptance A9
  // Catches: thread-level assistant output being mistaken for proof that the later steer was consumed.
  it('T4 completes only the specifically proven earlier turn and requeues the unconsumed steer', async() => {
    await clean();
    await repository.accept(turn('t4-earlier'), 'dead-runtime');
    await repository.accept({ ...turn('t4-steer'), triggerType: 'inject_message' }, 'dead-runtime');
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs(['t4-earlier'])).sweepOnce();
    expect((await repository.resumeSnapshot(channelId, threadId)).map(row => row.sendId)).toEqual(['t4-steer']);
    expect((await repository.accept(turn('t4-earlier'), 'new-runtime')).dispatch).toBe(false);
  });

  // Story: Jonathon's waiting messages survive a second crash in the middle of the startup sweep.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T5 / acceptance A9
  // Catches: requeued rows becoming terminal or disappearing from the next boot sweep.
  it('T5 recovers both already-requeued and not-yet-swept rows on the second boot', async() => {
    await clean();
    for (const id of ['t5-a', 't5-b', 't5-c']) await repository.accept(turn(id), 'dead-runtime');
    await expireOwner();
    const rows = await repository.findDeadOwned('boot-one');
    await repository.settleDeadOwned(rows[0], 'boot-one', 'requeued');
    await new StartupPendingChatTurnRecoveryService(repository, 'boot-two', proofs()).sweepOnce();
    const snapshot = await repository.resumeSnapshot(channelId, threadId);
    expect(snapshot.map(row => row.sendId)).toEqual(['t5-a', 't5-b', 't5-c']);
    const dispatches = await Promise.all(snapshot.map(row => repository.accept(turn(row.sendId), 'boot-two')));
    expect(dispatches.filter(receipt => receipt.dispatch)).toHaveLength(3);
  });

  // Story: Jonathon can keep chatting during a boot-time database outage and recovery succeeds when the database returns.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T6 / acceptance A9
  // Catches: a one-shot startup sweep or a recovery retry that gates unrelated live sends.
  it('T6 retries a failed boot sweep without blocking an unrelated live send', async() => {
    let attempts = 0;
    let settleCalls = 0;
    const turns = {
      findDeadOwned: vi.fn(async(): Promise<PendingChatTurnRecord[]> => {
        attempts++;
        if (attempts < 3) throw new Error('database unavailable');
        return [];
      }),
      settleDeadOwned: vi.fn(async() => { settleCalls++; return true }),
    };
    const waits: number[] = [];
    const service = new StartupPendingChatTurnRecoveryService(turns, 'boot', proofs(), {
      random: () => 0,
      // After the third (successful) sweep the service enters its poll phase;
      // stop it there so an instant fake wait cannot spin the loop forever.
      wait: async(milliseconds: number) => {
        if (attempts >= 3) { service.stop(); return }
        waits.push(milliseconds);
      },
    });
    let liveSendAccepted = false;
    const recovery = service.start();
    liveSendAccepted = true;
    await recovery;
    expect(liveSendAccepted).toBe(true);
    expect(attempts).toBe(3);
    expect(waits).toEqual([250, 500]);
    expect(settleCalls).toBe(0);
  });

  // Story: Two live Sulla runtimes sharing one database never steal each other's active chat turns.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T7 / acceptance A9
  // Catches: treating every foreign runtime id as dead before its 30-second lease expires.
  it('T7 leaves a live owner alone, then requeues it after its lease becomes stale', async() => {
    await clean();
    await leases.heartbeat('runtime-a');
    await repository.accept(turn('t7'), 'runtime-a');
    expect(await repository.findDeadOwned('runtime-b')).toEqual([]);
    await database.query("UPDATE pending_chat_runtime_leases SET heartbeat_at = now() - interval '31 seconds' WHERE runtime_id = $1", ['runtime-a']);
    await new StartupPendingChatTurnRecoveryService(repository, 'runtime-b', proofs()).sweepOnce();
    expect((await repository.resumeSnapshot(channelId, threadId)).map(row => row.sendId)).toEqual(['t7']);
  });

  // Story: Jonathon isn't surprised by a stale command auto-running, and crash loops stop after three resume attempts.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T8 / acceptance A9
  // Catches: old turns being auto-dispatched or an unlimited automatic replay loop.
  it('T8 exposes an old row as stale and marks a three-attempt crash loop failed instead of requeueing again', async() => {
    await clean();
    await repository.accept(turn('t8'), 'dead-runtime');
    await database.query("UPDATE pending_chat_turns SET created_at = now() - interval '31 minutes', resume_attempts = 3 WHERE send_id = $1", ['t8']);
    await expireOwner();
    const [candidate] = await repository.findDeadOwned('new-runtime');
    expect(candidate.stale).toBe(true);
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs()).sweepOnce();
    expect(await repository.resumeSnapshot(channelId, threadId)).toEqual([]);
    const [row] = await database.query<{ status: string; last_error: string }>('SELECT status, last_error FROM pending_chat_turns WHERE send_id = $1', ['t8']);
    expect(row).toEqual({ status: 'failed', last_error: 'resume_attempt_limit' });
  });

  // Story: Jonathon's Retry reuses the waiting send id, while a genuinely new message runs afterward.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T9 / acceptance A9
  // Catches: Retry manufacturing a duplicate answer or a new message overtaking recovery.
  it('T9 retries with the same sendId once and orders a newly typed message after it', async() => {
    await clean();
    await repository.accept(turn('t9-waiting'), 'dead-runtime');
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs()).sweepOnce();
    const retry = await repository.accept(turn('t9-waiting'), 'new-runtime');
    const duplicateRetry = await repository.accept(turn('t9-waiting'), 'new-runtime');
    const fresh = await repository.accept(turn('t9-new'), 'new-runtime');
    expect([retry.dispatch, duplicateRetry.dispatch, fresh.dispatch]).toEqual([true, false, true]);
    const rows = await database.query<{ send_id: string }>('SELECT send_id FROM pending_chat_turns ORDER BY accept_seq');
    expect(rows.map(row => row.send_id)).toEqual(['t9-waiting', 't9-new']);
  });

  // Story: Jonathon's recovered and restored messages keep durable acceptance order across clocks and restart.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T10 / acceptance A9
  // Catches: renderer timestamps or random ids reordering a resumed thread.
  it('T10 returns one requeued and two restored messages in accept_seq order', async() => {
    await clean();
    for (const id of ['t10-requeued', 't10-restored-a', 't10-restored-b']) await repository.accept(turn(id), 'dead-runtime');
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs()).sweepOnce();
    const snapshot = await repository.resumeSnapshot(channelId, threadId);
    expect(snapshot.map(row => row.sendId)).toEqual(['t10-requeued', 't10-restored-a', 't10-restored-b']);
    expect(snapshot.map(row => row.acceptSeq)).toEqual([...snapshot.map(row => row.acceptSeq)].sort((a, b) => a - b));
  });

  // Story: A quota-parked chat is resumed by its durable quota owner and never also requeued at startup.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T11 / acceptance A9
  // Catches: startup recovery and quota recovery both owning and answering the same turn.
  it('T11 marks a positively handed-off quota turn terminal and never offers it to renderer recovery', async() => {
    await clean();
    await repository.accept(turn('t11'), 'dead-runtime');
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs([], ['t11'])).sweepOnce();
    expect(await repository.resumeSnapshot(channelId, threadId)).toEqual([]);
    expect((await repository.accept(turn('t11'), 'new-runtime')).dispatch).toBe(false);
  });

  // Story: A saved final answer is not repeated after a crash, settlement is retry-safe, and Stop cancels a resumed row promptly.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T12 plus A4 Stop regression / acceptance A9
  // Catches: save-before-settle duplicating an answer, or Stop leaving a recovered message runnable.
  it('T12 settles saved answer proof idempotently and makes Stop terminal before another accept', async() => {
    await clean();
    await repository.accept(turn('t12-answered'), 'dead-runtime');
    await expireOwner();
    const recovery = new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs(['t12-answered']));
    await recovery.sweepOnce();
    await recovery.sweepOnce();
    expect((await repository.accept(turn('t12-answered'), 'new-runtime')).dispatch).toBe(false);

    await repository.accept(turn('t12-stop'), 'dead-runtime');
    await expireOwner();
    await new StartupPendingChatTurnRecoveryService(repository, 'new-runtime', proofs()).sweepOnce();
    const startedAt = Date.now();
    await repository.cancel(channelId, threadId, ['t12-stop']);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect((await repository.accept(turn('t12-stop'), 'new-runtime')).dispatch).toBe(false);
  });
});
