// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// conversationHistoryIpc.ts — Electron IPC bridge for conversation history.
// Registers ipcMain handlers so the renderer can record, query, and clear
// conversation history entries stored in PostgreSQL via ConversationHistoryModel.

import { ipcMain } from 'electron';

import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { getSullaLogger } from '@pkg/agent/services/SullaLogger';
import { getDatabaseReadGuard } from '@pkg/main/DatabaseReadGuard';
import type { RecordConversationInput, ConversationHistoryRecord } from '@pkg/agent/database/models/ConversationHistoryModel';
import mainEvents from '@pkg/main/mainEvents';
import { enqueueSyncOp } from '@pkg/main/sync/syncQueue';
import Logging from '@pkg/utils/logging';

const console = Logging.background;

/**
 * Before history rows go away, save every transcript row still waiting for
 * their threads (each thread's spool is deleted once saved) and drop their
 * prompt state. Best-effort and bounded per record.
 *
 * Never deletes any file: the transcript lives in Postgres, and a
 * conv_<id>.jsonl training-log export belongs to the user (no retention).
 */
async function flushTranscripts(records: ConversationHistoryRecord[]): Promise<void> {
  const logger = getSullaLogger();
  for (const record of records) {
    try {
      await logger.flushTranscript(record.id, 2000);
    } catch {
      // Unsaved rows stay in the spool and are replayed later.
    }
  }
}

/**
 * Initialize conversation history IPC handlers.
 */
/** Ends the heartbeats of chats that were closed, deleted or cleared (stopReason chat_closed). Best-effort. */
function endHeartbeats(threadIds: Array<string | null | undefined>): void {
  void import('@pkg/agent/app/Providers/ChatHeartbeatServiceProvider')
    .then(({ chatHeartbeatProvider }) => chatHeartbeatProvider.conversationClosed(threadIds))
    .catch(error => console.warn('[ConversationHistoryIpc] Heartbeat cleanup failed:', error));
}

