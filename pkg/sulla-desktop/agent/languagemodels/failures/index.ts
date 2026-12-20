// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ProviderLimitSignal, ProviderWaitFormatter } from '../../../vault-broker/ProviderLimitSignal';
import { ProviderModelAvailability } from '../../../vault-broker/ProviderModelAvailability';

export interface ProviderFailureOptions {
  status?:            number;
  exitCode?:          number | null;
  cause?:             unknown;
  /** The provider's own wait (retry-after or usage-limit reset), when it named one. */
  retryAfterSeconds?: number;
}

export abstract class ProviderFailure extends Error {
  abstract readonly retryable: boolean;

  protected constructor(
    readonly providerId: string,
    readonly userMessage: string,
    readonly status?: number,
    readonly exitCode?: number | null,
    cause?: unknown,
  ) {
    super(userMessage, cause === undefined ? undefined : { cause });
    this.name = new.target.name;
  }
}

type FailureConstructor = new (providerId: string, options?: ProviderFailureOptions) => ProviderFailure;

function values(options?: ProviderFailureOptions): [number | undefined, number | null | undefined, unknown] {
  return [options?.status, options?.exitCode, options?.cause];
}

export class AuthExpired extends ProviderFailure {
  readonly retryable = false;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } sign-in expired. Reconnect in Settings.`, ...values(options));
  }
}

export class AuthRevoked extends ProviderFailure {
  readonly retryable = false;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } access was revoked. Reconnect in Settings.`, ...values(options));
  }
}

/** Exposes a provider-named wait as a `retry-after` header so model routing cools the provider until then. */
function retryAfterHeaders(seconds: number | undefined): Readonly<Record<string, string>> | undefined {
  return seconds === undefined ? undefined : Object.freeze({ 'retry-after': String(seconds) });
}

export class QuotaExceeded extends ProviderFailure {
  readonly retryable = false;
  readonly retryAfterSeconds?: number;
  readonly headers?: Readonly<Record<string, string>>;
  constructor(providerId: string, options?: ProviderFailureOptions, message?: string) {
    super(providerId, message ?? `${ providerLabel(providerId) } has no usable quota. Check your plan or billing.`, ...values(options));
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.headers = retryAfterHeaders(options?.retryAfterSeconds);
  }
}

/**
 * The connected subscription account used up its plan (Codex 429
 * `usage_limit_reached` / `usage_not_included`). It is a quota, not a rate
 * limit: re-running before the reset can only fail the same way.
 */
export class UsageLimitReached extends QuotaExceeded {
  readonly limitCode: string;

  constructor(providerId: string, readonly notIncluded = false, options?: ProviderFailureOptions) {
    super(providerId, options, UsageLimitReached.describe(providerId, notIncluded, options?.retryAfterSeconds));
    this.limitCode = notIncluded ? ProviderLimitSignal.NOT_INCLUDED_CODE : ProviderLimitSignal.USAGE_LIMIT_CODE;
  }

  /** The typed failure for an error whose text (or cause chain) is a plan usage cap. */
  static from(providerId: string, error: unknown, options?: ProviderFailureOptions, nowMs = Date.now()): UsageLimitReached | undefined {
    let current: any = error;
    for (let depth = 0; current && depth < 8; depth++) {
      if (current instanceof UsageLimitReached) return current;
      current = current.cause;
    }
    const match = ProviderLimitSignal.fromError(error, nowMs);
    if (!match) return undefined;
    return new UsageLimitReached(providerId, match.notIncluded, {
      ...options,
      cause: options?.cause ?? error,
      ...(match.resetsInSeconds !== undefined ? { retryAfterSeconds: match.resetsInSeconds } : {}),
    });
  }

  private static describe(providerId: string, notIncluded: boolean, resetsInSeconds?: number): string {
    const label = providerLabel(providerId);
    const claude = label === 'Claude';
    // These codes come from OpenAI's ChatGPT-plan backend, so an unnamed provider here is Codex.
    const name = claude ? 'Claude' : 'Codex';
    const account = claude ? 'the connected Claude account' : 'the connected ChatGPT account';
    if (notIncluded) return `${ name } isn't included in ${ account }'s plan. Upgrade the plan or connect another account.`;
    return resetsInSeconds !== undefined
      ? `${ name } usage limit reached on ${ account }; resets in ${ ProviderWaitFormatter.format(resetsInSeconds) }.`
      : `${ name } usage limit reached on ${ account }. Wait for it to reset or check the plan.`;
  }
}

export class RateLimited extends ProviderFailure {
  readonly retryable = true;
  readonly retryAfterSeconds?: number;
  readonly headers?: Readonly<Record<string, string>>;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    const wait = options?.retryAfterSeconds;
    super(providerId, wait === undefined
      ? `${ providerLabel(providerId) } is rate limited. Wait a moment and try again.`
      : `${ providerLabel(providerId) } is rate limited; it asked to wait ${ ProviderWaitFormatter.format(wait) } before retrying.`, ...values(options));
    this.retryAfterSeconds = wait;
    this.headers = retryAfterHeaders(wait);
  }
}

