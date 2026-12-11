// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ExtensionHookPayloadValidator, INVALID_EXTENSION_HOOK_PAYLOAD } from './ExtensionHookPayloadValidator';
import type {
  ActionHookName,
  ExtensionThemeContributionLease,
  ExtensionThemeContributionPayload,
  ExtensionHookPayloadSchema,
  ExtensionHookPayloads,
  HookAuditEvent,
  HookRegistryOptions,
  RegisteredExtensionHookName,
  SafeExtensionHookName,
  TransformHookName,
} from './HookRegistry';

const MAX_SAFE_HOOK_TIMEOUT_MS = 5_000;

interface SafeHookEntry {
  extensionId: string;
  hook: RegisteredExtensionHookName;
  timeoutMs?: number;
  handler: (value: Readonly<Record<string, unknown>>, signal?: AbortSignal, context?: { schema: ExtensionHookPayloadSchema }) => unknown | Promise<unknown>;
}

/** Owns schema validation, authorization fencing, and invocation for the new fail-closed hook API. */
export class ExtensionSafeHookDispatcher {
  private readonly authorizationRevisions = new Map<string, number>();
  private readonly pendingRevocations = new Map<string, number>();
  private readonly payloadValidator = new ExtensionHookPayloadValidator();

  constructor(
    private readonly options: HookRegistryOptions,
    private readonly getEntries: (hook: SafeExtensionHookName) => readonly SafeHookEntry[],
    private readonly isCurrent: (entry: SafeHookEntry) => boolean,
  ) {}

  invalidateAuthorization(extensionId: string, hook: SafeExtensionHookName): void {
    const key = this.authorizationKey(extensionId, hook);
    this.authorizationRevisions.set(key, (this.authorizationRevisions.get(key) ?? 0) + 1);
  }

  async withAuthorizationMutation<T>(
    extensionId: string,
    hook: SafeExtensionHookName,
    mutation: () => Promise<T>,
    denyWhilePending: boolean,
  ): Promise<T> {
    const key = this.authorizationKey(extensionId, hook);
    this.invalidateAuthorization(extensionId, hook);
    if (denyWhilePending) this.pendingRevocations.set(key, (this.pendingRevocations.get(key) ?? 0) + 1);
    try {
      return await mutation();
    } finally {
      this.invalidateAuthorization(extensionId, hook);
      if (denyWhilePending) {
        const remaining = (this.pendingRevocations.get(key) ?? 1) - 1;
        if (remaining > 0) this.pendingRevocations.set(key, remaining);
        else this.pendingRevocations.delete(key);
      }
    }
  }

  async runAction<K extends ActionHookName>(hook: K, payload: Readonly<ExtensionHookPayloads[K]>): Promise<void> {
    if (hook === 'on_theme_availability_changed') return;
    await this.dispatchAction(hook, payload);
  }

  /** Runs the same safe action pipeline, but never selects registrations belonging to another extension. */
  async runActionForExtension(
    hook: 'on_theme_availability_changed',
    extensionId: string,
    payload: Readonly<ExtensionHookPayloads['on_theme_availability_changed']>,
  ): Promise<void> {
    if (!extensionId) return;
    await this.dispatchAction(hook, payload, extensionId);
  }

