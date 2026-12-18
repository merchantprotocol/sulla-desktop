// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { supportJson } from '@pkg/main/support/supportCloud';

import type {
  SupportCloudJsonFn,
  SupportCloudRequestFn,
  SupportSubmissionSource,
} from './SupportFeedbackService';

export interface SupportReferralServiceDeps {
  cloudRequest?: SupportCloudRequestFn;
  cloudJson?:    SupportCloudJsonFn;
}

export interface SupportReferralRecord {
  id:             string;
  recipientName:  string;
  recipientEmail: string;
  referralCode:   string;
  referralUrl:    string;
  status:         string;
  sentAt:         string;
}

export interface SupportReferralProfile {
  userId:         string;
  referrerName:   string;
  referrerEmail:  string;
  referralCode:   string;
  referralUrl:    string;
  remainingToday: number;
  referrals:      SupportReferralRecord[];
}

export interface SendReferralInput {
  recipientName:  string;
  recipientEmail: string;
  note?:          string;
  referrerName?:  string;
  source?:        SupportSubmissionSource;
}

export interface SendReferralResult {
  referral:       SupportReferralRecord;
  remainingToday: number;
}

export class SupportReferralError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'SupportReferralError';
  }
}

const MAX_NAME_LENGTH = 120;
const MAX_EMAIL_LENGTH = 254;
const MAX_NOTE_LENGTH = 1_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_SOURCES: readonly SupportSubmissionSource[] = ['desktop_ui', 'cli', 'agent'];

/**
 * Shared OOP service for reading a user's referral profile and sending
 * Sulla Cloud referrals.
 */
export class SupportReferralService {
  private readonly cloudJsonFn: SupportCloudJsonFn;

  constructor(deps: SupportReferralServiceDeps = {}) {
    this.cloudJsonFn = deps.cloudJson ?? (
      deps.cloudRequest ? this.createJsonClient(deps.cloudRequest) : supportJson
    );
  }

  async getProfile(): Promise<SupportReferralProfile> {
    let payload: any;
    try {
      payload = await this.cloudJsonFn('GET', '/support/referral-profile');
    } catch (error) {
      throw this.translateCloudError(error);
    }

    const referrals = Array.isArray(payload?.referrals)
      ? payload.referrals.map((item: unknown) => this.normalizeReferral(item))
      : [];

    return {
      userId:         String(payload?.userId ?? payload?.user_id ?? ''),
      referrerName:   String(payload?.referrerName ?? payload?.referrer_name ?? ''),
      referrerEmail:  String(payload?.referrerEmail ?? payload?.referrer_email ?? ''),
      referralCode:   String(payload?.referralCode ?? payload?.referral_code ?? ''),
      referralUrl:    String(payload?.referralUrl ?? payload?.referral_url ?? ''),
      remainingToday: this.normalizeRemaining(payload?.remainingToday ?? payload?.remaining_today),
      referrals,
    };
  }

  async sendReferral(input: SendReferralInput): Promise<SendReferralResult> {
    const recipientName = this.validateRequiredText(input?.recipientName, 'recipientName', MAX_NAME_LENGTH);
    const recipientEmail = this.validateEmail(input?.recipientEmail);
    const note = this.validateOptionalText(input?.note, 'note', MAX_NOTE_LENGTH);
    const referrerName = this.validateOptionalText(input?.referrerName, 'referrerName', MAX_NAME_LENGTH);
    const source = this.validateSource(input?.source);

    const requestBody: Record<string, unknown> = {
      recipientName,
      recipientEmail,
      source,
    };
    if (note !== undefined) requestBody.note = note;
    if (referrerName !== undefined) requestBody.referrerName = referrerName;

    let payload: any;
    try {
      payload = await this.cloudJsonFn('POST', '/support/referrals', requestBody);
    } catch (error) {
      throw this.translateCloudError(error);
    }

    const rawReferral = payload?.referral ?? payload;
    return {
      referral:       this.normalizeReferral(rawReferral, { recipientName, recipientEmail }),
      remainingToday: this.normalizeRemaining(payload?.remainingToday ?? payload?.remaining_today),
    };
  }

  private validateRequiredText(input: unknown, field: string, maxLength: number): string {
    if (typeof input !== 'string') {
      throw new SupportReferralError(`${ field } is required.`, 400, `invalid_${ field }`);
    }
    const trimmed = input.trim();
    if (trimmed.length < 1 || trimmed.length > maxLength) {
      throw new SupportReferralError(
        `${ field } must be between 1 and ${ maxLength } characters.`,
        400,
        `invalid_${ field }`,
      );
    }
    return trimmed;
  }

