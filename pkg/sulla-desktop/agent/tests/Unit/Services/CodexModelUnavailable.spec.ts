// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { ModelRecoveryPolicy } from '../../../languagemodels/ModelRecoveryPolicy';
import { CliFaultError, isPermanentCliFailure, runWithCliFaultRecovery } from '../../../languagemodels/cliFaultRecovery';
import { ModelUnavailable, legacyProviderFailure } from '../../../languagemodels/failures';
import { ProviderBridgeDeniedFailure, classifyLLMFailure } from '../../../languagemodels/providerRecovery';

/**
 * OpenAI refuses a Codex request for a model outside the ChatGPT account's
 * catalog with HTTP 400 model_not_in_accessible_catalog. That answer is
 * permanent for the account, so a job must fail once, fast, with a message
 * naming the model, instead of retrying a generic "bridge refused / 502".
 */
const body = JSON.stringify({ error: {
  code:    'model_not_in_accessible_catalog',
  message: 'The \'gpt-6.2-sol\' model is not supported when using Codex with a ChatGPT account.',
  type:    'invalid_request_error',
} });
const cliText = `unexpected status 400 Bad Request: ${ body }`;
const clearMessage = 'The model \'gpt-6.2-sol\' isn\'t available on the connected ChatGPT account. Choose another Codex model.';
const policy = new ModelRecoveryPolicy();
const noVault = { failureSince: () => undefined, waitUntilAvailable: async() => true };

describe('Codex model not on the connected ChatGPT account', () => {
  it('runs the CLI exactly once and surfaces the model by name', async() => {
    // risk: a permanent account-level refusal burning retries and reading as an outage
    const operation = vi.fn(async() => { throw new CliFaultError('process_exit', `Codex: ${ cliText }`) });
    const error = await runWithCliFaultRecovery('Codex', operation, { canRetry: () => true, backoffMs: 0, vaultGate: noVault }).catch(e => e);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(ModelUnavailable);
    expect(error.message).toBe(clearMessage);
    expect(error.model).toBe('gpt-6.2-sol');
  });

  it('is not hidden behind a provider-bridge denial wrapper', async() => {
    // risk: the provider's real answer replaced by "Sulla's provider bridge refused this model request ... 502"
    const denied = `Codex: unexpected status 502: Provider bridge request denied (provider_upstream_error) ${ body }`;
    const operation = vi.fn(async() => { throw new CliFaultError('process_exit', denied) });
    const error = await runWithCliFaultRecovery('Codex', operation, { canRetry: () => true, backoffMs: 0, vaultGate: noVault }).catch(e => e);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(error).not.toBeInstanceOf(ProviderBridgeDeniedFailure);
    expect(error.message).toBe(clearMessage);
  });

  it('stops model routing: no same-model retries, no fallback, never an infrastructure outage', () => {
    // risk: routing retrying the same refused model 3x and blaming Sulla's bridge
    for (const error of [
      new CliFaultError('process_exit', `Codex: ${ cliText }`),
      new ProviderBridgeDeniedFailure(new Error(`Provider bridge request denied: ${ cliText }`)),
    ]) {
      const recovery = classifyLLMFailure(error);
      expect(recovery.kind).toBe('model_unavailable');
      expect(recovery.userMessage).toBe(clearMessage);
      expect(policy.additionalAttempts(recovery)).toBe(0);
      expect(policy.canAdvance(recovery)).toBe(false);
    }
  });

  it('types the raw CLI error line as a permanent ModelUnavailable failure, even with a 5xx status in the text', () => {
    // risk: the legacy classifier calling this Unknown/Transient so the Codex runner retries it
    const fromBadRequest = legacyProviderFailure('codex', cliText);
    const fromGateway = legacyProviderFailure('codex', `unexpected status 502 Bad Gateway: ${ body }`);
    expect(fromBadRequest).toBeInstanceOf(ModelUnavailable);
    expect(fromGateway).toBeInstanceOf(ModelUnavailable);
    expect(isPermanentCliFailure(fromBadRequest)).toBe(true);
  });

  it('matches the ChatGPT-account wording without the error code, and omits an unsafe model name', () => {
    // risk: a reworded provider error slipping back to the generic retry path; log/UI injection via the model field
    const reworded = legacyProviderFailure('codex', 'The \'gpt-x\' model is not supported when using Codex with a ChatGPT account.');
    expect(reworded).toBeInstanceOf(ModelUnavailable);
    expect((reworded as ModelUnavailable).model).toBe('gpt-x');

    const unsafe = legacyProviderFailure('codex', 'model_not_in_accessible_catalog: The \'<script>\' model is not supported');
    expect(unsafe).toBeInstanceOf(ModelUnavailable);
    expect((unsafe as ModelUnavailable).model).toBeUndefined();
    expect(unsafe.message).toBe('The selected model isn\'t available on the connected ChatGPT account. Choose another Codex model.');
  });

  it('leaves unrelated 400s and 5xx outages on their existing paths', () => {
    // risk: over-matching turning a real outage or a bad request into a "pick another model" message
    expect(legacyProviderFailure('codex', 'unexpected status 400 Bad Request: {"error":{"code":"invalid_value","message":"bad tool schema"}}'))
      .not.toBeInstanceOf(ModelUnavailable);
    expect(classifyLLMFailure(new CliFaultError('process_exit', 'Codex: unexpected status 503: Sulla provider bridge is temporarily unavailable')).kind)
      .toBe('infrastructure');
  });
});
