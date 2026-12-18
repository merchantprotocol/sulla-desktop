// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type InputSchemaDef, type ToolMetadata, type ToolResponse } from '../base';

import { SupportTestimonialService } from '@pkg/main/support/SupportTestimonialService';
import type { SupportSubmissionSource } from '@pkg/main/support/SupportFeedbackService';

export type SupportTestimonialPort = Pick<SupportTestimonialService, 'submit'>;

/**
 * Desktop-local CLI/agent tool for submitting a Sulla Cloud user testimonial.
 */
export class SupportSubmitTestimonialWorker extends BaseTool {
  name = 'support_submit_testimonial';
  description = 'Submit a Sulla Desktop user testimonial to Sulla Cloud. Requires an active Sulla Cloud sign-in.';
  metadata: ToolMetadata = {
    category:       'support',
    operationTypes: ['create'],
  };
  schemaDef: InputSchemaDef = {
    quote: {
      type:        'string',
      description: 'Testimonial quote (10-4,000 characters).',
    },
    rating: {
      type:        'number',
      optional:    true,
      description: 'Optional star rating (integer 1-5).',
    },
    displayName: {
      type:        'string',
      optional:    true,
      description: 'Optional display name to show alongside the quote (max 120 characters).',
    },
    roleOrCompany: {
      type:        'string',
      optional:    true,
      description: 'Optional role or company name (max 160 characters).',
    },
    allowPublicUse: {
      type:        'boolean',
      optional:    true,
      default:     true,
      description: 'Whether Sulla may publish this testimonial publicly (default: true).',
    },
    source: {
      type:        'enum',
      enum:        ['cli', 'agent'],
      optional:    true,
      description: 'Submission origin (defaults to cli).',
    },
    appVersion: {
      type:        'string',
      optional:    true,
      description: 'Optional Sulla Desktop version override.',
    },
  };

  constructor(
    private readonly testimonialService: SupportTestimonialPort = new SupportTestimonialService(),
  ) {
    super();
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    const source: SupportSubmissionSource = input.source === 'agent' ? 'agent' : 'cli';

    const { testimonial } = await this.testimonialService.submit({
      quote:          String(input.quote ?? ''),
      rating:         typeof input.rating === 'number' ? input.rating : undefined,
      displayName:    typeof input.displayName === 'string' ? input.displayName : undefined,
      roleOrCompany:  typeof input.roleOrCompany === 'string' ? input.roleOrCompany : undefined,
      allowPublicUse: typeof input.allowPublicUse === 'boolean' ? input.allowPublicUse : undefined,
      source,
      appVersion:     typeof input.appVersion === 'string' ? input.appVersion : undefined,
    });

    return {
      successBoolean: true,
      responseString: JSON.stringify({
        id:             testimonial.id,
        status:         testimonial.status,
        allowPublicUse: testimonial.allowPublicUse,
        createdAt:      testimonial.createdAt,
      }),
    };
  }
}
