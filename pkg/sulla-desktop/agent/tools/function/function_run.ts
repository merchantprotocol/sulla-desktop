// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { DEPS_FILES, RUNTIME_URLS } from './constants';
import { materializeStoredFunctionInGuest, removeGuestFunctionMaterialization } from './guestFunctionMaterialization';
import { FunctionBrowserInvocation } from '../../services/FunctionBrowserInvocation';
import { functionBrowserCompositionRoot } from '../../services/FunctionBrowserCompositionRoot';
import { isSafeExtensionHookName, isValidExtensionHookPayload } from '../../extensions/HookRegistry';
import type { ExtensionHookPayloadSchema } from '../../extensions/HookRegistry';

const MAX_SAFE_HOOK_BYTES = 16_384;
const SAFE_HOOK_CLEANUP_TIMEOUT_MS = 1_000;

export class FunctionTimeoutParser {
  parse(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
    if (typeof value !== 'string') return 60_000;
    const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i);
    if (!match) return 60_000;
    const factors: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
    return Number(match[1]) * factors[match[2].toLowerCase()];
  }
}

interface RuntimePostOptions {
  signal?: AbortSignal;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  safeErrors?: boolean;
}

async function runtimePost(url: string, body: unknown, options: RuntimePostOptions = {}): Promise<any> {
  // The runtime containers start on first use and stop when idle; hold the
  // runtime for the whole request so the idle reaper never stops it mid-call.
  const runtime = Object.keys(RUNTIME_URLS).find(name => url.startsWith(`${ RUNTIME_URLS[name] }/`));
  const { acquireFunctionRuntime } = await import('@pkg/backend/onDemandServices');
  const release = runtime ? await acquireFunctionRuntime(runtime) : () => undefined;

  try {
    const serializedBody = JSON.stringify(body);
    if (typeof serializedBody !== 'string') throw new Error(options.safeErrors ? 'FUNCTION_RUNTIME_FAILURE' : 'Function runtime request is not serializable');
    if (options.maxRequestBytes !== undefined && Buffer.byteLength(serializedBody, 'utf8') > options.maxRequestBytes) {
      throw new Error('FUNCTION_REQUEST_TOO_LARGE');
    }
    const request: RequestInit = {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    serializedBody,
    };
    if (options.signal) request.signal = options.signal;
    const res = await fetch(url, request);
    let json: any;
    if (options.maxResponseBytes === undefined) {
      json = await res.json().catch(() => ({ detail: `non-JSON response (status ${ res.status })` }));
    } else {
      const declaredLength = Number(res.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > options.maxResponseBytes) {
        await res.body?.cancel();
        throw new Error('FUNCTION_RESPONSE_TOO_LARGE');
      }
      const reader = res.body?.getReader();
      if (!reader) {
        if (res.body) throw new Error('FUNCTION_RESPONSE_UNAVAILABLE');
        const responseText = await res.text();
        if (Buffer.byteLength(responseText, 'utf8') > options.maxResponseBytes) throw new Error('FUNCTION_RESPONSE_TOO_LARGE');
        try { json = JSON.parse(responseText) } catch { json = { detail: 'non-JSON response' } }
      } else {
        const chunks: Uint8Array[] = [];
        let byteLength = 0;
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          byteLength += next.value.byteLength;
          if (byteLength > options.maxResponseBytes) {
            await reader.cancel();
            throw new Error('FUNCTION_RESPONSE_TOO_LARGE');
          }
          chunks.push(next.value);
        }
        const bytes = new Uint8Array(byteLength);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
        try { json = JSON.parse(new TextDecoder().decode(bytes)) } catch { json = { detail: 'non-JSON response' } }
      }
    }
    if (!res.ok) {
      if (options.safeErrors) throw new Error('FUNCTION_RUNTIME_FAILURE');
      const detail = (json)?.detail ?? JSON.stringify(json);
      throw new Error(`HTTP ${ res.status }: ${ detail }`);
    }
    return json;
  } finally {
    release();
  }
}

interface RunRecord {
  slug:        string;
  version:     string;
  runtime?:    string;
  inputs:      Record<string, unknown>;
  outputs?:    Record<string, unknown>;
  success:     boolean;
  errorStage?: 'locate' | 'parse' | 'runtime' | 'install' | 'load' | 'invoke';
  error?:      string;
  durationMs?: number;
  startedAt:   Date;
}

