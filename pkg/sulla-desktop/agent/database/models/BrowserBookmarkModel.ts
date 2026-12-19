// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// BrowserBookmarkModel.ts
// Browser bookmarks and folders, persisted in PostgreSQL (migration 0099, pinning in 0205).
// Rows form a tree through parent_id; `position` orders siblings, `pinned_position` orders pinned pills.

import { randomBytes } from 'node:crypto';

import { SullaFileBookmarkLink } from '@pkg/shared/sullaFileBookmark';
import { SullaPromptBookmarkLink } from '@pkg/shared/sullaPromptBookmark';

import { postgresClient } from '../PostgresClient';

export type BookmarkKind = 'bookmark' | 'folder';

export interface BookmarkRecord {
  id:             string;
  parent_id:      string | null;
  kind:           BookmarkKind;
  title:          string;
  url:            string | null;
  favicon:        string | null;
  position:       number;
  pinned:         boolean;
  pinnedPosition: number | null;
  created_at:     string;
  updated_at:     string;
}

interface BookmarkRow {
  id:              string;
  parent_id:       string | null;
  kind:            BookmarkKind;
  title:           string;
  url:             string | null;
  favicon:         string | null;
  position:        number | string;
  pinned:          boolean;
  pinned_position: number | string | null;
  created_at:      string;
  updated_at:      string;
}

export interface CreateBookmarkInput {
  kind:            BookmarkKind;
  title?:          string;
  url?:            string;
  favicon?:        string | null;
  parentId?:       string | null;
  pinned?:         boolean;
  pinnedPosition?: number | null;
}

export interface UpdateBookmarkInput {
  title?:          string;
  url?:            string;
  favicon?:        string | null;
  pinned?:         boolean;
  pinnedPosition?: number | null;
}

export interface EnsureFolderResult {
  record:  BookmarkRecord;
  created: boolean;
}

const MAX_TITLE = 500;
const MAX_URL = 4096;
// Favicons are stored inline as data: URLs — cap them so a hostile page
// can't bloat the table.
export const MAX_FAVICON_BYTES = 64 * 1024;

/**
 * Only navigable web/file URLs and Sulla's inert artifact, Files, and prompt
 * references may be bookmarked. Rejects javascript:, data: and anything else
 * that could execute when the bookmark is opened. `sulla-file:` must match the
 * strict Files reference shape (see SullaFileBookmarkLink.parse) and
 * `sulla-prompt:` must pass SullaPromptBookmarkLink.normalize.
 */
export function normalizeBookmarkUrl(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Bookmark URL is required');
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > MAX_URL) throw new Error('Bookmark URL is invalid');
  if (SullaPromptBookmarkLink.isPromptUrl(trimmed)) {
    return SullaPromptBookmarkLink.normalize(trimmed);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Bookmark URL is invalid');
  }
  if (parsed.protocol === SullaFileBookmarkLink.SCHEME) {
    if (!SullaFileBookmarkLink.isValid(trimmed)) throw new Error('Bookmark URL is invalid');

    return trimmed;
  }
  if (!['http:', 'https:', 'file:', 'sulla-artifact:'].includes(parsed.protocol)) {
    throw new Error(`Bookmark URL scheme ${ parsed.protocol } is not allowed`);
  }

  return parsed.toString();
}

/** Prompt bookmarks default to a trimmed snippet, Files bookmarks to file name, web/file URLs to host. */
function defaultBookmarkTitle(url: string): string {
  if (SullaPromptBookmarkLink.isPromptUrl(url)) return SullaPromptBookmarkLink.defaultTitle(url);
  const fileTarget = SullaFileBookmarkLink.parse(url);
  if (fileTarget) return fileTarget.name;

  return new URL(url).hostname || url;
}

function cleanTitle(input: unknown, fallback: string): string {
  const title = typeof input === 'string' ? input.replace(/\s+/g, ' ').trim() : '';

  return (title || fallback).slice(0, MAX_TITLE);
}

function cleanFavicon(input: unknown): string | null {
  if (typeof input !== 'string' || !input) return null;
  if (!/^data:image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp|svg\+xml);base64,/i.test(input)) return null;

  return input.length > MAX_FAVICON_BYTES * 1.4 ? null : input;
}

