// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type InputSchemaDef, type ToolMetadata, type ToolResponse } from '../base';

import { SupportReferralService } from '@pkg/main/support/SupportReferralService';
import type { SupportSubmissionSource } from '@pkg/main/support/SupportFeedbackService';

export type SupportReferralPort = Pick<SupportReferralService, 'sendReferral'>;

/**
 * Desktop-local CLI/agent tool for sending a Sulla Cloud referral email.
 */
export class SupportSendReferralWorker extends BaseTool {
  name = 'support_send_referral';
  description = 'Send a Sulla Desktop referral invitation email to one recipient via Sulla Cloud. Irreversible external email; requires Sulla Cloud sign-in.';
  metadata: ToolMetadata = {
    category:       'support',
    operationTypes: ['execute'],
  };
  schemaDef: InputSchemaDef = {
    recipientName: {
      type:        'string',
      description: 'Recipient name (1-120 characters).',
    },
    recipientEmail: {
      type:        'string',
      description: 'Recipient email address.',
    },
    note: {
      type:        'string',
      optional:    true,
      description: 'Optional personal note to include in the referral email (max 1,000 characters).',
    },
    referrerName: {
      type:        'string',
      optional:    true,
      description: 'Optional referrer display name override (max 120 characters).',
    },
    source: {
      type:        'enum',
      enum:        ['cli', 'agent'],
      optional:    true,
      description: 'Submission origin (defaults to cli).',
    },
  };

  constructor(
    private readonly referralService: SupportReferralPort = new SupportReferralService(),
  ) {
    super();
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    const source: SupportSubmissionSource = input.source === 'agent' ? 'agent' : 'cli';

    const { referral, remainingToday } = await this.referralService.sendReferral({
      recipientName:  String(input.recipientName ?? ''),
      recipientEmail: String(input.recipientEmail ?? ''),
      note:           typeof input.note === 'string' ? input.note : undefined,
      referrerName:   typeof input.referrerName === 'string' ? input.referrerName : undefined,
      source,
    });

    return {
      successBoolean: true,
      responseString: JSON.stringify({
        id:             referral.id,
        recipientEmail: referral.recipientEmail,
        referralCode:   referral.referralCode,
        referralUrl:    referral.referralUrl,
        status:         referral.status,
        sentAt:         referral.sentAt,
        remainingToday,
      }),
    };
  }
}
