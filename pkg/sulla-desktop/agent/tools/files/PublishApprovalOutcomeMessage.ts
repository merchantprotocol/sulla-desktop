// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import { PublishApprovalLabels } from './PublishApprovalLabels';

export interface HumanNameReader {
  name(): Promise<string>;
}

/** Words a publish decision for the agent that asked, naming the human who decided. */
export class PublishApprovalOutcomeMessage {
  private static readonly UNNAMED_HUMAN = 'The human';

  constructor(
    private readonly human: HumanNameReader,
    private readonly labels: PublishApprovalLabels = new PublishApprovalLabels(),
  ) {}

  async for(record: DecisionRecord): Promise<string> {
    // The title carries agent-written text; keep it to one short line.
    const subject = `"${ this.labels.title(record.title.replace(/\?+\s*$/, '')) }" (decision ${ record.id })`;
    const outcome = record.payload?.publishApprovalStatus;
    const told = record.payload?.outcomeDelivered as { state?: unknown } | undefined;
    if (record.status === 'expired') {
      return `[Human decision] The request to publish ${ subject } expired: request a fresh publish if still needed.`;
    }
    if (outcome === 'superseded') {
      const replacement = record.payload?.supersededBy as { decisionId?: unknown; versionLabel?: unknown } | undefined;
      if (replacement?.decisionId === '') {
        return `[Human decision] Publishing ${ subject } was replaced: a newer version was published in Files first, so this older draft was not published.`;
      }
      const version = this.labels.version(replacement?.versionLabel);
      const label = version ? ` (${ version })` : '';
      return `[Human decision] Publishing ${ subject } was replaced by a newer draft${ label }; the older draft can no longer be approved.`;
    }
    const human = await this.decider();
    if (record.status === 'approved' && outcome === 'failed') {
      return `[Human decision] ${ human } approved publishing ${ subject }, but Files could not publish it: ${ this.labels.message(record.error ?? 'publication was not confirmed') }`;
    }
    if (record.status === 'approved' && outcome === 'published' && told?.state === 'failed') {
      return `[Human decision] Update: ${ subject } is now published. Files confirmed it on retry, so the earlier publish failure no longer applies.`;
    }
    if (record.status === 'approved' && outcome === 'published') {
      return `[Human decision] ${ human } approved and published ${ subject }.`;
    }
    if (record.status === 'approved') {
      return `[Human decision] ${ human } approved publishing ${ subject }.`;
    }
    const note = typeof record.note === 'string' && record.note.trim() ? ` Note: ${ record.note }` : '';
    return `[Human decision] ${ human } declined publishing ${ subject }.${ note }`;
  }

  private async decider(): Promise<string> {
    try {
      return (await this.human.name()).trim() || PublishApprovalOutcomeMessage.UNNAMED_HUMAN;
    } catch {
      return PublishApprovalOutcomeMessage.UNNAMED_HUMAN;
    }
  }
}

/** Reads the name the human gave the app in its settings. */
export class SettingsHumanNameReader implements HumanNameReader {
  async name(): Promise<string> {
    const { SullaSettingsModel } = await import('../../database/models/SullaSettingsModel');
    return String(await SullaSettingsModel.get('primaryUserName', '') ?? '');
  }
}
