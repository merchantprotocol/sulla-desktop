// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Stable Extension Contract v1 hook runtime. Legacy hooks never receive vault material. */
export const EXTENSION_HOOKS = {
  before_tool_call: 'filter', after_tool_call: 'action', before_model_call: 'filter', after_model_response: 'action',
  on_user_message: 'action', on_memory_write: 'action', on_workflow_node_start: 'action', on_workflow_node_finish: 'action',
  on_agent_job_start: 'action', on_agent_job_finish: 'action',
} as const;

/** New hooks are kept out of the v1 hook list used by existing permissions/UI consumers. */
export const ACTION_HOOKS = {
  on_chat_message_committed: 'action', on_agent_job_terminal: 'action',
} as const;
export const TRANSFORM_HOOKS = {
  workflow_input: 'filter', tool_result_for_consumer: 'filter',
} as const;
export const REGISTERED_EXTENSION_HOOKS = { ...EXTENSION_HOOKS, ...ACTION_HOOKS, ...TRANSFORM_HOOKS } as const;

/** Existing v1 type: intentionally unchanged for existing callers. */
export type ExtensionHookName = keyof typeof EXTENSION_HOOKS;
export type ActionHookName = keyof typeof ACTION_HOOKS;
export type TransformHookName = keyof typeof TRANSFORM_HOOKS;
export type SafeExtensionHookName = ActionHookName | TransformHookName;
export type RegisteredExtensionHookName = ExtensionHookName | SafeExtensionHookName;

/**
 * No new public event fields have been approved yet. Keep each DTO structurally empty
 * until its owning consumer defines and approves a field allowlist.
 */
export type ExtensionHookPayloads = {
  [K in SafeExtensionHookName]: Readonly<Record<string, never>>
};

export interface HookDecision<T> { value: T; denied?: boolean; reason?: string }
export interface HookAuditEvent {
  extensionId: string;
  hook: RegisteredExtensionHookName;
  outcome: 'ok'|'denied'|'error'|'timeout'|'permission_denied'|'schema_denied'|'invalid_payload'|'invalid_result';
  durationMs: number;
  timestamp: number;
  detail?: string;
}
export interface HookRegistration<T = unknown> {
  extensionId: string;
  hook: RegisteredExtensionHookName;
  priority?: number;
  timeoutMs?: number;
  handler: (value: Readonly<T>, signal?: AbortSignal, context?: SafeHookInvocationContext) => unknown | Promise<unknown>;
}

export type HookPayloadSchemaNode =
  | { type: 'string'; maxLength?: number; values?: readonly string[]; mutable?: boolean; optional?: boolean }
  | { type: 'number'; integer?: boolean; mutable?: boolean; optional?: boolean }
  | { type: 'boolean'; mutable?: boolean; optional?: boolean }
  | { type: 'null'; mutable?: boolean; optional?: boolean }
  | { type: 'array'; items: HookPayloadSchemaNode; maxItems?: number; mutable?: boolean; optional?: boolean }
  | { type: 'object'; fields: Readonly<Record<string, HookPayloadSchemaNode>>; mutable?: boolean; optional?: boolean };
export interface ExtensionHookPayloadSchema {
  type: 'object';
  fields: Readonly<Record<string, HookPayloadSchemaNode>>;
  maxBytes?: number;
}
export interface SafeHookInvocationContext { schema: ExtensionHookPayloadSchema }
export type ExtensionHookPayloadSchemas = Partial<Record<SafeExtensionHookName, ExtensionHookPayloadSchema>>;

export interface HookRegistryOptions {
  /** Existing v1 permission callback signature; unchanged for old hook consumers. */
  granted?: (extensionId: string, hook: ExtensionHookName) => boolean | Promise<boolean>;
  /** New hooks have their own exact grant check and default-deny independently of v1 callbacks. */
  safeGranted?: (extensionId: string, hook: SafeExtensionHookName) => boolean | Promise<boolean>;
  /** New hooks require an enabled check at every callback invocation; missing means deny. */
  safeEnabled?: (extensionId: string, hook: SafeExtensionHookName) => boolean | Promise<boolean>;
  /** Only explicitly configured schemas can dispatch new hooks. The production singleton has none. */
  safeSchemas?: ExtensionHookPayloadSchemas;
  audit?: (event: HookAuditEvent) => void;
  defaultTimeoutMs?: number;
}