/**
 * Reads spec.integrations and fetches the declared env vars from vault.
 * Returns a map of { ENV_VAR_NAME → value } ready to inject into the runtime subprocess.
 */
async function resolveIntegrationEnv(spec: any): Promise<Record<string, string>> {
  const integrations: any[] = spec.integrations ?? [];
  if (integrations.length === 0) return {};

  const { getIntegrationService } = await import('../../services/IntegrationService');
  const svc = getIntegrationService();
  const env: Record<string, string> = {};

  for (const entry of integrations) {
    if (!entry || typeof entry !== 'object') continue;
    const integrationId: string | undefined = typeof entry.slug === 'string' ? entry.slug : undefined;
    if (!integrationId) continue;
    const envMap: Record<string, string> = entry.env ?? {};
    // Function code is agent-authored and can echo env vars back, so honor
    // the account's AI access level before handing it any secret.
    // No caller agent identity reaches this path; passing none makes any
    // named-agent restriction fail closed (agentPolicyAllows refuses an empty id).
    const { AgentCredentialAccess, mayInjectSecretIntoAgentCode } = await import('../../services/vaultAccessPolicy');
    const access = await svc.getIntegrationValue(integrationId, 'llm_access');
    if (!mayInjectSecretIntoAgentCode(integrationId, new AgentCredentialAccess().levelFor({ storedLevel: access?.value, agentId: '' }))) {
      console.warn(`[function_run] Vault access for "${ integrationId }" does not permit injecting secrets into functions — skipped`);
      continue;
    }
    for (const [envVarName, vaultProperty] of Object.entries(envMap)) {
      if (typeof vaultProperty !== 'string') continue;
      const row = await svc.getIntegrationValue(integrationId, vaultProperty);
      if (row?.value) {
        env[envVarName] = row.value;
      }
    }
  }

  return env;
}

export class FunctionRunWorker extends BaseTool {
  name = 'function_run';
  description = 'Load and invoke a custom function by slug. Returns the function metadata, runtime details, load status, inputs used, and all outputs in one call. Every invocation is logged to the `function_runs` table — query via function/runs.';

  schemaDef = {
    slug: {
      type:        'string' as const,
      description: 'The function slug in Postgres.',
    },
    inputs: {
      type:        'object' as const,
      optional:    true,
      description: 'Input key/value pairs to pass to the function. Defaults to empty (uses function defaults).',
    },
    version: {
      type:        'string' as const,
      optional:    true,
      description: 'Version string to pass to the runtime loader. Defaults to "1.0.0".',
    },
  };

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    return runFunctionStructured(input);
  }
}

export interface StructuredFunctionResult extends ToolResponse {
  outputs?: Record<string, unknown>;
}

export interface StructuredFunctionOptions {
  /** Hook-only mode never writes run history, resolves Vault/browser capabilities, or returns callback text. */
  mode?: 'standard' | 'extension-hook';
  signal?: AbortSignal;
  /** Host schema already enforced by HookRegistry; absent schemas remain the empty default-deny DTO. */
  payloadSchema?: ExtensionHookPayloadSchema;
}

/** Validates the host-approved callback projection before invoking a function runtime. */
export class ExtensionHookFunctionRunPolicy {
  allows(input: { slug: string; inputs?: Record<string, unknown> }, signal?: AbortSignal, payloadSchema?: ExtensionHookPayloadSchema): boolean {
    const inputs = input.inputs;
    if (!inputs || signal?.aborted || typeof input.slug !== 'string' || input.slug.length < 1 || input.slug.length > 128) return false;
    const inputPrototype = Object.getPrototypeOf(inputs);
    if (inputPrototype !== Object.prototype && inputPrototype !== null) return false;
    const ownKeys = Reflect.ownKeys(inputs);
    if (ownKeys.some(key => typeof key !== 'string')) return false;
    const keys = (ownKeys as string[]).sort();
    if (keys.length !== 2 || keys[0] !== 'hook' || keys[1] !== 'payload') return false;
    const descriptors = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(inputs, key)]));
    if (keys.some(key => !descriptors[key]?.enumerable || !Object.prototype.hasOwnProperty.call(descriptors[key], 'value'))) return false;
    const hook = descriptors.hook.value;
    if (!isSafeExtensionHookName(hook)) return false;
    const payload = descriptors.payload.value;
    const schema: ExtensionHookPayloadSchema = payloadSchema ?? { type: 'object', fields: {} };
    return isValidExtensionHookPayload(payload, schema);
  }

  responseText(): string { return 'Extension hook callback failed' }
}