  private validateOptionalText(input: unknown, field: string, maxLength: number): string | undefined {
    if (input === undefined || input === null) return undefined;
    if (typeof input !== 'string') {
      throw new SupportReferralError(`${ field } must be a string.`, 400, `invalid_${ field }`);
    }
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLength) {
      throw new SupportReferralError(
        `${ field } must be at most ${ maxLength } characters.`,
        400,
        `invalid_${ field }`,
      );
    }
    return trimmed;
  }

  private validateEmail(input: unknown): string {
    if (typeof input !== 'string') {
      throw new SupportReferralError('recipientEmail is required.', 400, 'invalid_recipient_email');
    }
    const normalized = input.trim().toLowerCase();
    if (!normalized || normalized.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(normalized)) {
      throw new SupportReferralError('recipientEmail must be a valid email address.', 400, 'invalid_recipient_email');
    }
    return normalized;
  }

  private validateSource(input: unknown): SupportSubmissionSource {
    if (input === undefined || input === null) return 'desktop_ui';
    if (typeof input !== 'string' || !(ALLOWED_SOURCES as readonly string[]).includes(input)) {
      throw new SupportReferralError(
        `Referral source must be one of: ${ ALLOWED_SOURCES.join(', ') }.`,
        400,
        'invalid_source',
      );
    }
    return input as SupportSubmissionSource;
  }

  private normalizeRemaining(value: unknown): number {
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
  }

  private normalizeReferral(
    raw: any,
    defaults: Partial<Pick<SupportReferralRecord, 'recipientName' | 'recipientEmail'>> = {},
  ): SupportReferralRecord {
    return {
      id:             String(raw?.id ?? ''),
      recipientName:  typeof raw?.recipientName === 'string'
        ? raw.recipientName
        : typeof raw?.recipient_name === 'string'
          ? raw.recipient_name
          : (defaults.recipientName ?? ''),
      recipientEmail: typeof raw?.recipientEmail === 'string'
        ? raw.recipientEmail
        : typeof raw?.recipient_email === 'string'
          ? raw.recipient_email
          : (defaults.recipientEmail ?? ''),
      referralCode:   String(raw?.referralCode ?? raw?.referral_code ?? ''),
      referralUrl:    String(raw?.referralUrl ?? raw?.referral_url ?? ''),
      status:         typeof raw?.status === 'string' && raw.status.trim() ? raw.status : 'sent',
      sentAt:         typeof raw?.sentAt === 'string'
        ? raw.sentAt
        : typeof raw?.sent_at === 'string'
          ? raw.sent_at
          : '',
    };
  }

  private createJsonClient(requestFn: SupportCloudRequestFn): SupportCloudJsonFn {
    return async(method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await requestFn(method, pathname, {
        headers: {
          ...headers,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({})) as any;
      if (!response.ok) {
        const code = typeof payload?.error === 'string' ? payload.error : undefined;
        const message = typeof payload?.message === 'string' && payload.message.trim()
          ? payload.message.trim()
          : (code || `Support returned ${ response.status }`);
        throw new SupportReferralError(message, response.status, code);
      }
      return payload;
    };
  }

  private translateCloudError(error: unknown): SupportReferralError {
    const err = error as { message?: string; status?: number; code?: string };
    const status = typeof err?.status === 'number' ? err.status : undefined;
    const code = typeof err?.code === 'string' ? err.code : undefined;
    const rawMessage = error instanceof Error ? error.message : String(error);

    if (code === 'guest_support_scope' || (status === 403 && rawMessage.includes('guest_support_scope'))) {
      return new SupportReferralError(
        'Sulla Cloud sign-in is required for referrals. Sign in to your Sulla Cloud account instead of guest support.',
        403,
        'guest_support_scope',
      );
    }
    if (code === 'self_referral_not_allowed' || (status === 400 && rawMessage.includes('self_referral_not_allowed'))) {
      return new SupportReferralError(
        'You cannot send a referral to your own email address.',
        400,
        'self_referral_not_allowed',
      );
    }
    if (code === 'duplicate_referral' || (status === 409 && rawMessage.includes('duplicate_referral'))) {
      return new SupportReferralError(
        'A referral has already been sent to this email address.',
        409,
        'duplicate_referral',
      );
    }
    if (status === 429 || code === 'rate_limited' || code === 'daily_referral_limit_reached') {
      return new SupportReferralError(
        'Daily referral limit reached. Please try again tomorrow.',
        429,
        code ?? 'rate_limited',
      );
    }
    if (code === 'email_delivery_failed' || (status === 502 && rawMessage.includes('email_delivery_failed'))) {
      return new SupportReferralError(
        'Referral email could not be delivered right now. Please try again later.',
        502,
        'email_delivery_failed',
      );
    }
    if (status === 401) {
      return new SupportReferralError(
        'Sulla Cloud sign-in is required for referrals.',
        401,
        code ?? 'unauthorized',
      );
    }
    if (error instanceof SupportReferralError) return error;
    return new SupportReferralError(rawMessage || 'Support referral request failed.', status, code);
  }
}