const SECRET_KEY = /(?:secret|token|password|credential|api[_-]?key|private[_-]?key|authorization|cookie)/i;
const REDACTED = '[REDACTED]';
const MAX_SAFE_HOOK_TIMEOUT_MS = 5_000;
const MAX_SAFE_HOOK_DEPTH = 8;
const MAX_SAFE_HOOK_NODES = 256;
const MAX_SAFE_HOOK_ARRAY_ITEMS = 64;
const MAX_SAFE_HOOK_STRING_LENGTH = 4_096;
const MAX_SAFE_HOOK_BYTES = 16_384;
const INVALID = Symbol('invalid-extension-hook-payload');

export function isRegisteredExtensionHookName(value: unknown): value is RegisteredExtensionHookName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REGISTERED_EXTENSION_HOOKS, value);
}
export function isSafeExtensionHookName(value: unknown): value is SafeExtensionHookName {
  return typeof value === 'string' && (Object.prototype.hasOwnProperty.call(ACTION_HOOKS, value) || Object.prototype.hasOwnProperty.call(TRANSFORM_HOOKS, value));
}
export function isActionHookName(value: unknown): value is ActionHookName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ACTION_HOOKS, value);
}
export function isTransformHookName(value: unknown): value is TransformHookName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TRANSFORM_HOOKS, value);
}

export function redactHookPayload<T>(input: T): T {
  const seen = new WeakSet<object>();
  const walk = (value: any): any => {
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.map(walk);
    return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, SECRET_KEY.test(key) ? REDACTED : walk(val)]));
  };
  return walk(input);
}

/** Restore protected fields from core input. A hook can neither read nor replace them. */
function restoreRedacted<T>(candidate: T, original: T): T {
  const walk = (next: any, source: any, key?: string): any => {
    if (key && SECRET_KEY.test(key)) return source;
    if (next === REDACTED) return source;
    if (Array.isArray(next) && Array.isArray(source)) return next.map((item, i) => walk(item, source[i]));
    if (next && source && typeof next === 'object' && typeof source === 'object') {
      return Object.fromEntries(Object.entries(next).map(([childKey, value]) => [childKey, walk(value, source[childKey], childKey)]));
    }
    return next;
  };
  return walk(candidate, original);
}

interface RegisteredHook extends HookRegistration<any> {
  registrationId: number;
  declarationKey?: string;
  leases: number;
}

