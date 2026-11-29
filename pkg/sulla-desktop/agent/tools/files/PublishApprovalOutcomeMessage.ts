// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

export interface HumanNameReader {
  name(): Promise<string>;
}

/** Words a publish decision for the agent that asked, naming the human who decided. */
export class PublishApprovalOutcomeMessage {
  private static readonly UNNAMED_HUMAN = 'The human';

  constructor(private readonly human: HumanNameReader) {}

  async for(record: DecisionRecord): Promise<string> {
    const subject = `"${ record.title.replace(/\?+\s*$/, '') }" (decision ${ record.id })`;
    const outcome = record.payload?.publishApprovalStatus;
    if (record.status === 'expired') {
      return `[Human decision] The request to publish ${ subject } expired: request a fresh publish if still needed.`;
    }
    if (outcome === 'superseded') {
      const replacement = record.payload?.supersededBy as { versionLabel?: unknown } | undefined;
      const label = typeof replacement?.versionLabel === 'string' ? ` (${ replacement.versionLabel })` : '';
      return `[Human decision] Publishing ${ subject } was replaced by a newer draft${ label }; the older draft can no longer be approved.`;
    }
    const human = await this.decider();
    if (record.status === 'approved' && outcome === 'failed') {
      return `[Human decision] ${ human } approved publishing ${ subject }, but Files could not publish it: ${ record.error ?? 'publication was not confirmed' }`;
    }
    if (record.status === 'approved' && outcome === 'published') {
      return `[Human decision] ${ human } approved and published ${ subject }.`;
    }
    if (record.status === 'approved') {
      return `[Human decision] ${ human } approved publishing ${ subject }.`;
    }
    const note = typeof record.note === 'string' && record.note.trim() ? ` Note: ${ record.note.trim() }` : '';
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