export class Transient extends ProviderFailure {
  readonly retryable = true;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } is temporarily unavailable. Try again.`, ...values(options));
  }
}

export class TimedOut extends ProviderFailure {
  readonly retryable = true;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } timed out. Try again.`, ...values(options));
  }
}

export class EmptyResponse extends ProviderFailure {
  readonly retryable = true;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } returned no usable response. Try again.`, ...values(options));
  }
}

export class Interrupted extends ProviderFailure {
  readonly retryable = false;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, 'The prior model run was interrupted.', ...values(options));
  }
}

export class RoutingUnavailable extends ProviderFailure {
  readonly retryable = true;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } could not find an available workspace route. Try again.`, ...values(options));
  }
}

export class CliExhausted extends ProviderFailure {
  readonly retryable = false;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } stopped after its recovery attempts. Start the request again.`, ...values(options));
  }
}

/**
 * The connected account cannot use the requested model (OpenAI's
 * `model_not_in_accessible_catalog`). Permanent for this model on this
 * account: never retry it, and never count it against provider health.
 */
export class ModelUnavailable extends ProviderFailure {
  readonly retryable = false;
  readonly code = 'model_unavailable';

  constructor(providerId: string, readonly model?: string, options?: ProviderFailureOptions) {
    super(providerId, ModelUnavailable.describe(providerId, model), ...values(options));
  }

  /** The typed failure for an error whose text (or cause chain) is a model-not-on-account refusal. */
  static from(providerId: string, error: unknown): ModelUnavailable | undefined {
    let current: any = error;
    for (let depth = 0; current && depth < 8; depth++) {
      if (current instanceof ModelUnavailable) return current;
      current = current.cause;
    }
    const match = ProviderModelAvailability.fromError(error);
    return match ? new ModelUnavailable(providerId, match.model, { cause: error }) : undefined;
  }

  private static describe(providerId: string, model?: string): string {
    const label = providerLabel(providerId);
    const codex = label === 'Codex' || label === 'OpenAI';
    const account = codex ? 'the connected ChatGPT account' : 'the connected account';
    const named = model ? `The model '${ model }'` : 'The selected model';
    return `${ named } isn't available on ${ account }. Choose another ${ codex ? 'Codex ' : '' }model.`;
  }
}

/**
 * Sulla's Password Vault, not the model provider, is the problem. These are
 * classified as infrastructure so they never mark a provider unhealthy or
 * prompt the user to reconnect a model.
 */
export class VaultLocked extends ProviderFailure {
  readonly retryable = false;
  readonly code = 'vault_locked';
  constructor(providerId = 'vault', options: ProviderFailureOptions = { status: 423 }) {
    super(providerId, 'Your Password Vault is locked, so Sulla can\'t reach your AI models. Unlock the vault and your work will continue.', options.status ?? 423, options.exitCode, options.cause);
  }
}

export class VaultUnreachable extends ProviderFailure {
  readonly retryable = true;
  readonly code = 'vault_unreachable';
  constructor(providerId = 'vault', options: ProviderFailureOptions = { status: 503 }) {
    super(providerId, 'Sulla can\'t reach its Password Vault, so it can\'t reach your AI models. This usually means Sulla\'s engine is restarting or overloaded; your model connections are fine.', options.status ?? 503, options.exitCode, options.cause);
  }
}

/** Use an explicit lock response to distinguish a locked vault from a failed broker request. */
export function vaultBrokerFailure(providerId: string, cause: unknown): VaultLocked | VaultUnreachable {
  const failure = cause as { code?: unknown; status?: unknown } | null | undefined;

  return failure?.code === 'vault_locked' || failure?.status === 423
    ? new VaultLocked(providerId, { cause })
    : new VaultUnreachable(providerId, { cause });
}

/** The vault failure anywhere in an error's cause chain, if there is one. */
export function findVaultFailure(error: unknown): VaultLocked | VaultUnreachable | undefined {
  let current: any = error;
  for (let depth = 0; current && depth < 8; depth++) {
    if (current instanceof VaultLocked || current instanceof VaultUnreachable) return current;
    current = current.cause;
  }
  return undefined;
}

export class Unknown extends ProviderFailure {
  readonly retryable = false;
  constructor(providerId: string, options?: ProviderFailureOptions) {
    super(providerId, `${ providerLabel(providerId) } failed. Try again or choose another provider.`, ...values(options));
  }
}

export type CandidateIncompatibleReason = 'input_limit' | 'runtime_unavailable';

/**
 * The selected candidate cannot accept this specific turn (for example, its
 * encoded prompt exceeds the candidate's input limit or the candidate requires
 * a container runtime this turn does not have). Unlike an InfrastructureFailure,
 * advancing to another configured candidate is side-effect safe and does not
 * mean this provider is unhealthy.
 */
export class CandidateIncompatible extends ProviderFailure {
  readonly retryable = false;
  readonly code = 'candidate_incompatible';

  constructor(
    providerId: string,
    readonly reason: CandidateIncompatibleReason,
    userMessage: string,
    options?: ProviderFailureOptions,
  ) {
    super(providerId, userMessage, ...values(options));
  }
}

