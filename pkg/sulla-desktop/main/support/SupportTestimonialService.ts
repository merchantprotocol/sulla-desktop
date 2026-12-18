// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app } from 'electron';

import { supportJson } from '@pkg/main/support/supportCloud';

import type {
  SupportCloudJsonFn,
  SupportCloudRequestFn,
  SupportSubmissionSource,
} from './SupportFeedbackService';

export interface SupportTestimonialServiceDeps {
  cloudRequest?:  SupportCloudRequestFn;
  cloudJson?:     SupportCloudJsonFn;
  getAppVersion?: () => string | undefined;
}

export interface SubmitTestimonialInput {
  quote:           string;
  rating?:         number;
  displayName?:    string;
  roleOrCompany?:  string;
  allowPublicUse?: boolean;
  source?:         SupportSubmissionSource;
  appVersion?:     string;
}

export interface SupportTestimonial {
  id:             string;
  quote:          string;
  rating:         number | null;
  displayName:    string | null;
  roleOrCompany:  string | null;
  allowPublicUse: boolean;
  status:         string;
  createdAt:      string;
}

export interface SubmitTestimonialResult {
  testimonial: SupportTestimonial;
}

export interface ListTestimonialsResult {
  testimonials: SupportTestimonial[];
}

export class SupportTestimonialError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'SupportTestimonialError';
  }
}

const MIN_QUOTE_LENGTH = 10;
const MAX_QUOTE_LENGTH = 4_000;
const MIN_RATING = 1;
const MAX_RATING = 5;
const MAX_DISPLAY_NAME_LENGTH = 120;
const MAX_ROLE_OR_COMPANY_LENGTH = 160;
const MAX_APP_VERSION_LENGTH = 64;
const ALLOWED_SOURCES: readonly SupportSubmissionSource[] = ['desktop_ui', 'cli', 'agent'];

/**
 * Shared OOP service for submitting and listing Sulla Cloud user testimonials.
 */
export class SupportTestimonialService {
  private readonly cloudJsonFn: SupportCloudJsonFn;
  private readonly getAppVersionFn: () => string | undefined;

  constructor(deps: SupportTestimonialServiceDeps = {}) {
    this.cloudJsonFn = deps.cloudJson ?? (
      deps.cloudRequest ? this.createJsonClient(deps.cloudRequest) : supportJson
    );
    this.getAppVersionFn = deps.getAppVersion ?? (() => {
      try {
        return typeof app?.getVersion === 'function' ? app.getVersion() : undefined;
      } catch {
        return undefined;
      }
    });
  }

  async submit(input: SubmitTestimonialInput): Promise<SubmitTestimonialResult> {
    const quote = this.validateQuote(input?.quote);
    const rating = this.validateRating(input?.rating);
    const displayName = this.validateOptionalText(input?.displayName, 'displayName', MAX_DISPLAY_NAME_LENGTH);
    const roleOrCompany = this.validateOptionalText(input?.roleOrCompany, 'roleOrCompany', MAX_ROLE_OR_COMPANY_LENGTH);
    const allowPublicUse = this.validateAllowPublicUse(input?.allowPublicUse);
    const source = this.validateSource(input?.source);
    const appVersion = this.resolveAppVersion(input?.appVersion);

    const requestBody: Record<string, unknown> = {
      quote,
      allowPublicUse,
      source,
    };
    if (rating !== undefined) requestBody.rating = rating;
    if (displayName !== undefined) requestBody.displayName = displayName;
    if (roleOrCompany !== undefined) requestBody.roleOrCompany = roleOrCompany;
    if (appVersion !== undefined) requestBody.appVersion = appVersion;

    let payload: any;
    try {
      payload = await this.cloudJsonFn('POST', '/support/testimonials', requestBody);
    } catch (error) {
      throw this.translateCloudError(error);
    }

    const raw = payload?.testimonial ?? payload;
    return {
      testimonial: this.normalizeTestimonial(raw, {
        quote,
        rating:         rating ?? null,
        displayName:    displayName ?? null,
        roleOrCompany:  roleOrCompany ?? null,
        allowPublicUse,
      }),
    };
  }

  async list(): Promise<ListTestimonialsResult> {
    let payload: any;
    try {
      payload = await this.cloudJsonFn('GET', '/support/testimonials');
    } catch (error) {
      throw this.translateCloudError(error);
    }

    const rawList = Array.isArray(payload?.testimonials) ? payload.testimonials : [];
    return {
      testimonials: rawList.map((item: unknown) => this.normalizeTestimonial(item)),
    };
  }

  private validateQuote(input: unknown): string {
    if (typeof input !== 'string') {
      throw new SupportTestimonialError('Testimonial quote is required.', 400, 'invalid_quote');
    }
    const trimmed = input.trim();
    if (trimmed.length < MIN_QUOTE_LENGTH || trimmed.length > MAX_QUOTE_LENGTH) {
      throw new SupportTestimonialError(
        `Testimonial quote must be between ${ MIN_QUOTE_LENGTH } and ${ MAX_QUOTE_LENGTH } characters.`,
        400,
        'invalid_quote',
      );
    }
    return trimmed;
  }