/** Builds independent JSON projections and enforces exact schemas and global size/depth limits. */
class ExtensionHookPayloadValidator {
  project(value: unknown, schema: ExtensionHookPayloadSchema): unknown | typeof INVALID {
    try {
      if (!schema || schema.type !== 'object' || !schema.fields || typeof schema.fields !== 'object') return INVALID;
      const maxBytes = schema.maxBytes === undefined ? MAX_SAFE_HOOK_BYTES : schema.maxBytes;
      if (!Number.isInteger(maxBytes) || maxBytes < 1) return INVALID;
      if (Object.keys(schema.fields).some(key => !key || key === '__proto__' || key === 'constructor' || key === 'prototype')) return INVALID;
      const state = { nodes: 0, seen: new WeakSet<object>() };
      const result = this.cloneObject(value, schema.fields, state, 0);
      if (result === INVALID) return INVALID;
      const encoded = JSON.stringify(result);
      if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > Math.min(MAX_SAFE_HOOK_BYTES, maxBytes)) return INVALID;
      return result;
    } catch {
      return INVALID;
    }
  }

  freeze<T>(value: T): Readonly<T> {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value as Record<string, unknown>)) this.freeze(child);
      Object.freeze(value);
    }
    return value;
  }

  preserveImmutable(candidate: any, original: any, schema: ExtensionHookPayloadSchema): unknown {
    const mergeObject = (next: any, previous: any, fields: Readonly<Record<string, HookPayloadSchemaNode>>): Record<string, unknown> => {
      const result: Record<string, unknown> = {};
      for (const [key, node] of Object.entries(fields)) {
        const hasNext = next && Object.prototype.hasOwnProperty.call(next, key);
        const hasPrevious = previous && Object.prototype.hasOwnProperty.call(previous, key);
        if (!hasNext && !hasPrevious) continue;
        if (!hasNext || !node.mutable) {
          if (hasPrevious) result[key] = previous[key];
          continue;
        }
        const nextValue = next[key];
        const previousValue = hasPrevious ? previous[key] : undefined;
        if (node.type === 'object' && nextValue && typeof nextValue === 'object' && previousValue && typeof previousValue === 'object') {
          result[key] = mergeObject(nextValue, previousValue, node.fields);
        } else {
          result[key] = nextValue;
        }
      }
      return result;
    };
    return mergeObject(candidate, original, schema.fields);
  }

  private cloneObject(
    value: unknown,
    fields: Readonly<Record<string, HookPayloadSchemaNode>>,
    state: { nodes: number; seen: WeakSet<object> },
    depth: number,
  ): Record<string, unknown> | typeof INVALID {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > MAX_SAFE_HOOK_DEPTH || !this.isPlainObject(value)) return INVALID;
    if (state.seen.has(value)) return INVALID;
    state.seen.add(value);
    state.nodes++;
    if (state.nodes > MAX_SAFE_HOOK_NODES) return INVALID;
    const own = this.readOwnDataProperties(value);
    if (own === INVALID) return INVALID;
    const allowed = new Set(Object.keys(fields));
    if (Object.keys(own).some(key => !allowed.has(key))) return INVALID;
    const clone: Record<string, unknown> = {};
    for (const [key, schema] of Object.entries(fields)) {
      if (!Object.prototype.hasOwnProperty.call(own, key)) {
        if (!schema.optional) return INVALID;
        continue;
      }
      const cloned = this.cloneNode(own[key], schema, state, depth + 1);
      if (cloned === INVALID) return INVALID;
      clone[key] = cloned;
    }
    state.seen.delete(value);
    return clone;
  }

  private cloneNode(
    value: unknown,
    schema: HookPayloadSchemaNode,
    state: { nodes: number; seen: WeakSet<object> },
    depth: number,
  ): unknown | typeof INVALID {
    if (depth > MAX_SAFE_HOOK_DEPTH) return INVALID;
    state.nodes++;
    if (state.nodes > MAX_SAFE_HOOK_NODES) return INVALID;
    switch (schema.type) {
      case 'string':
        if (typeof value !== 'string' || value.length > Math.min(MAX_SAFE_HOOK_STRING_LENGTH, schema.maxLength ?? MAX_SAFE_HOOK_STRING_LENGTH)) return INVALID;
        if (schema.values && !schema.values.includes(value)) return INVALID;
        return value;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value) || (schema.integer && !Number.isInteger(value))) return INVALID;
        return value;
      case 'boolean': return typeof value === 'boolean' ? value : INVALID;
      case 'null': return value === null ? null : INVALID;
      case 'array': {
        if (!Array.isArray(value) || value.length > Math.min(MAX_SAFE_HOOK_ARRAY_ITEMS, schema.maxItems ?? MAX_SAFE_HOOK_ARRAY_ITEMS)) return INVALID;
        if (Reflect.ownKeys(value).length !== value.length + 1 || Object.keys(value).length !== value.length) return INVALID;
        if (state.seen.has(value)) return INVALID;
        state.seen.add(value);
        const result: unknown[] = [];
        for (const item of value) {
          const cloned = this.cloneNode(item, schema.items, state, depth + 1);
          if (cloned === INVALID) return INVALID;
          result.push(cloned);
        }
        state.seen.delete(value);
        return result;
      }
      case 'object': return this.cloneObject(value, schema.fields, state, depth + 1);
      default: return INVALID;
    }
  }

  private isPlainObject(value: object): boolean {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  private readOwnDataProperties(value: object): Record<string, unknown> | typeof INVALID {
    if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype')) return INVALID;
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value) as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return INVALID;
      result[key] = descriptor.value;
    }
    return result;
  }
}