export function initConversationHistoryIpc(): void {
  // ── Fire-and-forget events (renderer → main) ──

  ipcMain.on('conversation-history:record', (_event, entry) => {
    const input: RecordConversationInput = {
      id:        entry.id,
      type:      entry.type,
      thread_id: entry.thread_id,
      title:     entry.title,
      url:       entry.url,
      favicon:   entry.favicon,
      tab_id:    entry.tab_id,
      status:    entry.status ?? 'active',
    };

    ConversationHistoryModel.recordConversation(input)
      .catch(err => console.error('[ConversationHistoryIpc] Failed to record:', err));
  });

  ipcMain.on('conversation-history:link-threads', (_event, links: { id: string; threadId: string }[]) => {
    if (!Array.isArray(links)) return;
    ConversationHistoryModel.linkThreads(links)
      .catch(err => console.error('[ConversationHistoryIpc] Failed to link threads:', err));
  });

  ipcMain.on('conversation-history:close', async(_event, id: string) => {
    try {
      const row = await ConversationHistoryModel.getById(id);
      await ConversationHistoryModel.closeConversation(id);
      // Closing a chat tab ends its heartbeat (stopReason chat_closed), same as archive/delete.
      endHeartbeats([row?.thread_id, id]);
    } catch (err) {
      console.error('[ConversationHistoryIpc] Failed to close:', err);
    }
  });

  ipcMain.on('conversation-history:clear', async(_event, olderThan?: string) => {
    try {
      const cutoff = olderThan ? new Date(olderThan) : undefined;
      const deleted = await ConversationHistoryModel.clearHistory(cutoff);

      await flushTranscripts(deleted);
    endHeartbeats(deleted.flatMap(row => [row.thread_id, row.id]));

      // Notify renderer that history was cleared
      mainEvents.emit('conversation-history:cleared' as any, olderThan);

      // Trigger menu rebuild
      mainEvents.emit('conversation-history:changed' as any);

      console.log(`[ConversationHistoryIpc] Cleared ${ deleted.length } history entries`);
    } catch (err) {
      console.error('[ConversationHistoryIpc] Failed to clear history:', err);
    }
  });

  // An acknowledged path for the History dialog. Keep the legacy send
  // listener above for existing callers, but never guess completion by timer.
  ipcMain.handle('conversation-history:clear-confirmed', async(_event, olderThan?: string) => {
    const cutoff = olderThan ? new Date(olderThan) : undefined;
    const deleted = await ConversationHistoryModel.clearHistory(cutoff);
    await flushTranscripts(deleted);
    endHeartbeats(deleted.flatMap(row => [row.thread_id, row.id]));
    mainEvents.emit('conversation-history:cleared' as any, olderThan);
    mainEvents.emit('conversation-history:changed' as any);

    return { success: true };
  });

  // ── Invoke handlers (renderer → main, with return value) ──

  // Read handlers below return [] while the database is still starting; HistoryTab reloads on `database:available`.
  ipcMain.handle('conversation-history:list', async(_event, options?: { view?: 'active' | 'archived' | 'deleted'; limit?: number; type?: string }) => {
    return await getDatabaseReadGuard().run('conversation-history:list', () => ConversationHistoryModel.list(options?.view, options?.limit, options?.type as any), []);
  });

  ipcMain.handle('conversation-history:update', async(_event, id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; unread_count?: number; deleted?: boolean }) => {
    const updated = await ConversationHistoryModel.update(id, patch);
    if (updated?.type === 'chat') {
      const syncId = updated.thread_id || updated.id;
      const rows = await postgresClient.query<{ id: string }>(
        `UPDATE claude_conversations
            SET title = CASE WHEN $2::boolean THEN $3 ELSE title END,
                pinned = CASE WHEN $5::boolean IS TRUE THEN FALSE ELSE COALESCE($4, pinned) END,
                pinned_at = CASE WHEN $5::boolean IS TRUE OR $4::boolean IS FALSE THEN NULL WHEN $4::boolean IS TRUE AND pinned IS FALSE THEN now() ELSE pinned_at END,
                archived = COALESCE($5, archived),
                archived_at = CASE WHEN $5::boolean IS NULL THEN archived_at WHEN $5 THEN now() ELSE NULL END,
                unread_count = COALESCE($6, unread_count),
                deleted_at = CASE WHEN $7::boolean IS NULL THEN deleted_at WHEN $7 THEN now() ELSE NULL END,
                updated_at = now()
          WHERE id = $1 OR id = $8
          RETURNING id`,
        [syncId, patch.title !== undefined, patch.title?.trim() ?? null, patch.pinned ?? null, patch.archived ?? null, patch.unread_count ?? null, patch.deleted ?? null, updated.id],
      );
      await Promise.all(rows.map(row => enqueueSyncOp('claude_conversation', { id: row.id }, patch.deleted ? 'delete' : 'upsert')));
    }
    mainEvents.emit('conversation-history:changed' as any);
    return updated;
  });

  ipcMain.handle('conversation-history:get-recent', async(_event, limit?: number, type?: string) => {
    try {
      return await getDatabaseReadGuard().run('conversation-history:get-recent', () => ConversationHistoryModel.getRecent(limit ?? 50, type as any), []);
    } catch (err) {
      console.error('[ConversationHistoryIpc] Failed to get recent:', err);
      return [];
    }
  });

  ipcMain.handle('conversation-history:search', async(_event, query: string, options?: { view?: 'active' | 'archived' | 'deleted'; type?: string }) => {
    return await getDatabaseReadGuard().run('conversation-history:search', () => options ? ConversationHistoryModel.searchView(query, options.view, options.type as any) : ConversationHistoryModel.search(query), []);
  });

  ipcMain.handle('conversation-history:get-by-date-range', async(_event, from: string, to: string) => {
    try {
      return await getDatabaseReadGuard().run('conversation-history:get-by-date-range', () => ConversationHistoryModel.getByDateRange(new Date(from), new Date(to)), []);
    } catch (err) {
      console.error('[ConversationHistoryIpc] Failed to get by date range:', err);
      return [];
    }
  });

  ipcMain.handle('conversation-history:delete', async(_event, id: string) => {
    try {
      // Recoverable soft delete: preserve transcript and thread state.
      const row = await ConversationHistoryModel.getById(id);
      await ConversationHistoryModel.deleteConversation(id);
      // A deleted chat's heartbeat ends with it (stopReason chat_closed).
      endHeartbeats([row?.thread_id, id]);

      // Trigger menu rebuild
      mainEvents.emit('conversation-history:changed' as any);
    } catch (err) {
      console.error('[ConversationHistoryIpc] Failed to delete:', err);
    }
  });

  // ── Menu-triggered clear requests ──

  mainEvents.on('conversation-history:clear-request' as any, async(...args: unknown[]) => {
    const olderThan = args[0] as string | undefined;

    try {
      const cutoff = olderThan ? new Date(olderThan) : undefined;
      const deleted = await ConversationHistoryModel.clearHistory(cutoff);

      await flushTranscripts(deleted);
    endHeartbeats(deleted.flatMap(row => [row.thread_id, row.id]));

      // Notify all renderer windows
      const { BrowserWindow } = await import('electron');

      for (const win of BrowserWindow.getAllWindows()) {
        try {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('conversation-history:cleared', olderThan);
          }
        } catch {
          // Window destroyed between check and send
        }
      }

      // Trigger menu rebuild
      mainEvents.emit('conversation-history:changed' as any);

      console.log(`[ConversationHistoryIpc] Menu-triggered clear: ${ deleted.length } entries removed`);
    } catch (err) {
      console.error('[ConversationHistoryIpc] Failed to clear history (menu):', err);
    }
  });

  console.log('[ConversationHistoryIpc] IPC bridge initialized');
}