/** Shared runtime/vault/history path for tools and deterministic workflow admission. */
export async function runFunctionStructured(
  input: { slug: string; inputs?: Record<string, unknown>; version?: string },
  options: StructuredFunctionOptions = {},
): Promise<StructuredFunctionResult> {
  const safeHookMode = options.mode === 'extension-hook';
  const safeHookPolicy = safeHookMode ? new ExtensionHookFunctionRunPolicy() : undefined;
  if (safeHookPolicy && !safeHookPolicy.allows(input, options.signal, options.payloadSchema)) {
    return { successBoolean: false, responseString: safeHookPolicy.responseText() };
  }
  const slug: string = input.slug;
  const inputs: Record<string, unknown> = (input.inputs && typeof input.inputs === 'object') ? input.inputs : {};
  const version: string = input.version || '1.0.0';

  const record: RunRecord = { slug, version, inputs: safeHookMode ? {} : inputs, success: false, startedAt: new Date() };
  let materializedDir: string | null = null;
  let runtimeContainerPath: string | null = null;
  let runtimeUrl: string | undefined;
  let runtimeMayBeLoaded = false;
  let storedFiles: Record<string, unknown> = {};
  let manifest: any;

  const cleanupMaterialized = async() => {
    if (!materializedDir) return;
    try { await removeGuestFunctionMaterialization(materializedDir) } catch (err) {
      if (!safeHookMode) console.warn(`[function_run] Failed to remove temporary DB function ${ materializedDir }:`, err);
    }
    materializedDir = null;
  };

  const cleanupHookRuntime = async() => {
    if (!safeHookMode || !runtimeMayBeLoaded || !runtimeContainerPath || !runtimeUrl) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const unload = runtimePost(`${ runtimeUrl }/unload`, { name: slug, version }, {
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
      // Safe hook cleanup must never surface callback/runtime text or delay the host indefinitely.
    } finally {
      if (timer) clearTimeout(timer);
      runtimeMayBeLoaded = false;
    }
  };

  const lines: string[] = [];
  const failAndRecord = async(stage: RunRecord['errorStage'], msg: string): Promise<StructuredFunctionResult> => {
    record.errorStage = stage;
    if (safeHookMode) delete record.error;
    else record.error = msg;
    record.success = false;
    record.durationMs = Date.now() - record.startedAt.getTime();
    if (!safeHookMode) await writeRunHistory(record);
    if (safeHookMode) await cleanupHookRuntime();
    await cleanupMaterialized();
    return { successBoolean: false, responseString: safeHookPolicy?.responseText() ?? `${ lines.join('\n') }\n\n❌ ${ msg }` };
  };

  // ── 1. Locate function ──
  let yamlPath = '';

  // Database definitions win. Materialize only for this invocation into a
  // shared temp mount understood by the isolated runtime containers.
  try {
    const { FunctionDefinitionModel } = await import('@pkg/agent/database/models/MarketplaceArtifactModel');
    const stored = await FunctionDefinitionModel.findBySlug(slug);
    if (!stored) return failAndRecord('locate', `Function "${ slug }" was not found in Postgres. Run \`function_list\` to see available functions.`);
    manifest = stored.manifest || {};
    storedFiles = stored.files || {};
    const materialized = await materializeStoredFunctionInGuest(stored);
    materializedDir = materialized.guestDir;
    yamlPath = `${ materializedDir }/function.yaml`;
    runtimeContainerPath = materialized.runtimePath;
  } catch (err) {
    await cleanupMaterialized();
    return failAndRecord('locate', `Database lookup failed for function "${ slug }": ${ err instanceof Error ? err.message : String(err) }`);
  }

  lines.push(`Function: ${ slug }`);
  lines.push(`Manifest: ${ yamlPath }`);

  // ── 2. Parse manifest ──
  const spec = manifest.spec ?? {};
  const runtime: string = spec.runtime || '';
  const entrypoint: string = spec.entrypoint || '';
  const fnName: string = typeof manifest.name === 'string' ? manifest.name : slug;
  const fnDescription: string = typeof manifest.description === 'string' ? manifest.description.trim() : '';
  const timeout: string = spec.timeout || '60s';
  const declaredInputs: Record<string, any> = spec.inputs || {};
  const declaredOutputs: Record<string, any> = spec.outputs || {};

  record.runtime = runtime;

  lines.push(`Name:        ${ fnName }`);
  if (fnDescription) lines.push(`Description: ${ fnDescription.split('\n')[0] }`);
  lines.push(`Runtime:     ${ runtime || '(missing)' }`);
  lines.push(`Entrypoint:  ${ entrypoint || '(missing)' }`);
  lines.push(`Timeout:     ${ timeout }`);
  if (Object.keys(declaredInputs).length) {
    lines.push(`Inputs declared: ${ Object.keys(declaredInputs).join(', ') }`);
  }
  if (Object.keys(declaredOutputs).length) {
    lines.push(`Outputs declared: ${ Object.keys(declaredOutputs).join(', ') }`);
  }

  runtimeUrl = RUNTIME_URLS[runtime];
  if (!runtimeUrl) {
    return failAndRecord('runtime', `Unknown runtime "${ runtime }". Must be one of: ${ Object.keys(RUNTIME_URLS).join(', ') }.`);
  }

  if (safeHookMode && DEPS_FILES[runtime] && Object.prototype.hasOwnProperty.call(storedFiles, DEPS_FILES[runtime])) {
    return failAndRecord('install', 'Extension hook functions cannot install dependencies.');
  }

  lines.push(`Runtime URL: ${ runtimeUrl }`);
  lines.push('');

  // ── 3. Install dependencies ──
  const depsFile = DEPS_FILES[runtime];
  if (depsFile) {
    const hasDependencies = Object.prototype.hasOwnProperty.call(storedFiles, depsFile);
    if (hasDependencies) {
      lines.push(`Step 1 — Installing dependencies from ${ depsFile }...`);
      try {
        const installResult = await runtimePost(`${ runtimeUrl }/install`, { name: slug, version, ...(runtimeContainerPath ? { path: runtimeContainerPath } : {}) });
        const summary = installResult.message ??
            (installResult.installed ? `${ installResult.packages ?? 0 } packages installed` : 'already up-to-date');
        lines.push(`✓ ${ summary }`);
      } catch (err) {
        const msg = (err as Error).message;
        if (msg.startsWith('HTTP 404') || msg.startsWith('HTTP 405')) {
          lines.push(`⚠️  Runtime does not support /install — skipping (upgrade the runtime image to enable dependency installation)`);
        } else {
          return failAndRecord('install', `Dependency installation failed: ${ msg }`);
        }
      }
      lines.push('');
    }
  }

  // ── 4. Load ──
  const loadStep = depsFile && Object.prototype.hasOwnProperty.call(storedFiles, depsFile) ? 2 : 1;
  lines.push(`Step ${ loadStep } — Loading function into runtime...`);
  let loadResult: any;
  try {
    if (safeHookMode && runtimeContainerPath) runtimeMayBeLoaded = true;
    loadResult = await runtimePost(
      `${ runtimeUrl }/load`,
      { name: slug, version, ...(runtimeContainerPath ? { path: runtimeContainerPath } : {}) },
      safeHookMode ? { signal: options.signal, maxRequestBytes: MAX_SAFE_HOOK_BYTES, maxResponseBytes: MAX_SAFE_HOOK_BYTES, safeErrors: true } : undefined,
    );
    lines.push(`✓ Loaded — entrypoint: ${ loadResult.entrypoint }, version: ${ loadResult.version }`);
  } catch (err) {
    return failAndRecord('load', `Load failed: ${ (err as Error).message }`);
  }

  lines.push('');

  // ── 5. Resolve vault secrets for integrations ──
  let integrationEnv: Record<string, string> = {};
  const integrationDecls: any[] = spec.integrations ?? [];
  if (safeHookMode && integrationDecls.length > 0) return failAndRecord('invoke', 'Extension hook functions cannot request integrations.');
  if (integrationDecls.length > 0) {
    lines.push(`Step ${ loadStep + 1 } — Resolving vault secrets...`);
    try {
      integrationEnv = await resolveIntegrationEnv(spec);
      const resolved = Object.keys(integrationEnv);
      if (resolved.length > 0) {
        lines.push(`✓ Resolved: ${ resolved.join(', ') }`);
      } else {
        lines.push(`⚠️  No vault values found for declared integrations`);
      }
    } catch (err) {
      return failAndRecord('invoke', `Vault lookup failed: ${ (err as Error).message }`);
    }
    lines.push('');
  }

  // ── 6. Invoke ──
  const invokeStep = loadStep + (integrationDecls.length > 0 ? 2 : 1);
  const inputSummary = safeHookMode ? '[extension hook input omitted]' : Object.keys(inputs).length
    ? JSON.stringify(inputs, null, 2)
    : '(none — using function defaults)';
  lines.push(`Step ${ invokeStep } — Invoking with inputs:\n${ inputSummary }`);

  let invokeResult: any;
  if (safeHookMode) {
    try {
      invokeResult = await runtimePost(`${ runtimeUrl }/invoke`, { name: slug, version, inputs }, {
        signal: options.signal,
        maxRequestBytes: MAX_SAFE_HOOK_BYTES,
        maxResponseBytes: MAX_SAFE_HOOK_BYTES,
        safeErrors: true,
      });
    } catch {
      return failAndRecord('invoke', 'Extension hook invocation failed.');
    }
  } else {
    const browserInvocation = new FunctionBrowserInvocation(
      `direct-${ slug }-${ Date.now() }`,
      manifest,
      new FunctionTimeoutParser().parse(spec.timeout),
      functionBrowserCompositionRoot.capabilities,
    );
    try {
      const browserEnv = await browserInvocation.environment();
      const env = { ...integrationEnv, ...browserEnv };
      invokeResult = await runtimePost(`${ runtimeUrl }/invoke`, {
        name: slug,
        version,
        inputs,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      });
    } catch (err) {
      return failAndRecord('invoke', `Invocation failed: ${ (err as Error).message }`);
    } finally {
      await browserInvocation.close();
    }
  }

  const durationMs: number = invokeResult.duration_ms ?? 0;
  const outputs: Record<string, unknown> = invokeResult.outputs ?? {};

  lines.push(`✓ Completed in ${ durationMs }ms`);
  lines.push('');

  // ── 7. Format outputs ──
  if (!safeHookMode) {
    lines.push('Outputs:');
    if (Object.keys(outputs).length === 0) {
      lines.push('  (none returned)');
    } else {
      for (const [key, val] of Object.entries(outputs)) {
        const valStr = typeof val === 'string' ? `"${ val }"` : JSON.stringify(val);
        lines.push(`  ${ key }: ${ valStr }`);
      }
    }
  }

  record.success = true;
  if (!safeHookMode) record.outputs = outputs;
  record.durationMs = durationMs;
  if (!safeHookMode) await writeRunHistory(record);
  if (safeHookMode) {
    await cleanupHookRuntime();
  } else if (runtimeContainerPath) {
    try {
      await runtimePost(
        `${ runtimeUrl }/unload`,
        { name: slug, version },
      );
    } catch (err) {
      console.warn(`[function_run] Runtime unload failed for temporary function ${ slug }:`, err);
    }
  }
  await cleanupMaterialized();

  return { successBoolean: true, responseString: safeHookMode ? '' : lines.join('\n'), outputs };
}

async function writeRunHistory(record: RunRecord): Promise<void> {
  try {
    const { postgresClient } = await import('../../database/PostgresClient');
    const { FunctionRunRepository } = await import('../../app/Repositories/FunctionRunRepository');
    const completedAt = new Date();
    await new FunctionRunRepository(postgresClient).insert(record, completedAt);
  } catch (err) {
    console.warn('[function_run history] insert failed:', err);
  }
}
