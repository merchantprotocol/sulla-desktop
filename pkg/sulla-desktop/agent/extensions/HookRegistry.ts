// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ExtensionSafeHookDispatcher } from './ExtensionSafeHookDispatcher';
export { isValidExtensionHookPayload } from './ExtensionHookPayloadValidator';

/** Stable Extension Contract v1 hook runtime. Legacy hooks never receive vault material. */
export const EXTENSION_HOOKS = {
  before_tool_call: 'filter', after_tool_call: 'action', before_model_call: 'filter', after_model_response: 'action',
  on_user_message: 'action', on_memory_write: 'action', on_workflow_node_start: 'action', on_workflow_node_finish: 'action',
  on_agent_job_start: 'action', on_agent_job_finish: 'action',
} as const;

/** New hooks are kept out of the v1 hook list used by existing permissions/UI consumers. */
export const ACTION_HOOKS = {
  on_chat_message_committed: 'action', on_agent_job_terminal: 'action',
  on_theme_availability_changed: 'action',
} as const;
export const TRANSFORM_HOOKS = {
  workflow_input: 'filter', tool_result_for_consumer: 'filter',
} as const;
/** Theme declarations pass through a separate exact-owner, grant-checked filter path. */
export const CONTRIBUTION_HOOKS = {
  theme_contributions: 'filter',
} as const;
export const REGISTERED_EXTENSION_HOOKS = { ...EXTENSION_HOOKS, ...ACTION_HOOKS, ...TRANSFORM_HOOKS, ...CONTRIBUTION_HOOKS } as const;

/** Existing v1 type: intentionally unchanged for existing callers. */
export type ExtensionHookName = keyof typeof EXTENSION_HOOKS;
export type ActionHookName = keyof typeof ACTION_HOOKS;
export type TransformHookName = keyof typeof TRANSFORM_HOOKS;
export type ThemeContributionHookName = keyof typeof CONTRIBUTION_HOOKS;
export type SafeExtensionHookName = ActionHookName | TransformHookName | ThemeContributionHookName;
export type RegisteredExtensionHookName = ExtensionHookName | SafeExtensionHookName;
/** Hooks exposed through the existing extension permission list/set IPC. */
export type ExtensionPermissionHookName = ExtensionHookName | 'on_theme_availability_changed' | ThemeContributionHookName;

export interface ExtensionThemeAvailabilityPayload {
  addedIds: readonly string[];
  removedIds: readonly string[];
}

export interface ExtensionThemeContributionPayload {
  themes: readonly unknown[];
}

/** An authorization/registration lease whose currentness can be checked immediately before publish. */
export interface ExtensionThemeContributionLease {
  providerId: string;
  value: Readonly<ExtensionThemeContributionPayload>;
  isCurrent(): boolean;
  validateCurrent(): Promise<boolean>;
}

export const EXTENSION_THEME_AVAILABILITY_SCHEMA: ExtensionHookPayloadSchema = {
  type: 'object',
  // Theme availability is the only safe action whose valid event may carry 128 IDs per direction.
  maxArrayItems: 128,
  fields: {
    addedIds: { type: 'array', items: { type: 'string', maxLength: 1_100 }, maxItems: 128 },
    removedIds: { type: 'array', items: { type: 'string', maxLength: 1_100 }, maxItems: 128 },
  },
  maxBytes: 16_384,
};

const EXTENSION_THEME_COLORS_SCHEMA: HookPayloadSchemaNode = {
  type: 'object',
  fields: {
    bg: { type: 'string', maxLength: 7 },
    'surface-1': { type: 'string', maxLength: 7 },
    'surface-2': { type: 'string', maxLength: 7 },
    'surface-3': { type: 'string', maxLength: 7 },
    text: { type: 'string', maxLength: 7 },
    'text-secondary': { type: 'string', maxLength: 7 },
    accent: { type: 'string', maxLength: 7 },
  },
};