  private async dispatchAction<K extends ActionHookName>(
    hook: K,
    payload: Readonly<ExtensionHookPayloads[K]>,
    extensionId?: string,
  ): Promise<void> {
    const entries = [...this.getEntries(hook)].filter(entry => extensionId === undefined || entry.extensionId === extensionId);
    if (!entries.length) return;
    const schema = this.options.safeSchemas?.[hook];
    if (!schema) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'schema_denied', Date.now());
      return;
    }
    if (this.payloadValidator.project(payload, schema) === INVALID_EXTENSION_HOOK_PAYLOAD) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'invalid_payload', Date.now());
      return;
    }
    for (const entry of entries) {
      const revision = this.authorizationRevision(entry);
      if (!this.isCurrent(entry) || !await this.authorize(entry) || !this.isInvocationCurrent(entry, revision)) continue;
      const isolated = this.payloadValidator.project(payload, schema);
      if (isolated === INVALID_EXTENSION_HOOK_PAYLOAD) {
        this.auditSafe(entry, 'invalid_payload', Date.now());
        continue;
      }
      await this.invoke(entry, this.payloadValidator.freeze(isolated), schema, revision);
    }
  }

  async runFilter(hook: TransformHookName, initial: unknown): Promise<{ value: unknown }> {
    let value = initial;
    const entries = [...this.getEntries(hook)];
    if (!entries.length) return { value };
    const schema = this.options.safeSchemas?.[hook];
    if (!schema) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'schema_denied', Date.now());
      return { value };
    }
    const firstProjection = this.payloadValidator.project(value, schema);
    if (firstProjection === INVALID_EXTENSION_HOOK_PAYLOAD) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'invalid_payload', Date.now());
      return { value };
    }
    let lastValidValue: unknown = firstProjection;
    for (const entry of entries) {
      const revision = this.authorizationRevision(entry);
      if (!this.isCurrent(entry) || !await this.authorize(entry) || !this.isInvocationCurrent(entry, revision)) continue;
      const isolated = this.payloadValidator.project(lastValidValue, schema);
      if (isolated === INVALID_EXTENSION_HOOK_PAYLOAD) {
        this.auditSafe(entry, 'invalid_payload', Date.now());
        continue;
      }
      const outcome = await this.invoke(entry, this.payloadValidator.freeze(isolated), schema, revision);
      if (!outcome.called || !this.isInvocationCurrent(entry, revision)) continue;
      const result = outcome.result;
      if (!result || typeof result !== 'object') continue;
      let valueDescriptor: PropertyDescriptor | undefined;
      try {
        valueDescriptor = Object.getOwnPropertyDescriptor(result, 'value');
      } catch {
        this.auditSafe(entry, 'invalid_result', Date.now());
        continue;
      }
      if (!valueDescriptor) continue;
      if (!Object.prototype.hasOwnProperty.call(valueDescriptor, 'value')) {
        this.auditSafe(entry, 'invalid_result', Date.now());
        continue;
      }
      const candidate = this.payloadValidator.project(valueDescriptor.value, schema);
      if (candidate === INVALID_EXTENSION_HOOK_PAYLOAD) {
        this.auditSafe(entry, 'invalid_result', Date.now());
        continue;
      }
      lastValidValue = this.payloadValidator.preserveImmutable(candidate, lastValidValue, schema);
      value = lastValidValue;
    }
    return { value };
  }

  /** Filter one provider's themes without exposing another provider's state or return payload. */
  async filterThemeContributionsForExtension(
    extensionId: string,
    initial: Readonly<ExtensionThemeContributionPayload>,
  ): Promise<ExtensionThemeContributionLease | undefined> {
    const entries = [...this.getEntries('theme_contributions')].filter(entry => entry.extensionId === extensionId);
    if (entries.length !== 1) return undefined;

    const [entry] = entries;
    // Theme contributions reuse the existing, user-granted availability action permission.
    const grantHook: SafeExtensionHookName = 'on_theme_availability_changed';
    const started = Date.now();
    const schema = this.options.safeSchemas?.theme_contributions;
    if (!schema) {
      if (this.isCurrent(entry)) this.auditSafe(entry, 'schema_denied', started);
      return undefined;
    }

    const initialProjection = this.payloadValidator.project(initial, schema);
    if (initialProjection === INVALID_EXTENSION_HOOK_PAYLOAD) {
      if (this.isCurrent(entry)) this.auditSafe(entry, 'invalid_payload', started);
      return undefined;
    }

    const revision = this.authorizationRevision(entry, grantHook);
    if (!this.isCurrent(entry) || !await this.authorize(entry, grantHook) || !this.isInvocationCurrent(entry, revision, grantHook)) return undefined;

    const isolated = this.payloadValidator.project(initialProjection, schema);
    if (isolated === INVALID_EXTENSION_HOOK_PAYLOAD) {
      this.auditSafe(entry, 'invalid_payload', started);
      return undefined;
    }
    const outcome = await this.invoke(entry, this.payloadValidator.freeze(isolated), schema, revision, grantHook);
    if (!this.isInvocationCurrent(entry, revision, grantHook) || !await this.authorize(entry, grantHook) || !this.isInvocationCurrent(entry, revision, grantHook)) return undefined;
    if (!outcome.called || !outcome.result || typeof outcome.result !== 'object') {
      this.auditSafe(entry, 'invalid_result', started);
      return undefined;
    }

    let valueDescriptor: PropertyDescriptor | undefined;
    try {
      valueDescriptor = Object.getOwnPropertyDescriptor(outcome.result, 'value');
    } catch {
      this.auditSafe(entry, 'invalid_result', started);
      return undefined;
    }
    if (!valueDescriptor || !Object.prototype.hasOwnProperty.call(valueDescriptor, 'value')) {
      this.auditSafe(entry, 'invalid_result', started);
      return undefined;
    }
    const candidate = this.projectThemeContributionReturn(valueDescriptor.value, schema);
    if (!candidate) {
      this.auditSafe(entry, 'invalid_result', started);
      return undefined;
    }

    const value: Record<string, unknown> = { themes: [...candidate] };
    const isCurrent = () => this.isInvocationCurrent(entry, revision, grantHook);
    if (!isCurrent() || !await this.authorize(entry, grantHook) || !isCurrent()) return undefined;
    return {
      // Provider identity is copied from the active registration, never from the untrusted return value.
      providerId: entry.extensionId,
      value: this.payloadValidator.freeze(value) as Readonly<ExtensionThemeContributionPayload>,
      isCurrent,
      validateCurrent: async() => isCurrent() && await this.authorize(entry, grantHook) && isCurrent(),
    };
  }

  /** Project each palette independently so one malformed extension item cannot hide its valid siblings. */
  private projectThemeContributionReturn(value: unknown, schema: ExtensionHookPayloadSchema): readonly unknown[] | undefined {
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !this.isPlainRecord(value)) return undefined;
      const keys = Reflect.ownKeys(value);
      if (keys.length !== 1 || keys[0] !== 'themes') return undefined;
      const themesDescriptor = Object.getOwnPropertyDescriptor(value, 'themes');
      if (!themesDescriptor?.enumerable || !Object.prototype.hasOwnProperty.call(themesDescriptor, 'value')) return undefined;

      const themesValue = themesDescriptor.value;
      if (!Array.isArray(themesValue) || Object.getPrototypeOf(themesValue) !== Array.prototype) return undefined;
      const lengthDescriptor = Object.getOwnPropertyDescriptor(themesValue, 'length');
      if (!lengthDescriptor || !Object.prototype.hasOwnProperty.call(lengthDescriptor, 'value')) return undefined;
      const length = lengthDescriptor.value;
      if (!Number.isInteger(length) || length < 0 || length > 8) return undefined;
      const themeKeys = Reflect.ownKeys(themesValue);
      if (themeKeys.length !== length + 1 || !themeKeys.includes('length')) return undefined;

      const projected: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(themesValue, String(index));
        if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) continue;
        // The outer themes array is already bounded above. Project each palette at its
        // item schema root so the transport envelope does not consume its depth budget.
        const themesSchema = schema.fields.themes;
        if (!themesSchema || themesSchema.type !== 'array' || themesSchema.items.type !== 'object') return undefined;
        const paletteSchema: ExtensionHookPayloadSchema = {
          type: 'object', fields: themesSchema.items.fields,
          ...(schema.maxBytes === undefined ? {} : { maxBytes: schema.maxBytes }),
        };
        const candidate = this.payloadValidator.project(descriptor.value, paletteSchema);
        if (candidate === INVALID_EXTENSION_HOOK_PAYLOAD) continue;
        projected.push(candidate);
      }
      return projected;
    } catch {
      return undefined;
    }
  }

  private isPlainRecord(value: object): boolean {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  private async authorize(
    entry: SafeHookEntry,
    grantHook: SafeExtensionHookName = entry.hook as SafeExtensionHookName,
  ): Promise<boolean> {
    const started = Date.now();
    const registrationHook = entry.hook as SafeExtensionHookName;
    if (this.pendingRevocations.has(this.authorizationKey(entry.extensionId, grantHook))) {
      this.auditSafe(entry, 'permission_denied', started);
      return false;
    }
    try {
      if (!this.options.safeEnabled || !await this.options.safeEnabled(entry.extensionId, registrationHook)) {
        this.auditSafe(entry, 'permission_denied', started);
        return false;
      }
      if (!this.options.safeGranted || !await this.options.safeGranted(entry.extensionId, grantHook)) {
        this.auditSafe(entry, 'permission_denied', started);
        return false;
      }
      return true;
    } catch {
      this.auditSafe(entry, 'error', started);
      return false;
    }
  }

  private async invoke(
    entry: SafeHookEntry,
    payload: Readonly<Record<string, unknown>>,
    schema: ExtensionHookPayloadSchema,
    revision: number,
    authorizationHook: SafeExtensionHookName = entry.hook as SafeExtensionHookName,
  ): Promise<{ called: boolean; result?: unknown }> {
    const started = Date.now();
    const timeout = this.safeTimeout(entry.timeoutMs);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutResult = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('SAFE_HOOK_TIMEOUT'));
      }, timeout);
    });
    try {
      const result = await Promise.race([Promise.resolve().then(() => {
        if (!this.isInvocationCurrent(entry, revision, authorizationHook)) return undefined;
        return entry.handler(payload, controller.signal, { schema });
      }), timeoutResult]);
      if (!this.isInvocationCurrent(entry, revision, authorizationHook)) return { called: false };
      this.auditSafe(entry, 'ok', started);
      return { called: true, result };
    } catch (error) {
      this.auditSafe(entry, error instanceof Error && error.message === 'SAFE_HOOK_TIMEOUT' ? 'timeout' : 'error', started);
      return { called: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private authorizationKey(extensionId: string, hook: SafeExtensionHookName): string {
    return JSON.stringify([extensionId, hook]);
  }

  private authorizationRevision(
    entry: SafeHookEntry,
    authorizationHook: SafeExtensionHookName = entry.hook as SafeExtensionHookName,
  ): number {
    return this.authorizationRevisions.get(this.authorizationKey(entry.extensionId, authorizationHook)) ?? 0;
  }

  private isInvocationCurrent(
    entry: SafeHookEntry,
    revision: number,
    authorizationHook: SafeExtensionHookName = entry.hook as SafeExtensionHookName,
  ): boolean {
    return this.isCurrent(entry) && this.authorizationRevision(entry, authorizationHook) === revision;
  }

  private safeTimeout(timeoutMs?: number): number {
    const configured = timeoutMs ?? this.options.defaultTimeoutMs ?? 1_000;
    if (!Number.isFinite(configured)) return 1_000;
    return Math.min(MAX_SAFE_HOOK_TIMEOUT_MS, Math.max(1, Math.floor(configured)));
  }

  private auditSafe(entry: SafeHookEntry, outcome: HookAuditEvent['outcome'], started: number): void {
    const event: HookAuditEvent = {
      extensionId: entry.extensionId,
      hook: entry.hook,
      outcome,
      durationMs: Date.now() - started,
      timestamp: Date.now(),
    };
    try { this.options.audit?.(event) } catch { /* audit sinks never affect core */ }
    try { console.info('[ExtensionHookAudit]', JSON.stringify(event)) } catch { /* best-effort */ }
  }
}