/** Revalidate a hook payload at the structured-function boundary using the trusted host schema. */
export function isValidExtensionHookPayload(value: unknown, schema: ExtensionHookPayloadSchema): boolean {
  return new ExtensionHookPayloadValidator().project(value, schema) !== INVALID;
}

/**
 * Dispatcher for both the stable v1 contract and the new non-authorizing contract.
 * Legacy methods retain their historical semantics; new hooks take a separate fail-closed path.
 */
export class HookRegistry {
  private entries = new Map<RegisteredExtensionHookName, RegisteredHook[]>();
  private registrationSequence = 0;
  private authorizationRevisions = new Map<string, number>();
  private readonly safePayloadValidator = new ExtensionHookPayloadValidator();

  constructor(private readonly options: HookRegistryOptions = {}) {}

  register<T>(registration: HookRegistration<T>): () => void {
    if (!isRegisteredExtensionHookName(registration.hook)) throw new Error(`Unknown extension hook: ${ registration.hook }`);
    const entry = this.addRegistration(this.entries, registration);
    return this.createDisposer(entry);
  }

  /** Atomically replace the loader snapshot after it has successfully read enabled functions. */
  replaceAll(registrations: readonly HookRegistration[]): void {
    const next = new Map<RegisteredExtensionHookName, RegisteredHook[]>();
    for (const registration of registrations) {
      if (!isRegisteredExtensionHookName(registration.hook)) throw new Error(`Unknown extension hook: ${ registration.hook }`);
      this.addRegistration(next, registration);
    }
    this.entries = next;
  }

  clear(): void { this.entries = new Map() }

  /** Invalidate pending safe-hook authorization checks after an exact grant changes. */
  invalidateAuthorization(extensionId: string, hook: SafeExtensionHookName): void {
    const key = JSON.stringify([extensionId, hook]);
    this.authorizationRevisions.set(key, (this.authorizationRevisions.get(key) ?? 0) + 1);
  }

  async runAction<K extends ActionHookName>(hook: K, payload: Readonly<ExtensionHookPayloads[K]>): Promise<void>;
  async runAction<T>(hook: ExtensionHookName, payload: T): Promise<void>;
  async runAction(hook: RegisteredExtensionHookName, payload: unknown): Promise<void> {
    if (isActionHookName(hook)) {
      await this.runSafeAction(hook, payload);
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(EXTENSION_HOOKS, hook)) return;
    for (const entry of this.entries.get(hook) ?? []) await this.invokeLegacy(entry, redactHookPayload(payload));
  }

  async runFilter<K extends TransformHookName>(hook: K, initial: Readonly<ExtensionHookPayloads[K]>): Promise<{ value: ExtensionHookPayloads[K] }>;
  async runFilter<T>(hook: ExtensionHookName, initial: T): Promise<HookDecision<T>>;
  async runFilter<T>(hook: RegisteredExtensionHookName, initial: T): Promise<HookDecision<T> | { value: T }> {
    if (isTransformHookName(hook)) return await this.runSafeFilter(hook, initial) as { value: T };
    if (!Object.prototype.hasOwnProperty.call(EXTENSION_HOOKS, hook)) return { value: initial };
    const entries = this.entries.get(hook) ?? [];
    // Critical identity path: core data is not cloned or redacted when no hook can run.
    if (entries.length === 0) return { value: initial };
    let value = initial;
    for (const entry of entries) {
      const outcome = await this.invokeLegacy(entry, redactHookPayload(value));
      if (!outcome.called) continue;
      const result = outcome.result as any;
      if (result?.denied === true || result?.allow === false) return { value, denied: true, reason: String(result.reason || `Denied by ${ entry.extensionId }`) };
      // Filter hooks replace the payload only through the explicit decision envelope.
      // An empty object is a no-op, not a replacement payload.
      const candidate = result && typeof result === 'object' && 'value' in result ? result.value : undefined;
      if (candidate !== undefined) value = restoreRedacted(candidate, value);
    }
    return { value };
  }

