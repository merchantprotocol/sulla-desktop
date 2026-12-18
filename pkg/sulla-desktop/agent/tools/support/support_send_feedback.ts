// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type InputSchemaDef, type ToolMetadata, type ToolResponse } from '../base';

import {
  SupportFeedbackService,
  type SupportFeedbackCategory,
  type SupportSubmissionSource,
} from '@pkg/main/support/SupportFeedbackService';

export type SupportFeedbackPort = Pick<SupportFeedbackService, 'sendFeedback'>;

/**
 * Desktop-local CLI/agent tool for submitting product feedback to Sulla Cloud.
 */
export class SupportSendFeedbackWorker extends BaseTool {
  name = 'support_send_feedback';
  description = 'Send product feedback (bug, idea, praise, or other) to Sulla support with optional local file attachments. Diagnostic logs are never attached unless attachLogs is explicitly set to true.';
  metadata: ToolMetadata = {
    category:       'support',
    operationTypes: ['create'],
  };
  schemaDef: InputSchemaDef = {
    message: {
      type:        'string',
      description: 'Feedback message to send to Sulla support (1-10,000 characters).',
    },
    category: {
      type:        'enum',
      enum:        ['bug', 'idea', 'praise', 'other'],
      optional:    true,
      description: 'Feedback category: bug, idea, praise, or other.',
    },
    source: {
      type:        'enum',
      enum:        ['cli', 'agent'],
      optional:    true,
      description: 'Submission origin (defaults to cli).',
    },
    attachmentPaths: {
      type:        'array',
      items:       { type: 'string' },
      optional:    true,
      description: 'Optional local file paths to attach (up to 10 existing files, max 25 MB each).',
    },
    attachLogs: {
      type:        'boolean',
      optional:    true,
      default:     false,
      description: 'Attach redacted Sulla diagnostic logs. Defaults to false; logs are never attached silently.',
    },
  };

  constructor(
    private readonly feedbackService: SupportFeedbackPort = new SupportFeedbackService(),
  ) {
    super();
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    const source: SupportSubmissionSource = input.source === 'agent' ? 'agent' : 'cli';
    const attachmentPaths = Array.isArray(input.attachmentPaths)
      ? input.attachmentPaths.filter((item): item is string => typeof item === 'string')
      : undefined;

    const result = await this.feedbackService.sendFeedback({
      message:         String(input.message ?? ''),
      category:        input.category as SupportFeedbackCategory | undefined,
      source,
      attachmentPaths,
      attachLogs:      input.attachLogs === true,
    });

    return {
      successBoolean: true,
      responseString: JSON.stringify({
        id:               result.id,
        category:         result.category,
        source:           result.source,
        attachmentsCount: result.attachmentsCount,
        createdAt:        result.createdAt,
      }),
    };
  }
}
