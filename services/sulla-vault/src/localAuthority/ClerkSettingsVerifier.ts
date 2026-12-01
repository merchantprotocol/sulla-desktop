// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ClerkKeyFormat } from './ClerkKeyFormat.js';
import { ClerkRetryPolicy } from './ClerkRetryPolicy.js';
import { LocalVaultError } from './LocalVaultError.js';

import type { BrokerExecuteResponse } from '../contracts.js';

const ORIGIN = 'https://api.clerk.com';
const ENVIRONMENTS = ['staging', 'production'] as const;
type Environment = typeof ENVIRONMENTS[number];
const SETTINGS_RETRY_BUDGET_MS = 15_000;

/** The bounded, retrying Clerk egress the verifier uses; ClerkAuthority supplies it. */
export interface ClerkVerificationSender {
  sendWithRetry(
    url: URL, method: string, body: unknown, secret: string, secrets: string[], generation: number, deadlineAt: number,
  ): Promise<BrokerExecuteResponse>;
}

export class ClerkSavedPairRejectedError extends LocalVaultError {
  constructor(public readonly environment: Environment) {
    const label = environment === 'staging' ? 'Staging' : 'Production';
    super('invalid_operation', 400, `${ label }: Clerk rejected the saved key pair. This section was disconnected; enter active keys to reconnect.`);
  }
}

/** A non-200 status from a settings verification call; only the number is ever shown. */
class ClerkVerificationStatus extends Error {
  constructor(public readonly status: number) { super('Clerk verification failed'); }
}

/** Verifies Desktop-supplied Clerk key pairs against the live instance before they are saved. */
export class ClerkSettingsVerifier {
  constructor(
    private readonly sender: ClerkVerificationSender,
    private readonly retryPolicy: ClerkRetryPolicy,
    private readonly keyFormat: ClerkKeyFormat,
    private readonly now: () => number,
  ) {}

  /** Desktop import sends both sections. Omitted sections retain only previously verified values. */
  async verify(
    supplied: Record<string, string>,
    previous: Record<string, string>,
    generation: number,
    disconnect: boolean,
  ): Promise<Record<string, string>> {
    if (Object.keys(supplied).some(key => !ENVIRONMENTS.some(env => key === `${ env }_publishable_key` || key === `${ env }_secret_key`))) {
      this.invalid('Clerk settings contained an unexpected field.');
    }
    const settingsDeadlineAt = this.now() + SETTINGS_RETRY_BUDGET_MS;
    const output: Record<string, string> = {};
    for (const environment of ENVIRONMENTS) {
      const pkField = `${ environment }_publishable_key`;
      const skField = `${ environment }_secret_key`;
      const idField = `${ environment }_instance_id`;
      const warningField = `${ environment }_warning`;
      if (!disconnect && !(pkField in supplied) && !(skField in supplied)) {
        if (previous[pkField] && previous[skField] && previous[idField]) {
          for (const field of [pkField, skField, idField, warningField]) if (previous[field]) output[field] = previous[field];
        }
        continue;
      }
      const publishable = disconnect ? '' : (supplied[pkField] ?? '').trim();
      const secret = disconnect ? '' : (supplied[skField] ?? '').trim();
      if (!publishable && !secret) continue;
      const label = environment === 'staging' ? 'Staging' : 'Production';
      const pair = this.keyFormat.check(label, publishable, secret);
      if ('problem' in pair) this.invalid(pair.problem);
      const expectedHost = pair.frontendHost;
      let instance: BrokerExecuteResponse;
      let domains: BrokerExecuteResponse;
      try {
        instance = await this.sender.sendWithRetry(new URL('/v1/instance', ORIGIN), 'GET', undefined, secret, [secret], generation, settingsDeadlineAt);
        if (instance.status === 429) throw this.retryPolicy.rateLimitError(instance.headers['retry-after']);
        if (instance.status === 401 && this.isSavedPair(environment, publishable, secret, previous)) {
          throw new ClerkSavedPairRejectedError(environment);
        }
        if (instance.status !== 200) throw new ClerkVerificationStatus(instance.status);
        domains = await this.sender.sendWithRetry(new URL('/v1/domains', ORIGIN), 'GET', undefined, secret, [secret], generation, settingsDeadlineAt);
        if (domains.status === 429) throw this.retryPolicy.rateLimitError(domains.headers['retry-after']);
        if (domains.status === 401 && this.isSavedPair(environment, publishable, secret, previous)) {
          throw new ClerkSavedPairRejectedError(environment);
        }
        if (domains.status !== 200) throw new ClerkVerificationStatus(domains.status);
      } catch (error) {
        if (error instanceof ClerkSavedPairRejectedError) throw error;
        if (error instanceof LocalVaultError && error.status === 429) throw error;
        if (error instanceof ClerkVerificationStatus && (error.status === 401 || error.status === 403)) {
          this.invalid(`${ label }: Clerk rejected the secret key (HTTP ${ error.status }). Check that it is the current, active secret key for this instance.`);
        }
        if (error instanceof ClerkVerificationStatus) {
          this.invalid(`${ label }: Clerk could not verify the secret key (HTTP ${ error.status }). Try again in a moment.`);
        }
        this.invalid(`${ label }: Clerk could not be reached to verify the keys. Check the connection and try again.`);
      }
      const instanceData = this.object(instance.body);
      const instanceId = instanceData.id;
      if (typeof instanceId !== 'string' || !/^ins_[A-Za-z0-9]+$/.test(instanceId) ||
          instanceData.environment_type !== (pair.kind === 'live' ? 'production' : 'development')) {
        this.invalid(`${ label }: Clerk did not return the expected instance type.`);
      }
      const entries = this.object(domains.body).data;
      if (!Array.isArray(entries) || !entries.some(domain => {
        const data = this.object(domain);
        return typeof data.frontend_api_url === 'string' && this.keyFormat.frontendHost(data.frontend_api_url) === expectedHost;
      })) {
        this.invalid(`${ label }: the publishable key and the secret key are from different Clerk instances. Copy both from the same instance in the Clerk dashboard.`);
      }
      output[pkField] = publishable;
      output[skField] = secret;
      output[idField] = instanceId;
      if (pair.kind !== (environment === 'staging' ? 'test' : 'live')) {
        output[warningField] = `${ label } contains a ${ pair.kind === 'live' ? 'production' : 'development' } Clerk key. Production safeguards still apply.`;
      }
    }
    return output;
  }

  private isSavedPair(
    environment: Environment,
    publishable: string,
    secret: string,
    previous: Record<string, string>,
  ): boolean {
    const instanceId = previous[`${ environment }_instance_id`];
    return previous[`${ environment }_publishable_key`] === publishable &&
      previous[`${ environment }_secret_key`] === secret &&
      typeof instanceId === 'string' && /^ins_[A-Za-z0-9]+$/.test(instanceId);
  }

  private invalid(message: string): never {
    throw new LocalVaultError('invalid_operation', 400, message);
  }

  private object(data: unknown): Record<string, unknown> {
    return data !== null && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
  }
}
