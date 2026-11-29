// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { PublishApprovalView, UseCaseKind } from '@pkg/shared/publishApproval';

export interface PublishApprovalCopy {
  itemName: string;
  fileName: string;
  kindLabel: string;
  fromLabel: string | null;
  toLabel: string;
  requesterId: string;
  requesterInitials: string;
  reason: string;
  /** "Makes <b>v3.0</b> the version every agent uses…": text around the bold version, then a quieter follow-up. */
  doesBefore: string;
  doesAfter: string;
  doesTail: string;
}

const KIND_LABEL: Record<UseCaseKind, string> = { agent: 'Agent', skill: 'Skill', workflow: 'Workflow', function: 'Function', recipe: 'Recipe' };

/** Plain-words copy for the card. Tolerates older records that miss the enriched payload fields. */
export class PublishApprovalPresenter {
  constructor(
    private readonly humanName: () => string = () => '',
    private readonly timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }),
    private readonly dateTimeFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
  ) {}

  copy(view: PublishApprovalView, record?: Pick<DecisionRecord, 'title'>): PublishApprovalCopy {
    const title = /^Activate (agent|skill|workflow|function|recipe) '([^']+)' v([^?]+)\?$/.exec(record?.title ?? '');
    const pathMatch = /(?:^|\/)Use Cases\/(agents|skills|workflows|functions|recipes)\/([^/]+)/.exec(view.path);
    const fileName = view.path ? view.path.split('/').filter(Boolean).pop() ?? '' : '';
    const itemName = view.itemName || pathMatch?.[2] || title?.[2] || fileName || 'Draft';
    const kind = view.itemKind ?? (pathMatch ? pathMatch[1].slice(0, -1) as UseCaseKind : title?.[1] as UseCaseKind | undefined) ?? null;
    const kindLabel = kind ? KIND_LABEL[kind] : 'Use Case';
    const toLabel = view.draftVersionLabel && view.draftVersionLabel !== 'draft' ? view.draftVersionLabel : title ? `v${ title[3] }` : 'draft';
    const fromLabel = view.publishedVersionId ? view.publishedVersionLabel || 'published' : null;
    const requesterId = view.requestedBy?.id || view.requestedBy?.label || 'an agent';
    const reason = view.reason?.trim() || 'No reason was given.';
    const doesAfter = fromLabel
      ? ' the version every agent uses, starting with their next run.'
      : ` live, so any agent can use this ${ kindLabel.toLowerCase() } from its next run.`;
    const doesTail = fromLabel
      ? `${ fromLabel } stays in the file history, so you can restore it from Files.`
      : `Until then only ${ requesterId } can see it.`;
    return {
      itemName, fileName, kindLabel, fromLabel, toLabel, requesterId,
      requesterInitials: requesterId.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?',
      reason, doesBefore: 'Makes ', doesAfter, doesTail,
    };
  }

  time(at: number | null | undefined, now = Date.now()): string {
    if (!at || !Number.isFinite(at)) return '';
    const date = new Date(at);
    const today = new Date(now);
    const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
    return sameDay ? this.timeFormat.format(date) : this.dateTimeFormat.format(date);
  }

  settledByName(view: PublishApprovalView): string {
    const by = view.settledBy && view.settledBy !== 'human' ? view.settledBy : '';
    return by || this.humanName().trim() || 'you';
  }
}
