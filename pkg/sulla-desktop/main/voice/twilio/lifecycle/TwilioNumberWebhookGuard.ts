// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const DEFAULT_RESTORE_TIMEOUT_MS = 5_000;
const TRYCLOUDFLARE_DOMAIN_SUFFIX = '.trycloudflare.com';
const TRYCLOUDFLARE_HOST = 'trycloudflare.com';
const URL_IN_TEXT_PATTERN = /https?:\/\/[^\s'"<>]+/gi;
const ENCODED_URL_IN_TEXT_PATTERN = /https?%3a%2f%2f[^\s'"<>&,;]+/gi;
const VOICE_URL_PARAM_PATTERN = /\b(VoiceUrl|VoiceFallbackUrl|voice_url|voice_fallback_url)=([^\s&'"<>]+)/gi;
const TWILIO_VOICE_PATH_PATTERN = /\/twilio\/voice\/(?:inbound|outbound|stream)\//i;
const RAW_TWILIO_VOICE_PATH_TOKEN_PATTERN = /(\/twilio\/voice\/(?:inbound|outbound|stream)\/)(?!\[REDACTED\])([^\s/?#'"<>()[\]{},;]+)(?:\/([^\s/?#'"<>()[\]{},;]+))?/gi;
const ENCODED_TWILIO_VOICE_PATH_TOKEN_PATTERN = /(%2ftwilio%2fvoice%2f(?:inbound|outbound|stream)%2f)(?!\[REDACTED\])([^\s&'"<>()[\]{},;]+)/gi;
const SECRET_PARAM_PATTERN = /\b(token|secret|auth|key|signature|sig|password|bearer)=([^&\s'"]+)/gi;
const MIN_GENERIC_PATH_TOKEN_LEN = 8;
const MAX_SANITIZED_ERROR_LEN = 300;

export interface TwilioNumberApiAdapter {
  listNumbers(
    input: { accountId?: string; phoneNumber?: string },
    caller: unknown,
  ): Promise<unknown>;
  updateNumber(
    input: {
      accountId?:           string;
      phoneNumberSid:       string;
      voiceUrl?:            string;
      voiceMethod?:         'GET' | 'POST';
      voiceFallbackUrl?:    string;
      voiceFallbackMethod?: 'GET' | 'POST';
    },
    caller: unknown,
  ): Promise<unknown>;
}

export interface TwilioWebhookGuardLogger {
  info?:  (...args: unknown[]) => void;
  warn?:  (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface TwilioNumberWebhookGuardOptions {
  twilioApi:            TwilioNumberApiAdapter;
  createRestoreCaller?: (accountId: string | undefined, signal?: AbortSignal) => Promise<unknown>;
  canonicalForwardUrl?: string;
  restoreTimeoutMs?:    number;
  logger?:              TwilioWebhookGuardLogger;
}

export interface ResolvePhoneNumberSidInput {
  accountId?:      string;
  phoneNumberE164: string;
  caller:          unknown;
}

export interface ResolvedPhoneNumber {
  phoneNumberSid: string;
  accountSid:     string;
  phoneNumber:    string;
}

export interface ArmVoiceWebhookInput {
  accountId?:            string;
  phoneNumberSid:        string;
  liveInboundWebhookUrl: string;
  caller:                unknown;
}

export interface ArmVoiceWebhookResult {
  phoneNumberSid:        string;
  voiceFallbackVerified: boolean;
}

export interface RestoreToForwardUrlInput {
  accountId?:     string;
  phoneNumberSid: string;
  caller?:        unknown;
  reason?:        string;
  reuseCaller?:   boolean;
}

export interface RestoreToForwardUrlResult {
  restored: boolean;
  error?:   string;
}

/**
 * Guards a live Twilio phone number so its `voice_fallback_url` is always
 * verified against a canonical non-tunnel forward URL before `voiceUrl` is
 * pointed at a tunnel, and restores both webhooks with a fresh caller on exit.
 */
export class TwilioNumberWebhookGuard {
  public static readonly CANONICAL_FORWARD_TWIMLET_URL =
    'https://twimlets.com/forward?PhoneNumber=%2B12063564014&Timeout=30';

  private readonly twilioApi: TwilioNumberApiAdapter;
  private readonly createRestoreCaller?: (accountId: string | undefined, signal?: AbortSignal) => Promise<unknown>;
  private readonly canonicalForwardUrl: string;
  private readonly restoreTimeoutMs: number;
  private readonly logger: TwilioWebhookGuardLogger;

  constructor(options: TwilioNumberWebhookGuardOptions) {
    this.twilioApi = options.twilioApi;
    this.createRestoreCaller = options.createRestoreCaller;
    this.canonicalForwardUrl = TwilioNumberWebhookGuard.validateCanonicalForwardUrl(
      options.canonicalForwardUrl ?? TwilioNumberWebhookGuard.CANONICAL_FORWARD_TWIMLET_URL,
    );
    this.restoreTimeoutMs = TwilioNumberWebhookGuard.normalizePositiveMs(
      options.restoreTimeoutMs,
      DEFAULT_RESTORE_TIMEOUT_MS,
      'restoreTimeoutMs',
    );
    this.logger = options.logger ?? {};
  }

  getCanonicalForwardUrl(): string {
    return this.canonicalForwardUrl;
  }

  /**
   * Resolves the exact Twilio IncomingPhoneNumber SID (`PN...`) matching `phoneNumberE164`.
   * Throws if the number is missing or matches multiple records.
   */
  async resolvePhoneNumberSid(input: ResolvePhoneNumberSidInput): Promise<ResolvedPhoneNumber> {
    const phoneNumberE164 = typeof input.phoneNumberE164 === 'string' ? input.phoneNumberE164.trim() : '';
    if (!phoneNumberE164) {
      throw new Error('phoneNumberE164 must be a non-empty E.164 phone number string.');
    }

    const response = await this.twilioApi.listNumbers(
      { accountId: input.accountId, phoneNumber: phoneNumberE164 },
      input.caller,
    );

    const record = TwilioNumberWebhookGuard.asRecord(response);
    const entries = record && Array.isArray(record.incoming_phone_numbers)
      ? record.incoming_phone_numbers
      : null;

    if (!entries) {
      throw new Error('Twilio listNumbers response did not contain an incoming_phone_numbers array.');
    }

    const matches = entries.filter((entry): entry is Record<string, unknown> => {
      const candidate = TwilioNumberWebhookGuard.asRecord(entry);
      if (!candidate) return false;
      return candidate.phone_number === phoneNumberE164 &&
        typeof candidate.sid === 'string' &&
        candidate.sid.startsWith('PN');
    });

    if (matches.length === 0) {
      throw new Error(`No Twilio incoming phone number matching "${ phoneNumberE164 }" with a PN... SID was found.`);
    }
    if (matches.length > 1) {
      throw new Error(
        `Multiple Twilio incoming phone numbers (${ matches.length }) matched "${ phoneNumberE164 }"; refusing ambiguous resolution.`,
      );
    }

    const match = matches[0];
    return {
      phoneNumberSid: match.sid as string,
      accountSid:     typeof match.account_sid === 'string' ? match.account_sid : '',
      phoneNumber:    match.phone_number as string,
    };
  }

  /**
   * Two-step fail-safe arming sequence:
   * 1. Sets `voiceFallbackUrl` to the canonical forward URL and verifies Twilio's response echoes it.
   * 2. Only after fallback verification succeeds, points `voiceUrl` at the live inbound webhook URL.
   * Never logs or returns `liveInboundWebhookUrl` or Twilio's raw `voice_url`.
   */
  async armVoiceWebhook(input: ArmVoiceWebhookInput): Promise<ArmVoiceWebhookResult> {
    const phoneNumberSid = TwilioNumberWebhookGuard.requirePhoneNumberSid(input.phoneNumberSid);
    const liveUrl = TwilioNumberWebhookGuard.validateLiveInboundUrl(input.liveInboundWebhookUrl);

    let fallbackResponse: unknown;
    try {
      fallbackResponse = await this.twilioApi.updateNumber(
        {
          accountId:           input.accountId,
          phoneNumberSid,
          voiceFallbackUrl:    this.canonicalForwardUrl,
          voiceFallbackMethod: 'POST',
        },
        input.caller,
      );
    } catch (error) {
      const safeMessage = this.sanitizeErrorMessage(error, liveUrl);
      throw new Error(`Failed to set voiceFallbackUrl on ${ phoneNumberSid }: ${ safeMessage }`);
    }

    const fallbackRecord = TwilioNumberWebhookGuard.asRecord(fallbackResponse);
    const verifiedFallbackUrl = typeof fallbackRecord?.voice_fallback_url === 'string'
      ? fallbackRecord.voice_fallback_url
      : undefined;

    if (verifiedFallbackUrl !== this.canonicalForwardUrl) {
      throw new Error(
        `Refusing to arm voiceUrl for ${ phoneNumberSid }: Twilio did not confirm voice_fallback_url matches canonical forward URL.`,
      );
    }

    try {
      await this.twilioApi.updateNumber(
        {
          accountId:           input.accountId,
          phoneNumberSid,
          voiceUrl:            liveUrl,
          voiceMethod:         'POST',
          voiceFallbackUrl:    this.canonicalForwardUrl,
          voiceFallbackMethod: 'POST',
        },
        input.caller,
      );
    } catch (error) {
      const safeMessage = this.sanitizeErrorMessage(error, liveUrl);
      throw new Error(`Failed to arm voiceUrl on ${ phoneNumberSid } (voiceFallbackUrl remains armed): ${ safeMessage }`);
    }

    this.logger.info?.('[TwilioNumberWebhookGuard] Armed voice webhook with verified fallback', {
      phoneNumberSid,
      voiceFallbackVerified: true,
    });

    return {
      phoneNumberSid,
      voiceFallbackVerified: true,
    };
  }

  /**
   * Restores both `voiceUrl` and `voiceFallbackUrl` to `canonicalForwardUrl`.
   * Always mints a fresh bounded-timeout caller via `createRestoreCaller` when
   * configured (unless caller reuse was explicitly requested), and never throws.
   */
  async restoreToForwardUrl(input: RestoreToForwardUrlInput): Promise<RestoreToForwardUrlResult> {
    if (typeof input.phoneNumberSid !== 'string' || !input.phoneNumberSid.startsWith('PN')) {
      return {
        restored: false,
        error:    'Invalid Twilio phoneNumberSid (expected PN...).',
      };
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Timed out after ${ this.restoreTimeoutMs }ms restoring Twilio voice webhook.`));
      }, this.restoreTimeoutMs);
    });

    const restoreTask = this.executeRestore(input, controller.signal);
    // Prevent unhandled rejections if the timeout wins Promise.race and restoreTask rejects later.
    restoreTask.catch(() => undefined);

    try {
      const result = await Promise.race([
        restoreTask,
        timeoutPromise,
      ]);
      if (result.restored) {
        this.logger.info?.('[TwilioNumberWebhookGuard] Restored voice webhook to canonical forward URL', {
          phoneNumberSid: input.phoneNumberSid,
          ...(input.reason ? { reason: input.reason } : {}),
        });
      } else {
        this.logger.warn?.('[TwilioNumberWebhookGuard] Voice webhook restore did not succeed', {
          phoneNumberSid: input.phoneNumberSid,
          ...(input.reason ? { reason: input.reason } : {}),
          error:          result.error,
        });
      }
      return result;
    } catch (error) {
      const safeMessage = this.sanitizeErrorMessage(error);
      this.logger.error?.('[TwilioNumberWebhookGuard] Failed to restore voice webhook', {
        phoneNumberSid: input.phoneNumberSid,
        ...(input.reason ? { reason: input.reason } : {}),
        error:          safeMessage,
      });
      return {
        restored: false,
        error:    safeMessage,
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async executeRestore(
    input: RestoreToForwardUrlInput,
    signal: AbortSignal,
  ): Promise<RestoreToForwardUrlResult> {
    let caller: unknown;
    const shouldReusePassedCaller = input.reuseCaller === true && input.caller !== undefined;

    if (this.createRestoreCaller && !shouldReusePassedCaller) {
      caller = await this.createRestoreCaller(input.accountId, signal);
    } else if (input.caller !== undefined) {
      caller = input.caller;
    } else {
      return {
        restored: false,
        error:    'No Twilio caller available to restore voice webhook.',
      };
    }

    if (signal.aborted) {
      return {
        restored: false,
        error:    'Restore aborted before updateNumber was dispatched.',
      };
    }

    const response = await this.twilioApi.updateNumber(
      {
        accountId:           input.accountId,
        phoneNumberSid:      input.phoneNumberSid,
        voiceUrl:            this.canonicalForwardUrl,
        voiceMethod:         'POST',
        voiceFallbackUrl:    this.canonicalForwardUrl,
        voiceFallbackMethod: 'POST',
      },
      caller,
    );

    const record = TwilioNumberWebhookGuard.asRecord(response);
    if (record) {
      if (typeof record.voice_url === 'string' && record.voice_url !== this.canonicalForwardUrl) {
        return {
          restored: false,
          error:    'Twilio response did not confirm voice_url matches canonical forward URL.',
        };
      }
      if (typeof record.voice_fallback_url === 'string' && record.voice_fallback_url !== this.canonicalForwardUrl) {
        return {
          restored: false,
          error:    'Twilio response did not confirm voice_fallback_url matches canonical forward URL.',
        };
      }
    }

    return { restored: true };
  }

  private sanitizeErrorMessage(error: unknown, redactExactUrl?: string): string {
    let message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
    if (redactExactUrl) {
      message = TwilioNumberWebhookGuard.redactExactUrlVariants(message, redactExactUrl);
      message = TwilioNumberWebhookGuard.redactSecretPathTokens(message, redactExactUrl);
    }
    message = message.replace(URL_IN_TEXT_PATTERN, (matchedUrl) => {
      return TwilioNumberWebhookGuard.isSensitiveUrl(matchedUrl) ? '[REDACTED_URL]' : matchedUrl;
    });
    message = message.replace(ENCODED_URL_IN_TEXT_PATTERN, (matchedEncodedUrl) => {
      const decoded = TwilioNumberWebhookGuard.safeDecodeURIComponent(matchedEncodedUrl);
      if (decoded === null || TwilioNumberWebhookGuard.isSensitiveUrl(decoded)) {
        return '[REDACTED_URL]';
      }
      return matchedEncodedUrl;
    });
    message = message.replace(VOICE_URL_PARAM_PATTERN, (fullMatch: string, paramName: string, paramValue: string) => {
      if (paramValue === '[REDACTED_URL]' || paramValue === '[REDACTED]') {
        return fullMatch;
      }
      const decoded = TwilioNumberWebhookGuard.safeDecodeURIComponent(paramValue) ?? paramValue;
      const lowerDecoded = decoded.toLowerCase();
      if (
        lowerDecoded.includes(TRYCLOUDFLARE_HOST) ||
        TWILIO_VOICE_PATH_PATTERN.test(decoded) ||
        (/^https?:\/\//i.test(decoded) && TwilioNumberWebhookGuard.isSensitiveUrl(decoded))
      ) {
        return `${ paramName }=[REDACTED_URL]`;
      }
      return fullMatch;
    });
    message = message.replace(RAW_TWILIO_VOICE_PATH_TOKEN_PATTERN, '$1[REDACTED]');
    message = message.replace(ENCODED_TWILIO_VOICE_PATH_TOKEN_PATTERN, '$1[REDACTED]');
    message = message.replace(SECRET_PARAM_PATTERN, '$1=[REDACTED]');
    return message.slice(0, MAX_SANITIZED_ERROR_LEN);
  }

  private static redactExactUrlVariants(message: string, rawUrl: string): string {
    let result = message.split(rawUrl).join('[REDACTED_URL]');
    const variants = new Set<string>([
      encodeURIComponent(rawUrl),
      encodeURI(rawUrl),
      new URLSearchParams({ u: rawUrl }).toString().slice(2),
    ]);
    variants.delete(rawUrl);
    for (const variant of variants) {
      if (!variant) continue;
      result = result.replace(
        new RegExp(TwilioNumberWebhookGuard.escapeRegExp(variant), 'gi'),
        '[REDACTED_URL]',
      );
    }
    return result;
  }

  private static redactSecretPathTokens(message: string, rawUrl: string): string {
    const tokens = TwilioNumberWebhookGuard.extractSecretPathTokens(rawUrl);
    if (tokens.size === 0) {
      return message;
    }

    let result = message;
    const sorted = Array.from(tokens).sort((a, b) => b.length - a.length);
    for (const token of sorted) {
      result = result.split(token).join('[REDACTED]');
      const encoded = encodeURIComponent(token);
      if (encoded !== token) {
        result = result.replace(
          new RegExp(TwilioNumberWebhookGuard.escapeRegExp(encoded), 'gi'),
          '[REDACTED]',
        );
      }
    }
    return result;
  }

  private static extractSecretPathTokens(rawUrl: string): Set<string> {
    const tokens = new Set<string>();
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return tokens;
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      return tokens;
    }

    const addToken = (segment: string | undefined) => {
      if (!segment) return;
      tokens.add(segment);
      const decoded = TwilioNumberWebhookGuard.safeDecodeURIComponent(segment);
      if (decoded && decoded !== segment) {
        tokens.add(decoded);
      }
    };

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i].toLowerCase();
      if (
        seg === 'twilio' &&
        segments[i + 1]?.toLowerCase() === 'voice'
      ) {
        const routeType = segments[i + 2]?.toLowerCase();
        if (routeType === 'inbound' || routeType === 'stream') {
          addToken(segments[i + 3]);
        } else if (routeType === 'outbound') {
          addToken(segments[i + 3]);
          addToken(segments[i + 4]);
        }
      }
    }

    const lastSegment = segments[segments.length - 1];
    if (lastSegment.length >= MIN_GENERIC_PATH_TOKEN_LEN) {
      addToken(lastSegment);
    }

    return tokens;
  }

  private static isSensitiveUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      return (
        host === TRYCLOUDFLARE_HOST ||
        host.endsWith(TRYCLOUDFLARE_DOMAIN_SUFFIX) ||
        parsed.search.length > 0 ||
        TWILIO_VOICE_PATH_PATTERN.test(parsed.pathname)
      );
    } catch {
      return true;
    }
  }

  private static safeDecodeURIComponent(value: string): string | null {
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }

  private static escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private static validateCanonicalForwardUrl(rawUrl: string): string {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new Error('canonicalForwardUrl must be a non-empty HTTPS URL.');
    }
    const trimmed = rawUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('canonicalForwardUrl must be a valid HTTPS URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('canonicalForwardUrl must use the https: protocol.');
    }
    const host = parsed.hostname.toLowerCase();
    if (!host || host === TRYCLOUDFLARE_HOST || host.endsWith(TRYCLOUDFLARE_DOMAIN_SUFFIX)) {
      throw new Error('canonicalForwardUrl must not point to a *.trycloudflare.com tunnel host.');
    }
    return trimmed;
  }

  private static validateLiveInboundUrl(rawUrl: string): string {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new Error('liveInboundWebhookUrl must be a non-empty HTTPS URL.');
    }
    const trimmed = rawUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('liveInboundWebhookUrl must be a valid HTTPS URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('liveInboundWebhookUrl must use the https: protocol.');
    }
    return trimmed;
  }

  private static requirePhoneNumberSid(sid: string): string {
    if (typeof sid !== 'string' || !sid.startsWith('PN')) {
      throw new Error('phoneNumberSid must be a Twilio IncomingPhoneNumber SID starting with PN.');
    }
    return sid;
  }

  private static asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  }

  private static normalizePositiveMs(value: number | undefined, fallback: number, name: string): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${ name } must be a positive finite number.`);
    }
    return value;
  }
}