const EXTENSION_THEME_PALETTE_SCHEMA: HookPayloadSchemaNode = {
  type: 'object',
  fields: {
    key: { type: 'string', maxLength: 64 },
    label: { type: 'string', maxLength: 80 },
    variants: {
      type: 'array',
      maxItems: 2,
      items: {
        type: 'object',
        fields: {
          mode: { type: 'string', values: ['light', 'dark'] },
          colors: EXTENSION_THEME_COLORS_SCHEMA,
        },
      },
    },
  },
};

/** Structural boundary for the exact owner's additive theme contribution filter. */
export const EXTENSION_THEME_CONTRIBUTIONS_SCHEMA: ExtensionHookPayloadSchema = {
  type: 'object',
  fields: {
    themes: { type: 'array', items: EXTENSION_THEME_PALETTE_SCHEMA, maxItems: 8, mutable: true },
  },
  maxBytes: 16_384,
};

/** Each safe action receives only the exact fields approved by its owning consumer. */
export type ExtensionHookPayloads = {
  [K in SafeExtensionHookName]: K extends 'on_theme_availability_changed'
    ? Readonly<ExtensionThemeAvailabilityPayload>
    : K extends 'theme_contributions'
      ? Readonly<ExtensionThemeContributionPayload>
      : Readonly<Record<string, never>>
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
  /** Defaults to the global 64-item ceiling; only trusted schemas may opt into a larger bound. */
  maxArrayItems?: number;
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
  /** Only explicitly configured schemas can dispatch new hooks; the singleton configures only the approved theme schemas. */
  safeSchemas?: ExtensionHookPayloadSchemas;
  audit?: (event: HookAuditEvent) => void;
  defaultTimeoutMs?: number;
}

const SECRET_KEY = /(?:secret|token|password|credential|api[_-]?key|private[_-]?key|authorization|cookie)/i;
const REDACTED = '[REDACTED]';