function newId(): string {
  return `bm_${ Date.now().toString(36) }_${ randomBytes(4).toString('hex') }`;
}

export class BrowserBookmarkModel {
  private static mapRow(row: BookmarkRow): BookmarkRecord {
    const rawPinnedPos = row.pinned_position;
    const parsedPinnedPos = rawPinnedPos === null || rawPinnedPos === undefined ? null : Number(rawPinnedPos);

    return {
      id:             row.id,
      parent_id:      row.parent_id ?? null,
      kind:           row.kind,
      title:          row.title,
      url:            row.url ?? null,
      favicon:        row.favicon ?? null,
      position:       Number(row.position),
      pinned:         Boolean(row.pinned),
      pinnedPosition: parsedPinnedPos !== null && Number.isFinite(parsedPinnedPos) ? parsedPinnedPos : null,
      created_at:     row.created_at,
      updated_at:     row.updated_at,
    };
  }

  private static validatePinnedPosition(value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('pinnedPosition must be a finite number.');
    }

    return value;
  }

  static async list(): Promise<BookmarkRecord[]> {
    const rows = await postgresClient.query<BookmarkRow>(
      `SELECT id, parent_id, kind, title, url, favicon, position, pinned, pinned_position, created_at, updated_at
         FROM browser_bookmarks
        ORDER BY parent_id NULLS FIRST, position, created_at`,
    );

    return rows.map(row => this.mapRow(row));
  }

  static async get(id: string): Promise<BookmarkRecord | null> {
    const row = await postgresClient.queryOne<BookmarkRow>('SELECT * FROM browser_bookmarks WHERE id = $1', [id]);

    return row ? this.mapRow(row) : null;
  }

  static async findByUrl(url: string): Promise<BookmarkRecord[]> {
    const rows = await postgresClient.query<BookmarkRow>(
      `SELECT * FROM browser_bookmarks WHERE kind = 'bookmark' AND url = $1 ORDER BY created_at`,
      [normalizeBookmarkUrl(url)],
    );

    return rows.map(row => this.mapRow(row));
  }

  /** Create a root folder with a stable id, or return the existing folder. */
  static async ensureFolder(id: string, title: string): Promise<EnsureFolderResult> {
    const cleanId = String(id || '').trim();
    if (!cleanId) throw new Error('Folder id is required');
    const rows = await postgresClient.query<BookmarkRow>(
      `INSERT INTO browser_bookmarks (id, parent_id, kind, title, url, favicon, position)
       VALUES ($1, NULL, 'folder', $2, NULL, NULL,
               (SELECT COALESCE(MAX(position), 0) + 1 FROM browser_bookmarks WHERE parent_id IS NULL))
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [cleanId, cleanTitle(title, 'New folder')],
    );
    if (rows[0]) return { record: this.mapRow(rows[0]), created: true };

    const existing = await this.get(cleanId);
    if (existing?.kind !== 'folder') throw new Error(`Bookmark id ${ cleanId } is not a folder`);

    return { record: existing, created: false };
  }

  static async create(input: CreateBookmarkInput): Promise<BookmarkRecord> {
    const kind: BookmarkKind = input.kind === 'folder' ? 'folder' : 'bookmark';
    if (input.pinned !== undefined && typeof input.pinned !== 'boolean') {
      throw new Error('pinned must be a boolean.');
    }
    const pinned = input.pinned === true;
    const explicitPinnedPosition = this.validatePinnedPosition(input.pinnedPosition);

    if (kind === 'folder' && (pinned || explicitPinnedPosition !== null)) {
      throw new Error('Folders cannot be pinned to the start page.');
    }
    if (!pinned && explicitPinnedPosition !== null) {
      throw new Error('pinnedPosition requires pinned to be true.');
    }

    const url = kind === 'bookmark' ? normalizeBookmarkUrl(input.url) : null;
    const title = cleanTitle(input.title, kind === 'folder' ? 'New folder' : (url ? defaultBookmarkTitle(url) : ''));
    const parentId = input.parentId || null;

    if (parentId) await this.assertFolder(parentId);

    const rows = pinned && explicitPinnedPosition === null
      ? await postgresClient.query<BookmarkRow>(
        `INSERT INTO browser_bookmarks (id, parent_id, kind, title, url, favicon, position, pinned, pinned_position)
         VALUES ($1, $2, $3, $4, $5, $6,
                 (SELECT COALESCE(MAX(position), 0) + 1 FROM browser_bookmarks WHERE parent_id IS NOT DISTINCT FROM $2),
                 TRUE,
                 (SELECT COALESCE(MAX(pinned_position), 0) + 1 FROM browser_bookmarks WHERE pinned = TRUE))
         RETURNING *`,
        [newId(), parentId, kind, title, url, kind === 'bookmark' ? cleanFavicon(input.favicon) : null],
      )
      : await postgresClient.query<BookmarkRow>(
        `INSERT INTO browser_bookmarks (id, parent_id, kind, title, url, favicon, position, pinned, pinned_position)
         VALUES ($1, $2, $3, $4, $5, $6,
                 (SELECT COALESCE(MAX(position), 0) + 1 FROM browser_bookmarks WHERE parent_id IS NOT DISTINCT FROM $2),
                 $7, $8)
         RETURNING *`,
        [newId(), parentId, kind, title, url, kind === 'bookmark' ? cleanFavicon(input.favicon) : null, pinned, pinned ? explicitPinnedPosition : null],
      );

    return this.mapRow(rows[0]);
  }

  static async update(id: string, input: UpdateBookmarkInput): Promise<BookmarkRecord | null> {
    const existing = await this.get(id);
    if (!existing) return null;

    if (input.pinned !== undefined && typeof input.pinned !== 'boolean') {
      throw new Error('pinned must be a boolean.');
    }
    const hasPinnedPosition = input.pinnedPosition !== undefined;
    const explicitPinnedPosition = hasPinnedPosition ? this.validatePinnedPosition(input.pinnedPosition) : undefined;

    if (existing.kind === 'folder' && (input.pinned === true || (explicitPinnedPosition !== undefined && explicitPinnedPosition !== null))) {
      throw new Error('Folders cannot be pinned to the start page.');
    }
    if (input.pinned === false && explicitPinnedPosition !== undefined && explicitPinnedPosition !== null) {
      throw new Error('pinnedPosition requires pinned to be true.');
    }
    if (input.pinned === undefined && explicitPinnedPosition !== undefined && explicitPinnedPosition !== null && !existing.pinned) {
      throw new Error('pinnedPosition requires pinned to be true.');
    }

    const title = input.title === undefined ? existing.title : cleanTitle(input.title, existing.title);
    const url = existing.kind === 'bookmark' && input.url !== undefined ? normalizeBookmarkUrl(input.url) : existing.url;
    const favicon = input.favicon === undefined ? existing.favicon : cleanFavicon(input.favicon);
    const nextPinned = existing.kind === 'folder'
      ? false
      : (input.pinned === undefined ? existing.pinned : input.pinned);

    const assignNextPosition = nextPinned
      && !existing.pinned
      && (explicitPinnedPosition === undefined || explicitPinnedPosition === null);

    const row = assignNextPosition
      ? await postgresClient.queryOne<BookmarkRow>(
        `UPDATE browser_bookmarks
            SET title = $2,
                url = $3,
                favicon = $4,
                pinned = TRUE,
                pinned_position = (SELECT COALESCE(MAX(pinned_position), 0) + 1 FROM browser_bookmarks WHERE pinned = TRUE),
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [id, title, url, favicon],
      )
      : await postgresClient.queryOne<BookmarkRow>(
        `UPDATE browser_bookmarks
            SET title = $2,
                url = $3,
                favicon = $4,
                pinned = $5,
                pinned_position = $6,
                updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [
          id,
          title,
          url,
          favicon,
          nextPinned,
          nextPinned ? (explicitPinnedPosition !== undefined ? explicitPinnedPosition : existing.pinnedPosition) : null,
        ],
      );

    return row ? this.mapRow(row) : null;
  }

  /**
   * Atomically renumber pinned bookmarks 1..N in the given order. Any
   * concurrently pinned rows omitted from `ids` are appended in their existing
   * `(pinned_position NULLS LAST, created_at)` order so pins are never lost.
   */
  static async reorderPinned(ids: string[]): Promise<void> {
    if (!Array.isArray(ids)) {
      throw new Error('Pinned bookmark ids must be an array.');
    }

    const seen = new Set<string>();
    const requestedIds: string[] = [];
    for (const rawId of ids) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        throw new Error('Every pinned bookmark id must be a non-empty string.');
      }
      if (seen.has(rawId)) {
        throw new Error(`Duplicate pinned bookmark id: ${ rawId }`);
      }
      seen.add(rawId);
      requestedIds.push(rawId);
    }

    await postgresClient.transaction(async(client) => {
      const { rows } = await client.query<{ id: string; kind: BookmarkKind; pinned: boolean }>(
        `SELECT id, kind, pinned
           FROM browser_bookmarks
          WHERE pinned = TRUE
          ORDER BY pinned_position ASC NULLS LAST, created_at ASC
            FOR UPDATE`,
      );

      const pinnedSet = new Set<string>();
      const existingOrder: string[] = [];
      for (const row of rows) {
        if (row.kind === 'bookmark' && row.pinned) {
          pinnedSet.add(row.id);
          existingOrder.push(row.id);
        }
      }

      for (const id of requestedIds) {
        if (!pinnedSet.has(id)) {
          throw new Error(`Bookmark "${ id }" is not a pinned bookmark.`);
        }
      }

      const orderedIds = [
        ...requestedIds,
        ...existingOrder.filter(id => !seen.has(id)),
      ];

      if (orderedIds.length === 0) return;

      await client.query(
        `UPDATE browser_bookmarks b
            SET pinned_position = v.pos,
                updated_at = NOW()
           FROM unnest($1::text[]) WITH ORDINALITY AS v(id, pos)
          WHERE b.id = v.id
            AND b.kind = 'bookmark'
            AND b.pinned = TRUE`,
        [orderedIds],
      );
    });
  }

  /** Deletes a bookmark, or a folder together with everything inside it. */
  static async remove(id: string): Promise<boolean> {
    const rows = await postgresClient.query<{ id: string }>('DELETE FROM browser_bookmarks WHERE id = $1 RETURNING id', [id]);

    return rows.length > 0;
  }

  /**
   * Move `id` into `parentId` (null = top level) at sibling `index`, then
   * renumber that sibling list so positions stay dense.
   */
  static async move(id: string, parentId: string | null, index: number): Promise<void> {
    const item = await this.get(id);
    if (!item) throw new Error('Bookmark not found');
    const target = parentId || null;

    if (target) {
      await this.assertFolder(target);
      // A folder may not be dropped into itself or one of its descendants.
      const cycle = await postgresClient.queryOne<{ hit: boolean }>(
        `WITH RECURSIVE ancestors AS (
           SELECT id, parent_id FROM browser_bookmarks WHERE id = $1
           UNION ALL
           SELECT b.id, b.parent_id FROM browser_bookmarks b JOIN ancestors a ON b.id = a.parent_id
         )
         SELECT TRUE AS hit FROM ancestors WHERE id = $2 LIMIT 1`,
        [target, id],
      );
      if (cycle?.hit) throw new Error('Cannot move a folder into itself');
    }

    const siblings = (await postgresClient.query<{ id: string }>(
      `SELECT id FROM browser_bookmarks
        WHERE parent_id IS NOT DISTINCT FROM $1 AND id <> $2
        ORDER BY position, created_at`,
      [target, id],
    )).map(r => r.id);
    const at = Math.max(0, Math.min(Number.isFinite(index) ? Math.floor(index) : siblings.length, siblings.length));
    siblings.splice(at, 0, id);

    await postgresClient.query(
      `UPDATE browser_bookmarks b
          SET parent_id = $1,
              position = v.pos,
              updated_at = CASE WHEN b.id = $2 THEN NOW() ELSE b.updated_at END
         FROM unnest($3::text[]) WITH ORDINALITY AS v(id, pos)
        WHERE b.id = v.id`,
      [target, id, siblings],
    );
  }

  private static async assertFolder(id: string): Promise<void> {
    const parent = await this.get(id);
    if (parent?.kind !== 'folder') throw new Error('Parent folder not found');
  }
}