  private addRegistration(target: Map<RegisteredExtensionHookName, RegisteredHook[]>, registration: HookRegistration<any>): RegisteredHook {
    if (isSafeExtensionHookName(registration.hook)) {
      if (registration.priority !== undefined && (!Number.isInteger(registration.priority) || registration.priority < 0)) {
        throw new Error('Invalid extension hook priority');
      }
      if (registration.timeoutMs !== undefined && (!Number.isFinite(registration.timeoutMs) || registration.timeoutMs < 1)) {
        throw new Error('Invalid extension hook timeout');
      }
    }
    const list = target.get(registration.hook) ?? [];
    const declarationKey = isSafeExtensionHookName(registration.hook) ? this.declarationKey(registration) : undefined;
    const duplicate = declarationKey ? list.find(entry => entry.declarationKey === declarationKey) : undefined;
    if (duplicate) {
      duplicate.leases++;
      return duplicate;
    }
    const entry: RegisteredHook = { ...registration, registrationId: ++this.registrationSequence, declarationKey, leases: 1 };
    list.push(entry);
    list.sort((left, right) => (left.priority ?? 10) - (right.priority ?? 10) || left.registrationId - right.registrationId);
    target.set(registration.hook, list);
    return entry;
  }

  private declarationKey(registration: HookRegistration<any>): string {
    return JSON.stringify([
      registration.extensionId,
      registration.hook,
      registration.priority === undefined ? ['omitted'] : ['set', registration.priority],
      registration.timeoutMs === undefined ? ['omitted'] : ['set', registration.timeoutMs],
    ]);
  }

