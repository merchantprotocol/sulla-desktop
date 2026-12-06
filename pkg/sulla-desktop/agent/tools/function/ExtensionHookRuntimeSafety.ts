// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { isSafeExtensionHookName, isValidExtensionHookPayload } from '../../extensions/HookRegistry';
import type { ExtensionHookPayloadSchema } from '../../extensions/HookRegistry';

export const MAX_SAFE_HOOK_BYTES = 16_384;
const SAFE_HOOK_CLEANUP_TIMEOUT_MS = 1_000;

/** Validates host-approved callback input before entering the untrusted runtime. */
export class ExtensionHookFunctionRunPolicy {
  allows(input: { slug: string; inputs?: Record<string, unknown> }, signal?: AbortSignal, payloadSchema?: ExtensionHookPayloadSchema): boolean {
    const inputs = input.inputs;
    if (!inputs || signal?.aborted || typeof input.slug !== 'string' || input.slug.length < 1 || input.slug.length > 128) return false;
    const inputPrototype = Object.getPrototypeOf(inputs);
    if (inputPrototype !== Object.prototype && inputPrototype !== null) return false;
    const ownKeys = Reflect.ownKeys(inputs);
    const keys = ownKeys.filter((key): key is string => typeof key === 'string');
    if (keys.length !== ownKeys.length) return false;
    keys.sort();
    if (keys.length !== 2 || keys[0] !== 'hook' || keys[1] !== 'payload') return false;
    const hookDescriptor = Object.getOwnPropertyDescriptor(inputs, 'hook');
    const payloadDescriptor = Object.getOwnPropertyDescriptor(inputs, 'payload');
    if (!this.isEnumerableDataProperty(hookDescriptor) || !this.isEnumerableDataProperty(payloadDescriptor)) return false;
    const hook = hookDescriptor.value;
    if (!isSafeExtensionHookName(hook)) return false;
    const payload = payloadDescriptor.value;
    const schema: ExtensionHookPayloadSchema = payloadSchema ?? { type: 'object', fields: {} };
    return isValidExtensionHookPayload(payload, schema);
  }

  responseText(): string { return 'Extension hook callback failed' }

  private isEnumerableDataProperty(descriptor: PropertyDescriptor | undefined): descriptor is PropertyDescriptor & { value: unknown } {
    return descriptor !== undefined && descriptor.enumerable === true
      && Object.prototype.hasOwnProperty.call(descriptor, 'value');
  }
}

/** Validates the JSON envelopes returned by the safe-mode runtime endpoints. */
export class ExtensionHookRuntimeEnvelopeValidator {
  isLoadResult(value: unknown): value is { entrypoint: string; version: string } {
    if (!this.isRecord(value)) return false;
    return typeof value.entrypoint === 'string' && value.entrypoint.length > 0
      && typeof value.version === 'string' && value.version.length > 0;
  }

  isInvokeResult(value: unknown): value is { outputs: Record<string, unknown>; duration_ms?: number } {
    if (!this.isRecord(value) || !Object.prototype.hasOwnProperty.call(value, 'outputs') || !this.isRecord(value.outputs)) return false;
    return !Object.prototype.hasOwnProperty.call(value, 'duration_ms')
      || (typeof value.duration_ms === 'number' && Number.isFinite(value.duration_ms) && value.duration_ms >= 0);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }
}

type RuntimePost = (
  url: string,
  body: unknown,
  options?: { signal?: AbortSignal; maxRequestBytes?: number; maxResponseBytes?: number; safeErrors?: boolean },
) => Promise<unknown>;

/** Performs independently bounded unloads after failed, malformed, or aborted safe callbacks. */
export class ExtensionHookRuntimeCleanup {
  private mayBeLoaded = false;

  constructor(private readonly postRuntime: RuntimePost) {}

  markMayBeLoaded(): void { this.mayBeLoaded = true }

  async unload(runtimeUrl: string | undefined, runtimeContainerPath: string | null, slug: string, version: string): Promise<void> {
    if (!this.mayBeLoaded || !runtimeContainerPath || !runtimeUrl) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const unload = this.postRuntime(`${ runtimeUrl }/unload`, { name: slug, version }, {
        signal: controller.signal,
        maxRequestBytes: MAX_SAFE_HOOK_BYTES,
        maxResponseBytes: MAX_SAFE_HOOK_BYTES,
        safeErrors: true,
      }).then(() => undefined, () => undefined);
      const timeout = new Promise<void>(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve();
        }, SAFE_HOOK_CLEANUP_TIMEOUT_MS);
      });
      await Promise.race([unload, timeout]);
    } catch {
      // Safe cleanup never exposes callback/runtime text or delays the host indefinitely.
    } finally {
      if (timer) clearTimeout(timer);
      this.mayBeLoaded = false;
    }
  }
}
