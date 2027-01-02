// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

export type OrgCloudRequester = (method: string, path: string, options?: { headers?: Record<string, string>; body?: BodyInit | null }) => Promise<Response>;

class DesktopOrgCloudRequester {
  async request(method: string, path: string, options?: { headers?: Record<string, string>; body?: BodyInit | null }): Promise<Response> {
    return (await import('@pkg/main/cloud/cloudFetch')).cloudRequest(method, path, options);
  }
}

/** One organization the signed-in human currently belongs to. */
export interface OrgMembership {
  orgId: string;
  name: string;
  slug?: string;
  /** Active members including the signed-in human. */
  memberCount: number;
}

/** Where the membership list comes from. */
export interface OrgMembershipSource {
  organizations(): Promise<readonly OrgMembership[]>;
}

interface CloudOrganizationSummary { id?: unknown; name?: unknown; slug?: unknown; memberCount?: unknown }

export interface CloudOrgMembershipSourceOptions {
  maxRetries?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
}

/** Retry timing for the transient failures that can occur while listing orgs. */
class TransientCloudRetryPolicy {
  readonly maxRetries: number;

  constructor(
    private readonly sleep: (milliseconds: number) => Promise<void>,
    private readonly now: () => number,
    maxRetries = 2,
  ) {
    this.maxRetries = Number.isFinite(maxRetries) ? Math.max(0, Math.floor(maxRetries)) : 2;
  }

  async waitForNetworkRetry(retryNumber: number): Promise<void> {
    await this.sleep(this.fallbackDelay(retryNumber));
  }

  async waitForResponseRetry(response: Response, retryNumber: number): Promise<void> {
    await this.sleep(this.retryAfterDelay(response, retryNumber));
  }

  isRetryableTransportError(error: unknown): boolean {
    let name: unknown;
    let message: unknown;
    let status: unknown;
    let statusCode: unknown;
    let retryable: unknown;
    let code: unknown;
    if (error && typeof error === 'object') {
      const details = error as {
        name?: unknown;
        message?: unknown;
        status?: unknown;
        statusCode?: unknown;
        retryable?: unknown;
        code?: unknown;
      };
      name = details.name;
      message = details.message;
      status = details.status;
      statusCode = details.statusCode;
      retryable = details.retryable;
      code = details.code;
    } else if (typeof error === 'string') {
      message = error;
    }

    if (name === 'AbortError' || name === 'TimeoutError') return false;
    const httpStatus = typeof status === 'number'
      ? status
      : typeof statusCode === 'number' ? statusCode : undefined;
    if (name === 'VaultBrokerError') {
      return (retryable === true && (httpStatus === 502 || httpStatus === 503 || httpStatus === 504))
        || (code === 'database_unavailable' && httpStatus === 503);
    }
    if (typeof httpStatus === 'number' && httpStatus !== 503) return false;
    if (typeof message === 'string' && [
      'Not signed in to Sulla Cloud',
      'Waiting for the vault to be unlocked.',
      'Sign in to Sulla Cloud again.',
      'Update Sulla Vault to use Sulla Cloud features.',
      'Desktop vault cloud service is unavailable',
      'Sulla Cloud path must be relative',
      'Slack credential injection requires the Vault broker',
      'OS-protected vault service identity is unavailable',
      'Vault service identity is empty',
      'Vault TLS certificate pin verification failed',
      'Vault control transport only accepts the local vault origin',
      'OS-protected vault broker identity is unavailable',
      'Vault broker endpoint must use HTTPS at the configured Desktop or tools service address',
      'Vault approval service identity is not configured',
    ].some(permanentMessage => message.includes(permanentMessage))) return false;
    return true;
  }

  private retryAfterDelay(response: Response, retryNumber: number): number {
    const value = response.headers.get('Retry-After')?.trim();
    if (value) {
      if (/^(?:\d+\.?\d*|\.\d+)$/.test(value)) {
        const seconds = Number(value);
        // An explicit Retry-After: 0 asks us to retry immediately; other invalid/non-positive hints use fallback backoff.
        if (seconds === 0) return 0;
        if (seconds > 0) return this.clamp(seconds * 1000);
      } else {
        if (/^[+-]\d+$/.test(value)) return this.fallbackDelay(retryNumber);
        const retryAt = Date.parse(value);
        const delay = retryAt - this.now();
        if (Number.isFinite(retryAt) && delay > 0) return this.clamp(delay);
      }
    }
    return this.fallbackDelay(retryNumber);
  }

  private fallbackDelay(retryNumber: number): number {
    return this.clamp(retryNumber === 1 ? 500 : 1500);
  }