export function isRegisteredExtensionHookName(value: unknown): value is RegisteredExtensionHookName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REGISTERED_EXTENSION_HOOKS, value);
}
export function isExtensionPermissionHookName(value: unknown): value is ExtensionPermissionHookName {
  return typeof value === 'string' && (
    Object.prototype.hasOwnProperty.call(EXTENSION_HOOKS, value) ||
    value === 'on_theme_availability_changed' ||
    value === 'theme_contributions'
  );
}
export function isSafeExtensionHookName(value: unknown): value is SafeExtensionHookName {
  return typeof value === 'string' && (
    Object.prototype.hasOwnProperty.call(ACTION_HOOKS, value) ||
    Object.prototype.hasOwnProperty.call(TRANSFORM_HOOKS, value) ||
    Object.prototype.hasOwnProperty.call(CONTRIBUTION_HOOKS, value)
  );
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

/**
 * Dispatcher for both the stable v1 contract and the new non-authorizing contract.
 * Legacy methods retain their historical semantics; new hooks take a separate fail-closed path.
 */
export class HookRegistry {
  private entries = new Map<RegisteredExtensionHookName, RegisteredHook[]>();
  private registrationSequence = 0;
  private readonly safeDispatcher: ExtensionSafeHookDispatcher;

  constructor(private readonly options: HookRegistryOptions = {}) {
    this.safeDispatcher = new ExtensionSafeHookDispatcher(
      options,
      hook => this.entries.get(hook) ?? [],
      entry => this.isCurrent(entry as RegisteredHook),
    );
  }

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
    this.safeDispatcher.invalidateAuthorization(extensionId, hook);
  }

  /** Fence authorization before, during, and after a durable grant mutation. */
  async withAuthorizationMutation<T>(
    extensionId: string,
    hook: SafeExtensionHookName,
    mutation: () => Promise<T>,
    denyWhilePending: boolean,
  ): Promise<T> {
    return await this.safeDispatcher.withAuthorizationMutation(extensionId, hook, mutation, denyWhilePending);
  }

  async runAction<K extends ActionHookName>(hook: K, payload: Readonly<ExtensionHookPayloads[K]>): Promise<void>;
  async runAction<T>(hook: ExtensionHookName, payload: T): Promise<void>;
  async runAction(hook: RegisteredExtensionHookName, payload: unknown): Promise<void> {
    if (isActionHookName(hook)) {
      // Theme availability is deliberately owner-routed; a generic action dispatch may never broadcast it.
      if (hook === 'on_theme_availability_changed') return;
      await this.safeDispatcher.runAction(hook, payload as any);
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(EXTENSION_HOOKS, hook)) return;
    for (const entry of this.entries.get(hook) ?? []) await this.invokeLegacy(entry, redactHookPayload(payload));
  }

  /** Dispatch one safe action only to its named extension; authorization remains in the safe dispatcher. */
  async runActionForExtension(
    hook: 'on_theme_availability_changed',
    extensionId: string,
    payload: Readonly<ExtensionThemeAvailabilityPayload>,
  ): Promise<void> {
    if (!extensionId) return;
    await this.safeDispatcher.runActionForExtension(hook, extensionId, payload as any);
  }

  /** Run a contribution filter only for its registered provider and return its authorization lease. */
  async filterThemeContributionsForExtension(
    extensionId: string,
    payload: Readonly<ExtensionThemeContributionPayload>,
  ): Promise<ExtensionThemeContributionLease | undefined> {
    if (!extensionId.startsWith('function:') || extensionId.length <= 'function:'.length) return undefined;
    return await this.safeDispatcher.filterThemeContributionsForExtension(extensionId, payload);
  }

  async runFilter<K extends TransformHookName>(hook: K, initial: Readonly<ExtensionHookPayloads[K]>): Promise<{ value: ExtensionHookPayloads[K] }>;
  async runFilter<T>(hook: ExtensionHookName, initial: T): Promise<HookDecision<T>>;
  async runFilter<T>(hook: RegisteredExtensionHookName, initial: T): Promise<HookDecision<T> | { value: T }> {
    if (isTransformHookName(hook)) return await this.safeDispatcher.runFilter(hook, initial) as { value: T };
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
    const list = target.get(registration.hook) ?? [];
    const declarationKey = isSafeExtensionHookName(registration.hook) ? this.declarationKey(registration) : undefined;
    const duplicate = declarationKey ? list.find(entry => entry.declarationKey === declarationKey) : undefined;
    if (duplicate) {
      duplicate.leases++;
      return duplicate;
    }
    if (isSafeExtensionHookName(registration.hook)) {
      if (registration.priority !== undefined && (!Number.isInteger(registration.priority) || registration.priority < 0)) {
        throw new Error('Invalid extension hook priority');
      }
      if (registration.timeoutMs !== undefined && (!Number.isFinite(registration.timeoutMs) || registration.timeoutMs < 1)) {
        throw new Error('Invalid extension hook timeout');
      }
    }
    const entry: RegisteredHook = { ...registration, registrationId: ++this.registrationSequence, declarationKey, leases: 1 };
    list.push(entry);
    list.sort((left, right) => (left.priority ?? 10) - (right.priority ?? 10) || left.registrationId - right.registrationId);
    target.set(registration.hook, list);
    return entry;
  }

  private declarationKey(registration: HookRegistration<any>): string {
    // A safe callback is identified only by extension+hook. The first manifest declaration
    // wins deterministically, including its priority and timeout; later conflicts are leases.
    return JSON.stringify([registration.extensionId, registration.hook]);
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
  safeSchemas: {
    on_theme_availability_changed: EXTENSION_THEME_AVAILABILITY_SCHEMA,
    theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA,
  },
  audit: queueAuditEvent,
});