function extractLeadingHttpStatus(message: string): number | undefined {
  const match = /^\s*http\s+(\d{3})\b/i.exec(message);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : undefined;
}

export function providerFailureFromHttp(providerId: string, status: number, cause?: unknown): ProviderFailure {
  const options = { status, cause };
  if (status === 401) return new AuthExpired(providerId, options);
  if (status === 403) return new AuthRevoked(providerId, options);
  if (status === 402) return new QuotaExceeded(providerId, options);
  if (status === 423) return new VaultLocked(providerId, options);
  if (status === 429) return new RateLimited(providerId, options);
  if (status >= 500) return new Transient(providerId, options);
  return new Unknown(providerId, options);
}

/** The sole compatibility classifier for boundaries that cannot expose structured status yet. */
export function legacyProviderFailure(providerId: string, value: unknown, options?: ProviderFailureOptions): ProviderFailure {
  const rawMessage = value instanceof Error ? value.message : String(value ?? '');
  const message = rawMessage.toLowerCase();
  const coded = value as { code?: unknown; status?: unknown } | null;
  const codedStatus = typeof coded?.status === 'number' && Number.isInteger(coded.status) && coded.status >= 100 && coded.status <= 599
    ? coded.status
    : undefined;
  const httpStatus = options?.status ?? codedStatus ?? extractLeadingHttpStatus(rawMessage);
  const resolvedOptions: ProviderFailureOptions = {
    ...options,
    ...(httpStatus !== undefined ? { status: httpStatus } : {}),
    cause: options?.cause ?? value,
  };
  const make = (Failure: FailureConstructor) => new Failure(providerId, resolvedOptions);
  if (coded && typeof coded === 'object' && (coded.code === 'vault_locked' || coded.status === 423)) return new VaultLocked('vault', { status: 423, cause: value });
  // Before the generic paths: this text can also carry a 4xx/5xx status or a bridge denial wrapper.
  const unavailable = ProviderModelAvailability.fromError(value);
  if (unavailable) return new ModelUnavailable(providerId, unavailable.model, resolvedOptions);
  // A plan cap reads like a rate limit (HTTP 429) but never clears on a quick retry.
  const usageLimit = UsageLimitReached.from(providerId, value, resolvedOptions);
  if (usageLimit) return usageLimit;
  if (/timeout|timed out|etimedout|stalled/.test(message)) return make(TimedOut);
  if (/no response|empty response|returned empty|no extractable prompt/.test(message)) return make(EmptyResponse);
  if (message.includes('workspace routing discovery failed')) return make(RoutingUnavailable);
  // Sulla's own bridge refused the lease (it answers 401/403). The provider
  // account is fine, so this must never read as an expired sign-in.
  if (message.includes('provider bridge request denied')) return make(Unknown);
  // Generic forbidden/access-denied transport text is not proof that credentials were revoked.
  if (/(?:oauth|credential|token|access) (?:was |has been )?revoked|revoked (?:oauth|credential|token|access)/.test(message)) return make(AuthRevoked);
  // Explicit HTTP 401 is always an auth failure and must never leak into
  // failover-eligible quota classification if the body mentions quota/limit text.
  if (httpStatus === 401) return make(AuthExpired);
  // Check quota exhaustion before rate limits: providers such as Grok report
  // free/plan usage exhaustion on HTTP 429 (`subscription:free-usage-exhausted`),
  // while short-window RPM caps return HTTP 429 (`resource-exhausted`).
  if (
    httpStatus === 402
    || /quota|usage balance|weekly limit|session limit|balance exhausted|free-usage-exhausted|included free usage|free usage[^\n]{0,60}(?:exhausted|limit)/.test(message)
  ) {
    return make(QuotaExceeded);
  }
  if (
    /unauthorized|invalid api key|expired token|not logged in|sign.?in required/.test(message)
    || (httpStatus === undefined && /\b401\b/.test(message))
  ) {
    return make(AuthExpired);
  }
  if (httpStatus === 429 || /rate limit|too many requests|requests per minute/.test(message)) {
    const retryAfterSeconds = resolvedOptions.retryAfterSeconds ?? ProviderLimitSignal.retryAfterFromText(message);
    return new RateLimited(providerId, { ...resolvedOptions, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) });
  }
  if (
    (httpStatus !== undefined && httpStatus >= 500)
    || /event stream|dropped event|stream lag|exited with code null|econnreset|econnrefused|network|service unavailable/.test(message)
    || (httpStatus === undefined && /\b5\d\d\b/.test(message))
  ) {
    return make(Transient);
  }
  return make(Unknown);
}

function providerLabel(providerId: string): string {
  const normalized = providerId.trim().toLowerCase();
  if (normalized.includes('claude') || normalized === 'anthropic') return 'Claude';
  if (normalized.includes('codex') || normalized === 'openai' || normalized === 'chatgpt') return normalized.includes('codex') ? 'Codex' : 'OpenAI';
  if (normalized === 'vault') return 'Your secure account';
  return providerId.trim() || 'The selected provider';
}