  private clamp(milliseconds: number): number {
    return Math.min(3000, Math.max(0, milliseconds));
  }
}

/** Reads GET /cloud-dashboard/v1/organizations: every org the authenticated user is an active member of. */
export class CloudOrgMembershipSource implements OrgMembershipSource {
  private readonly retryPolicy: TransientCloudRetryPolicy;

  constructor(
    private readonly requester: OrgCloudRequester = (method, path, options) => new DesktopOrgCloudRequester().request(method, path, options),
    options: CloudOrgMembershipSourceOptions = {},
  ) {
    this.retryPolicy = new TransientCloudRetryPolicy(
      options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))),
      options.now ?? Date.now,
      options.maxRetries,
    );
  }

  async organizations(): Promise<readonly OrgMembership[]> {
    let response: Response | undefined;
    for (let attempt = 0; attempt <= this.retryPolicy.maxRetries; attempt++) {
      try {
        response = await this.requester('GET', '/cloud-dashboard/v1/organizations');
      } catch (error) {
        if (!this.retryPolicy.isRetryableTransportError(error) || attempt >= this.retryPolicy.maxRetries) throw error;
        await this.retryPolicy.waitForNetworkRetry(attempt + 1);
        continue;
      }

      if (response.status !== 503) {
        if (!response.ok) throw new Error(`Could not list Sulla Cloud organizations (${response.status})`);
        break;
      }

      try {
        void response.body?.cancel?.().catch(() => undefined);
      } catch {
        // Body cleanup must never prevent a bounded retry or the final 503 error.
      }
      if (attempt >= this.retryPolicy.maxRetries) {
        throw new Error('Could not list Sulla Cloud organizations (503)');
      }
      await this.retryPolicy.waitForResponseRetry(response, attempt + 1);
    }

    if (!response || !response.ok) throw new Error('Could not list Sulla Cloud organizations (invalid response)');
    let body: { data?: { organizations?: unknown } } | null;
    try {
      body = await response.json() as { data?: { organizations?: unknown } } | null;
    } catch {
      throw new Error('Could not list Sulla Cloud organizations (invalid response)');
    }
    const organizations = body?.data?.organizations;
    if (!Array.isArray(organizations)) throw new Error('Could not list Sulla Cloud organizations (invalid response)');
    return (organizations as CloudOrganizationSummary[])
      .filter(org => typeof org.id === 'string' && org.id.trim())
      .map(org => ({
        orgId: String(org.id),
        name: typeof org.name === 'string' && org.name.trim() ? org.name.trim() : String(org.id),
        slug: typeof org.slug === 'string' && org.slug ? org.slug : undefined,
        memberCount: Number(org.memberCount ?? 0) || 0,
      }));
  }
}

/** Thrown when an org is requested that the signed-in human does not belong to. */
export class OrgMembershipRequiredError extends Error {
  constructor(requested: string) {
    super(`You are not a member of the organization "${requested}"`);
    this.name = 'OrgMembershipRequiredError';
  }
}

/**
 * Cached view of the organizations the signed-in human belongs to. `refresh()` is
 * the single place that talks to Cloud; lookups resolve by id, slug or name.
 */
export class OrgMembershipDirectory {
  private memberships: readonly OrgMembership[] = [];
  private loaded = false;

  constructor(private readonly source: OrgMembershipSource = new CloudOrgMembershipSource()) {}

  /** Re-reads membership from Cloud. Throws on transport failure and keeps the last good list. */
  async refresh(): Promise<readonly OrgMembership[]> {
    this.memberships = [...await this.source.organizations()];
    this.loaded = true;
    return this.memberships;
  }

  /** Last successfully loaded list (empty before the first refresh). */
  list(): readonly OrgMembership[] { return this.memberships; }

  /** Clears cached membership, e.g. on sign-out. */
  clear(): void {
    this.memberships = [];
    this.loaded = false;
  }

  /**
   * Resolves an org by id, slug or case-insensitive name. Refreshes once when the
   * org is not in the cache so a just-joined org works, and refuses non-members.
   */
  async require(requested: string): Promise<OrgMembership> {
    const key = requested.trim();
    if (!key) throw new OrgMembershipRequiredError(requested);
    const cached = this.loaded ? this.match(key) : undefined;
    if (cached) return cached;
    await this.refresh();
    const found = this.match(key);
    if (!found) throw new OrgMembershipRequiredError(key);
    return found;
  }

  private match(key: string): OrgMembership | undefined {
    const lower = key.toLowerCase();
    return this.memberships.find(org => org.orgId === key)
      ?? this.memberships.find(org => org.slug?.toLowerCase() === lower)
      ?? this.memberships.find(org => org.name.toLowerCase() === lower);
  }
}