  private validateRating(input: unknown): number | undefined {
    if (input === undefined || input === null) return undefined;
    if (typeof input !== 'number' || !Number.isInteger(input) || input < MIN_RATING || input > MAX_RATING) {
      throw new SupportTestimonialError(
        `Rating must be an integer between ${ MIN_RATING } and ${ MAX_RATING }.`,
        400,
        'invalid_rating',
      );
    }
    return input;
  }

  private validateOptionalText(input: unknown, field: string, maxLength: number): string | undefined {
    if (input === undefined || input === null) return undefined;
    if (typeof input !== 'string') {
      throw new SupportTestimonialError(`${ field } must be a string.`, 400, `invalid_${ field }`);
    }
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLength) {
      throw new SupportTestimonialError(
        `${ field } must be at most ${ maxLength } characters.`,
        400,
        `invalid_${ field }`,
      );
    }
    return trimmed;
  }

  private validateAllowPublicUse(input: unknown): boolean {
    if (input === undefined || input === null) return true;
    if (typeof input !== 'boolean') {
      throw new SupportTestimonialError('allowPublicUse must be a boolean.', 400, 'invalid_allow_public_use');
    }
    return input;
  }

  private validateSource(input: unknown): SupportSubmissionSource {
    if (input === undefined || input === null) return 'desktop_ui';
    if (typeof input !== 'string' || !(ALLOWED_SOURCES as readonly string[]).includes(input)) {
      throw new SupportTestimonialError(
        `Testimonial source must be one of: ${ ALLOWED_SOURCES.join(', ') }.`,
        400,
        'invalid_source',
      );
    }
    return input as SupportSubmissionSource;
  }

  private resolveAppVersion(input: unknown): string | undefined {
    if (input !== undefined && input !== null) {
      return this.validateOptionalText(input, 'appVersion', MAX_APP_VERSION_LENGTH);
    }
    const detected = this.getAppVersionFn();
    if (typeof detected !== 'string') return undefined;
    const trimmed = detected.trim();
    return trimmed ? trimmed.slice(0, MAX_APP_VERSION_LENGTH) : undefined;
  }

  private normalizeTestimonial(
    raw: any,
    defaults: Partial<Pick<SupportTestimonial, 'quote' | 'rating' | 'displayName' | 'roleOrCompany' | 'allowPublicUse'>> = {},
  ): SupportTestimonial {
    const allowPublicUse = typeof raw?.allowPublicUse === 'boolean'
      ? raw.allowPublicUse
      : typeof raw?.allow_public_use === 'boolean'
        ? raw.allow_public_use
        : (defaults.allowPublicUse ?? true);
    const ratingValue = raw?.rating !== undefined ? raw.rating : defaults.rating;
    const displayNameValue = raw?.displayName ?? raw?.display_name ?? defaults.displayName ?? null;
    const roleOrCompanyValue = raw?.roleOrCompany ?? raw?.role_or_company ?? defaults.roleOrCompany ?? null;

    return {
      id:             String(raw?.id ?? ''),
      quote:          typeof raw?.quote === 'string' ? raw.quote : (defaults.quote ?? ''),
      rating:         typeof ratingValue === 'number' && Number.isFinite(ratingValue) ? ratingValue : null,
      displayName:    typeof displayNameValue === 'string' ? displayNameValue : null,
      roleOrCompany:  typeof roleOrCompanyValue === 'string' ? roleOrCompanyValue : null,
      allowPublicUse,
      status:         typeof raw?.status === 'string' && raw.status.trim() ? raw.status : 'pending',
      createdAt:      typeof raw?.createdAt === 'string'
        ? raw.createdAt
        : typeof raw?.created_at === 'string'
          ? raw.created_at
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
        throw new SupportTestimonialError(message, response.status, code);
      }
      return payload;
    };
  }

  private translateCloudError(error: unknown): SupportTestimonialError {
    const err = error as { message?: string; status?: number; code?: string };
    const status = typeof err?.status === 'number' ? err.status : undefined;
    const code = typeof err?.code === 'string' ? err.code : undefined;
    const rawMessage = error instanceof Error ? error.message : String(error);

    if (code === 'guest_support_scope' || (status === 403 && rawMessage.includes('guest_support_scope'))) {
      return new SupportTestimonialError(
        'Sulla Cloud sign-in is required for testimonials. Sign in to your Sulla Cloud account instead of guest support.',
        403,
        'guest_support_scope',
      );
    }
    if (status === 401) {
      return new SupportTestimonialError(
        'Sulla Cloud sign-in is required for testimonials.',
        401,
        code ?? 'unauthorized',
      );
    }
    if (error instanceof SupportTestimonialError) return error;
    return new SupportTestimonialError(rawMessage || 'Support testimonial request failed.', status, code);
  }
}