  private createDisposer(entry: RegisteredHook): () => void {
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const list = this.entries.get(entry.hook);
      if (!list?.some(current => current.registrationId === entry.registrationId)) return;
      if (entry.declarationKey && entry.leases > 1) {
        entry.leases--;
        return;
      }
      this.removeEntry(entry);
    };
  }

  private removeEntry(entry: RegisteredHook): void {
    const list = this.entries.get(entry.hook);
    if (!list) return;
    const next = list.filter(current => current.registrationId !== entry.registrationId);
    if (next.length) this.entries.set(entry.hook, next);
    else this.entries.delete(entry.hook);
  }

  private isCurrent(entry: RegisteredHook): boolean {
    return this.entries.get(entry.hook)?.some(current => current.registrationId === entry.registrationId) === true;
  }

  private authorizationKey(extensionId: string, hook: SafeExtensionHookName): string {
    return JSON.stringify([extensionId, hook]);
  }

  private authorizationRevision(entry: RegisteredHook): number {
    return this.authorizationRevisions.get(this.authorizationKey(entry.extensionId, entry.hook as SafeExtensionHookName)) ?? 0;
  }

  private isInvocationCurrent(entry: RegisteredHook, authorizationRevision: number): boolean {
    return this.isCurrent(entry) && this.authorizationRevision(entry) === authorizationRevision;
  }

  private async runSafeAction(hook: ActionHookName, payload: unknown): Promise<void> {
    const entries = [...(this.entries.get(hook) ?? [])];
    if (!entries.length) return;
    const schema = this.options.safeSchemas?.[hook];
    if (!schema) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'schema_denied', Date.now());
      return;
    }
    if (this.safePayloadValidator.project(payload, schema) === INVALID) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'invalid_payload', Date.now());
      return;
    }
    for (const entry of entries) {
      const authorizationRevision = this.authorizationRevision(entry);
      if (!this.isCurrent(entry) || !await this.authorizeSafe(entry) || !this.isInvocationCurrent(entry, authorizationRevision)) continue;
      const isolated = this.safePayloadValidator.project(payload, schema);
      if (isolated === INVALID) {
        this.auditSafe(entry, 'invalid_payload', Date.now());
        continue;
      }
      await this.invokeSafe(entry, this.safePayloadValidator.freeze(isolated), schema, authorizationRevision);
    }
  }

  private async runSafeFilter(hook: TransformHookName, initial: unknown): Promise<{ value: unknown }> {
    let value = initial;
    const entries = [...(this.entries.get(hook) ?? [])];
    if (!entries.length) return { value };
    const schema = this.options.safeSchemas?.[hook];
    if (!schema) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'schema_denied', Date.now());
      return { value };
    }
    const firstProjection = this.safePayloadValidator.project(value, schema);
    if (firstProjection === INVALID) {
      for (const entry of entries) if (this.isCurrent(entry)) this.auditSafe(entry, 'invalid_payload', Date.now());
      return { value };
    }
    value = firstProjection;
    for (const entry of entries) {
      const authorizationRevision = this.authorizationRevision(entry);
      if (!this.isCurrent(entry) || !await this.authorizeSafe(entry) || !this.isInvocationCurrent(entry, authorizationRevision)) continue;
      const isolated = this.safePayloadValidator.project(value, schema);
      if (isolated === INVALID) {
        this.auditSafe(entry, 'invalid_payload', Date.now());
        continue;
      }
      const outcome = await this.invokeSafe(entry, this.safePayloadValidator.freeze(isolated), schema, authorizationRevision);
      if (!outcome.called || !this.isInvocationCurrent(entry, authorizationRevision)) continue;
      const result = outcome.result;
      if (!result || typeof result !== 'object' || !Object.prototype.hasOwnProperty.call(result, 'value')) continue;
      const candidate = this.safePayloadValidator.project((result as { value: unknown }).value, schema);
      if (candidate === INVALID) {
        this.auditSafe(entry, 'invalid_result', Date.now());
        continue;
      }
      value = this.safePayloadValidator.preserveImmutable(candidate, value, schema);
    }
    return { value: value as unknown };
  }

  private async authorizeSafe(entry: RegisteredHook): Promise<boolean> {
    const started = Date.now();
    const hook = entry.hook as SafeExtensionHookName;
    try {
      if (!this.options.safeEnabled || !await this.options.safeEnabled(entry.extensionId, hook)) {
        this.auditSafe(entry, 'permission_denied', started);
        return false;
      }
      if (!this.options.safeGranted || !await this.options.safeGranted(entry.extensionId, hook)) {
        this.auditSafe(entry, 'permission_denied', started);
        return false;
      }
      return true;
    } catch {
      this.auditSafe(entry, 'error', started);
      return false;
    }
  }

  private async invokeSafe(
    entry: RegisteredHook,
    payload: unknown,
    schema: ExtensionHookPayloadSchema,
    authorizationRevision: number,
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
        // Removal, reload, or a grant change during async checks cannot start stale code.
        if (!this.isInvocationCurrent(entry, authorizationRevision)) return undefined;
        return entry.handler(payload, controller.signal, { schema });
      }), timeoutResult]);
      if (!this.isInvocationCurrent(entry, authorizationRevision)) return { called: false };
      this.auditSafe(entry, 'ok', started);
      return { called: true, result };
    } catch (error) {
      this.auditSafe(entry, error instanceof Error && error.message === 'SAFE_HOOK_TIMEOUT' ? 'timeout' : 'error', started);
      return { called: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private safeTimeout(timeoutMs?: number): number {
    const configured = timeoutMs ?? this.options.defaultTimeoutMs ?? 1_000;
    if (!Number.isFinite(configured)) return 1_000;
    return Math.min(MAX_SAFE_HOOK_TIMEOUT_MS, Math.max(1, Math.floor(configured)));
  }

  private async invokeLegacy(entry: RegisteredHook, payload: unknown): Promise<{ called: boolean; result?: unknown }> {
    const started = Date.now();
    // No grant provider means no permission. The exported singleton is therefore deny-by-default.
    if (!this.options.granted || !await this.options.granted(entry.extensionId, entry.hook as ExtensionHookName)) {
      this.auditLegacy(entry, 'permission_denied', started, 'Hook was not granted by the user');
      return { called: false };
    }
    const timeoutMs = Math.max(1, entry.timeoutMs ?? this.options.defaultTimeoutMs ?? 1_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve(entry.handler(payload as Readonly<unknown>)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('HOOK_TIMEOUT')), timeoutMs) }),
      ]);
      this.auditLegacy(entry, (result as any)?.denied === true || (result as any)?.allow === false ? 'denied' : 'ok', started);
      return { called: true, result };
    } catch (error) {
      const timeout = error instanceof Error && error.message === 'HOOK_TIMEOUT';
      this.auditLegacy(entry, timeout ? 'timeout' : 'error', started, timeout ? `Exceeded ${ timeoutMs }ms` : String(error));
      return { called: false };
    } finally { if (timer) clearTimeout(timer) }
  }

  private auditSafe(entry: RegisteredHook, outcome: HookAuditEvent['outcome'], started: number): void {
    this.audit(entry, outcome, started);
  }

  private auditLegacy(entry: RegisteredHook, outcome: HookAuditEvent['outcome'], started: number, detail?: string): void {
    this.audit(entry, outcome, started, detail);
  }

  private audit(entry: RegisteredHook, outcome: HookAuditEvent['outcome'], started: number, detail?: string): void {
    const event: HookAuditEvent = {
      extensionId: entry.extensionId,
      hook: entry.hook,
      outcome,
      durationMs: Date.now() - started,
      timestamp: Date.now(),
      detail,
    };
    try { this.options.audit?.(event) } catch { /* audit sinks never affect core */ }
    try { console.info('[ExtensionHookAudit]', JSON.stringify(event)) } catch { /* best-effort */ }
  }
}