/** Persistence hooks are injectable so the durable mutation window can be tested without a database. */
export interface ExtensionHookGrantDependencies {
  registry?: Pick<HookRegistry, 'withAuthorizationMutation'>;
  readGrants?: () => Promise<Record<string, Record<string, boolean>>>;
  writeGrants?: (grants: Record<string, Record<string, boolean>>) => Promise<void>;
}

/** Owns durable hook grants and their authorization-revision fences. */
export class ExtensionHookGrantService {
  constructor(private readonly dependencies: ExtensionHookGrantDependencies = {}) {}

  /** Remove permissions through safe-hook revision fences before the durable grant row disappears. */
  async revokeAll(extensionId?: string): Promise<void> {
    const current = await this.readGrants();
    const owners = extensionId ? [extensionId] : Object.keys(current || {});
    const safeHooks: SafeExtensionHookName[] = [
      ...(Object.keys(ACTION_HOOKS) as ActionHookName[]),
      ...(Object.keys(TRANSFORM_HOOKS) as TransformHookName[]),
    ];
    const scopes: Array<{ extensionId: string; hook: SafeExtensionHookName }> = [];
    for (const owner of owners) {
      const grants = current?.[owner];
      if (!grants || typeof grants !== 'object' || Array.isArray(grants)) continue;
      for (const hook of safeHooks) {
        if (grants[hook] === true) scopes.push({ extensionId: owner, hook });
      }
    }
    // Contribution grants are persisted under on_theme_availability_changed, which is
    // already included above; no parallel theme_contributions key is introduced.
    const registry = this.dependencies.registry ?? extensionHooks;
    const persist = async() => {
      const fresh = await this.readGrants();
      const next = { ...(fresh || {}) };
      if (extensionId) delete next[extensionId];
      else for (const owner of Object.keys(next)) delete next[owner];
      await this.writeGrants(next);
    };
    const withScope = async(index: number): Promise<void> => {
      if (index >= scopes.length) {
        await persist();
        return;
      }
      const scope = scopes[index];
      await registry.withAuthorizationMutation(scope.extensionId, scope.hook, () => withScope(index + 1), true);
    };
    await withScope(0);
  }

  /** Persist the user's install/first-use decision for one extension hook. */
  async set(extensionId: string, hook: RegisteredExtensionHookName, granted: boolean): Promise<void> {
    // Contribution registration reuses the existing availability-action grant; do not create
    // a separate persisted permission key for theme contributions.
    const grantHook = hook === 'theme_contributions' ? 'on_theme_availability_changed' : hook;
    const persist = async() => {
      const grants = await this.readGrants();
      await this.writeGrants({
        ...(grants || {}),
        [extensionId]: { ...(grants?.[extensionId] || {}), [grantHook]: granted },
      });
    };
    if (isSafeExtensionHookName(grantHook)) {
      await (this.dependencies.registry ?? extensionHooks).withAuthorizationMutation(extensionId, grantHook, persist, !granted);
      return;
    }
    await persist();
  }

  private async readGrants(): Promise<Record<string, Record<string, boolean>>> {
    if (this.dependencies.readGrants) return await this.dependencies.readGrants();
    const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
    return await SullaSettingsModel.get('extensionHookGrants', {});
  }

  private async writeGrants(grants: Record<string, Record<string, boolean>>): Promise<void> {
    if (this.dependencies.writeGrants) {
      await this.dependencies.writeGrants(grants);
      return;
    }
    const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
    await SullaSettingsModel.set('extensionHookGrants', grants, 'json');
  }
}

export async function revokeAllExtensionHookGrants(extensionId?: string, dependencies: ExtensionHookGrantDependencies = {}): Promise<void> {
  await new ExtensionHookGrantService(dependencies).revokeAll(extensionId);
}

export async function setExtensionHookGrant(
  extensionId: string,
  hook: RegisteredExtensionHookName,
  granted: boolean,
  dependencies: ExtensionHookGrantDependencies = {},
): Promise<void> {
  await new ExtensionHookGrantService(dependencies).set(extensionId, hook, granted);
}
