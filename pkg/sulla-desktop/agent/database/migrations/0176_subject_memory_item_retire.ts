// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Soft retire for subject memory. A retired item keeps its row, text and
 * history; it only stops being current. current_items() feeds every agent
 * recall path, so it now also skips retired rows (even if a later seed or sync
 * write clears superseded_ts). Skills retire through a newer 'retired' version.
 * Audit: retired_by/retired_reason on a retired item; changed_by/change_reason
 * on a row written by an edit or replacement (its ts/version_ts is the when).
 */
const currentItems = (retiredFilter: string) => String.raw`
CREATE OR REPLACE FUNCTION subject_memory.current_items(asof bigint DEFAULT (extract(epoch from now())*1000)::bigint)
RETURNS TABLE(id text,kind text,ptype text,text text,why text,scope text[],origin text,ts bigint,always_on boolean,skill_slug text,evidence int,confirmed boolean,supersedes text)
LANGUAGE sql STABLE AS $$ SELECT i.id,i.kind,i.ptype,i.text,i.why,i.scope,i.origin,i.ts,i.always_on,i.skill_slug,count(e.episode_id)::int,(i.origin<>'model_inferred' OR count(e.episode_id)>=2),i.supersedes FROM subject_memory.items i LEFT JOIN subject_memory.evidence e ON e.item_id=i.id LEFT JOIN subject_memory.episodes ep ON ep.id=e.episode_id AND ep.ts<=asof WHERE i.ts<=asof AND (i.superseded_ts IS NULL OR i.superseded_ts>asof)${ retiredFilter } GROUP BY i.id $$;
`;

export const up = String.raw`
ALTER TABLE subject_memory.items
  ADD COLUMN IF NOT EXISTS retired_ts bigint NULL,
  ADD COLUMN IF NOT EXISTS retired_reason text NULL,
  ADD COLUMN IF NOT EXISTS retired_by text NULL,
  ADD COLUMN IF NOT EXISTS changed_by text NULL,
  ADD COLUMN IF NOT EXISTS change_reason text NULL;
ALTER TABLE subject_memory.skills
  ADD COLUMN IF NOT EXISTS changed_by text NULL,
  ADD COLUMN IF NOT EXISTS change_reason text NULL;
${ currentItems(' AND (i.retired_ts IS NULL OR i.retired_ts>asof)') }`;

// Keeps the columns so no retire reason is lost; retired rows stay hidden through superseded_ts.
export const down = currentItems('');