async function persistedGrant(extensionId: string, hook: RegisteredExtensionHookName): Promise<boolean> {
  const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
  const grants = await SullaSettingsModel.get('extensionHookGrants', {});
  return grants?.[extensionId]?.[hook] === true;
}

/** Safe hooks are tied to enabled database function artifacts and fail closed on lookup errors. */
async function persistedFunctionEnabled(extensionId: string): Promise<boolean> {
  const prefix = 'function:';
  if (!extensionId.startsWith(prefix) || extensionId.length === prefix.length) return false;
  const { FunctionDefinitionModel } = await import('../database/models/MarketplaceArtifactModel');
  return await FunctionDefinitionModel.findBySlug(extensionId.slice(prefix.length)) !== null;
}

const AUDIT_LIMIT = 500;
const auditListeners = new Set<(event: HookAuditEvent) => void>();
export function onExtensionHookAudit(listener: (event: HookAuditEvent) => void): () => void { auditListeners.add(listener); return () => auditListeners.delete(listener) }
let auditWrite = Promise.resolve();
let pendingAudit: HookAuditEvent[] = [];
let auditTimer: ReturnType<typeof setTimeout> | undefined;
async function persistAuditEvents(events: HookAuditEvent[]): Promise<void> {
  const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
  const current = await SullaSettingsModel.get('extensionHookAuditEvents', []);
  await SullaSettingsModel.set('extensionHookAuditEvents', [...(current || []), ...events].slice(-AUDIT_LIMIT), 'json');
}
function queueAuditEvent(event: HookAuditEvent): void {
  for (const listener of auditListeners) { try { listener(event) } catch { /* listeners never affect hooks */ } }
  pendingAudit.push(event);
  if (auditTimer) return;
  auditTimer = setTimeout(() => {
    auditTimer = undefined;
    const batch = pendingAudit.splice(0);
    auditWrite = auditWrite.then(() => persistAuditEvents(batch)).catch(error => console.warn('[ExtensionHookAudit] Could not persist events', error));
  }, 1_000);
}
export async function listExtensionHookAuditEvents(): Promise<HookAuditEvent[]> {
  const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
  return await SullaSettingsModel.get('extensionHookAuditEvents', []);
}
export const extensionHooks = new HookRegistry({
  granted: persistedGrant,
  safeGranted: persistedGrant,
  safeEnabled: persistedFunctionEnabled,
  audit: queueAuditEvent,
});

/** Persist the user's install/first-use decision for one extension hook. */
export async function setExtensionHookGrant(extensionId: string, hook: RegisteredExtensionHookName, granted: boolean): Promise<void> {
  if (isSafeExtensionHookName(hook)) extensionHooks.invalidateAuthorization(extensionId, hook);
  const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
  const grants = await SullaSettingsModel.get('extensionHookGrants', {});
  await SullaSettingsModel.set('extensionHookGrants', {
    ...(grants || {}),
    [extensionId]: { ...(grants?.[extensionId] || {}), [hook]: granted },
  }, 'json');
}
