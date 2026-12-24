// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { HumanWaitScope } from '@pkg/agent/services/HumanWaitAwareDeadline';
import type { VaultAskFirstExecutor } from '@pkg/agent/services/VaultAskFirstApprovalTypes';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import {
  configuredVaultBrokerProvider,
  usesContainerVaultAuthority,
  VaultBrokerError,
  type BrokerExecuteRequest,
  type BrokerInjection,
  type LocalVaultBrokerClient,
  type VaultBrokerIdentityContextInput,
} from '../vault-broker';

import {
  IntegrationProxyAuthError,
  IntegrationProxyCallerAuthenticator,
  type AuthenticatedIntegrationProxyCaller,
  type IntegrationProxyCallerKind,
  type IntegrationProxyHttpRequest,
} from './IntegrationProxyCallerAuthenticator';
import {
  IntegrationProxyDestinationError,
  IntegrationProxyDestinationResolver,
} from './IntegrationProxyDestinationResolver';
import { IntegrationProxyHeaderSanitizer } from './IntegrationProxyHeaderSanitizer';
import {
  IntegrationProxySlugPolicy,
  IntegrationProxySlugPolicyError,
} from './IntegrationProxySlugPolicy';

/**
 * Cross-story type contract with Story 1: passes `authenticatedRoute: 'generic-integration-proxy'`
 * to `broker.requestFor(...)` cleanly both before and after `BrokerExecuteRequest` adds the field.
 */
type GenericIntegrationProxyBrokerRequest = Omit<BrokerExecuteRequest, 'claims'> & {
  authenticatedRoute: 'generic-integration-proxy';
};

export interface IntegrationProxyAuditRecord {
  readonly callerKind:  IntegrationProxyCallerKind;
  readonly requestId:   string;
  readonly agentId?:    string;
  readonly podId?:      string;
  readonly method:      string;
  readonly slug:        string;
  readonly accountId:   string;
  /** Pathname only — never query string values or fragments. */
  readonly path:        string;
  readonly status:      number;
  readonly durationMs:  number;
}

export interface IntegrationProxyExecutionOutcome {
  readonly ok:            boolean;
  readonly status:        number;
  readonly result?:       unknown;
  readonly errorCode?:    string;
  readonly errorMessage?: string;
  readonly cancelled?:    boolean;
}

export interface IntegrationProxyIntegrationServicePort {
  initialize(): Promise<void>;
  getIntegrationValue(slug: string, field: string, accountId: string): Promise<{ value?: string } | null | undefined>;
  getOAuthAccessToken(slug: string, accountId: string): Promise<string | null | undefined>;
}

export interface IntegrationProxyAuthSchema {
  readonly auth: {
    readonly type:    string;
    readonly header?: string;
  };
  readonly api_key_fallback?: {
    readonly enabled?:    boolean;
    readonly param_name?: string;
  };
}

export interface IntegrationProxyExecutionHandlerPorts {
  readonly usesContainerVaultAuthority?: () => boolean;
  readonly getCredentialBroker?:         () => LocalVaultBrokerClient | null;
  readonly issueLocalBrokerContext?:     (input: VaultBrokerIdentityContextInput) => Promise<ToolExecutionContext>;
  readonly getIntegrationService?:       () => Promise<IntegrationProxyIntegrationServicePort>;
  readonly getIntegrationAuthConfig?:    (slug: string) => Promise<IntegrationProxyAuthSchema | undefined>;
  readonly getGrokCliHeaders?:           () => Promise<Record<string, string>>;
  readonly fetchImpl?:                   typeof fetch;
  readonly auditLog?:                    (record: IntegrationProxyAuditRecord) => void;
  readonly now?:                         () => number;
}

export interface ExecuteGenericProxyInput {
  readonly accountId:       unknown;
  readonly slug:            unknown;
  readonly requestBody:     unknown;
  readonly caller:          AuthenticatedIntegrationProxyCaller;
  readonly disconnectSignal?: AbortSignal;
  readonly dispatchSignal?: AbortSignal;
  readonly humanWaitScope?: HumanWaitScope;
  /** True for `/internal/desktop-executor` and `relayToolTunnel` dispatches; always fail-closed on broker. */
  readonly forwardedDispatch?: boolean;
}

export interface ExecuteHttpProxyInput {
  readonly request:          IntegrationProxyHttpRequest;
  readonly accountId:        unknown;
  readonly slug:             unknown;
  readonly requestBody:      unknown;
  readonly disconnectSignal?: AbortSignal;
  readonly dispatchSignal?:  AbortSignal;
  readonly humanWaitScope?:  HumanWaitScope;
}

export interface ExecuteForwardedProxyInput {
  readonly rawArgs:            unknown;
  readonly rawCallerContext:   unknown;
  readonly callerKind:         'desktop_executor' | 'relay';
  readonly transportOnServer?: boolean;
  readonly fallbackRequestId?: string;
  readonly disconnectSignal?:  AbortSignal;
  readonly dispatchSignal?:    AbortSignal;
  readonly humanWaitScope?:    HumanWaitScope;
}

/**
 * Shared generic integration proxy executor used by `/v1/proxy/:accountId/:slug`,
 * `/internal/desktop-executor/integration_proxy/request`, and `relayToolTunnel.ts`.
 *
 * Enforces identical security invariants across every entry point:
 * - Single canonical slug/account validation (`IntegrationProxySlugPolicy`)
 * - Origin-pinned SSRF protection with base-path containment (`IntegrationProxyDestinationResolver`)
 * - Header smuggling & `x-sulla-*` stripping + case-insensitive auth replacement (`IntegrationProxyHeaderSanitizer`)
 * - Fail-closed broker dispatch whenever `usesContainerVaultAuthority()` is true or forwarded dispatch is used
 * - `VaultAskFirstApprovalBridge` preservation (`approvalId` retry, `humanWaitScope`, combined abort signals)
 * - `authenticatedRoute: 'generic-integration-proxy'` passed into `broker.requestFor(...)`
 * - Structural metadata-only audit logging (including `callerKind: 'local_installation_cli'`)
 */
export class IntegrationProxyExecutionHandler {
  private static readonly DEFAULT_INTEGRATION_BASE_URLS: Readonly<Record<string, string>> = Object.freeze({
    grok:      'https://cli-chat-proxy.grok.com',
    gitlab:    'https://gitlab.com/api/v4',
    bitbucket: 'https://api.bitbucket.org/2.0',
    forgejo:   'https://codeberg.org/api/v1',
    slack:     'https://slack.com/api',
  });

  private static readonly VALID_HTTP_METHOD_PATTERN = /^[A-Z]{1,16}$/;
  private static readonly BODY_METHODS: readonly string[] = Object.freeze(['POST', 'PUT', 'PATCH']);

  private readonly bodyMethods: ReadonlySet<string>;
  private readonly usesContainerVault: () => boolean;
  private readonly getCredentialBroker: () => LocalVaultBrokerClient | null;
  private readonly issueLocalBrokerContext: (input: VaultBrokerIdentityContextInput) => Promise<ToolExecutionContext>;
  private readonly getIntegrationService: () => Promise<IntegrationProxyIntegrationServicePort>;
  private readonly getIntegrationAuthConfig: (slug: string) => Promise<IntegrationProxyAuthSchema | undefined>;
  private readonly getGrokCliHeaders: () => Promise<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;
  private readonly auditLog: (record: IntegrationProxyAuditRecord) => void;
  private readonly now: () => number;

  constructor(
    readonly slugPolicy: IntegrationProxySlugPolicy,
    readonly destinationResolver: IntegrationProxyDestinationResolver,
    readonly headerSanitizer: IntegrationProxyHeaderSanitizer,
    readonly callerAuthenticator: IntegrationProxyCallerAuthenticator,
    private readonly vaultAskFirstBridge: VaultAskFirstExecutor,
    ports: IntegrationProxyExecutionHandlerPorts = {},
  ) {
    this.bodyMethods = new Set(IntegrationProxyExecutionHandler.BODY_METHODS);
    this.usesContainerVault = ports.usesContainerVaultAuthority ?? usesContainerVaultAuthority;
    this.getCredentialBroker = ports.getCredentialBroker ?? (() => configuredVaultBrokerProvider.getConfiguredCredentialBroker());
    this.issueLocalBrokerContext = ports.issueLocalBrokerContext ?? (input => configuredVaultBrokerProvider.issueLocalBrokerContext(input));
    this.getIntegrationService = ports.getIntegrationService ?? (async() => {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      return getIntegrationService();
    });
    this.getIntegrationAuthConfig = ports.getIntegrationAuthConfig ?? (async slug => {
      const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
      return getIntegrationConfigLoader().getClient(slug)?.getIntegration().auth;
    });
    this.getGrokCliHeaders = ports.getGrokCliHeaders ?? (async() => {
      const { grokCliHeaders } = await import('@pkg/agent/languagemodels/GrokService');
      return grokCliHeaders();
    });
    this.fetchImpl = ports.fetchImpl ?? fetch;
    this.auditLog = ports.auditLog ?? (record => {
      console.log(`[Proxy] ${ JSON.stringify(record) }`);
    });
    this.now = ports.now ?? Date.now;
  }

  /** Execute an HTTP `/v1/proxy/:accountId/:slug` request (after `clerk`/`twilio` route dispatch). */
  async executeHttp(input: ExecuteHttpProxyInput): Promise<IntegrationProxyExecutionOutcome> {
    let target: { accountId: string; slug: string };
    try {
      this.slugPolicy.assertRawProxyPathClean(input.request.path);
      target = this.slugPolicy.assertGenericTarget(input.accountId, input.slug);
    } catch (error) {
      return this.mapPolicyOrAuthError(error);
    }

    let caller: AuthenticatedIntegrationProxyCaller;
    try {
      caller = await this.callerAuthenticator.authenticateHttpRequest(input.request, target);
    } catch (error) {
      return this.mapPolicyOrAuthError(error);
    }

    return this.execute({
      accountId:         target.accountId,
      slug:              target.slug,
      requestBody:       input.requestBody,
      caller,
      disconnectSignal:  input.disconnectSignal,
      dispatchSignal:    input.dispatchSignal,
      humanWaitScope:    input.humanWaitScope,
      forwardedDispatch: false,
    });
  }

  /** Execute a forwarded `/internal/desktop-executor/integration_proxy/request` or `relayToolTunnel` call. */
  async executeForwarded(input: ExecuteForwardedProxyInput): Promise<IntegrationProxyExecutionOutcome> {
    const args = input.rawArgs && typeof input.rawArgs === 'object' && !Array.isArray(input.rawArgs)
      ? input.rawArgs as Record<string, unknown>
      : null;
    if (!args) {
      return {
        ok:           false,
        status:       400,
        errorCode:    'invalid_proxy_request',
        errorMessage: 'Proxy target or request is invalid',
      };
    }

    let target: { accountId: string; slug: string };
    try {
      target = this.slugPolicy.assertGenericTarget(args.accountId, args.slug);
    } catch (error) {
      return this.mapPolicyOrAuthError(error);
    }

    if (!args.request || typeof args.request !== 'object' || Array.isArray(args.request)) {
      return {
        ok:           false,
        status:       400,
        errorCode:    'invalid_proxy_request',
        errorMessage: 'Proxy request must be a JSON object',
      };
    }

    let caller: AuthenticatedIntegrationProxyCaller;
    try {
      caller = await this.callerAuthenticator.authenticateForwardedContext(input.rawCallerContext, target, {
        callerKind:        input.callerKind,
        transportOnServer: input.transportOnServer,
        fallbackRequestId: input.fallbackRequestId,
      });
    } catch (error) {
      return this.mapPolicyOrAuthError(error);
    }

    return this.execute({
      accountId:         target.accountId,
      slug:              target.slug,
      requestBody:       args.request,
      caller,
      disconnectSignal:  input.disconnectSignal,
      dispatchSignal:    input.dispatchSignal,
      humanWaitScope:    input.humanWaitScope,
      forwardedDispatch: true,
    });
  }

  /** Core fail-closed generic proxy execution path shared across all entry points. */
  async execute(input: ExecuteGenericProxyInput): Promise<IntegrationProxyExecutionOutcome> {
    const startedAt = this.now();
    let target: { accountId: string; slug: string };
    try {
      target = this.slugPolicy.assertGenericTarget(input.accountId, input.slug);
    } catch (error) {
      return this.mapPolicyOrAuthError(error);
    }

    if (!input.requestBody || typeof input.requestBody !== 'object' || Array.isArray(input.requestBody)) {
      return {
        ok:           false,
        status:       400,
        errorCode:    'invalid_proxy_request',
        errorMessage: 'Proxy request must be a JSON object',
      };
    }

    const proxyRequest = input.requestBody as Record<string, unknown>;
    const rawMethod = typeof proxyRequest.method === 'string' ? proxyRequest.method.trim().toUpperCase() : 'GET';
    if (!IntegrationProxyExecutionHandler.VALID_HTTP_METHOD_PATTERN.test(rawMethod)) {
      return {
        ok:           false,
        status:       400,
        errorCode:    'invalid_proxy_request',
        errorMessage: 'Proxy HTTP method is invalid',
      };
    }
    const reqPath = typeof proxyRequest.path === 'string' ? proxyRequest.path : '';
    if (!reqPath) {
      return {
        ok:           false,
        status:       400,
        errorCode:    'invalid_proxy_request',
        errorMessage: 'Missing required field "path" (e.g. "/rest/companies", "/graphql")',
      };
    }
    const body = proxyRequest.body;
    const query = proxyRequest.query && typeof proxyRequest.query === 'object' && !Array.isArray(proxyRequest.query)
      ? proxyRequest.query as Record<string, unknown>
      : undefined;
    const extraHeaders = proxyRequest.headers && typeof proxyRequest.headers === 'object' && !Array.isArray(proxyRequest.headers)
      ? proxyRequest.headers as Record<string, unknown>
      : undefined;

    const auditPath = this.sanitizeAuditPath(reqPath);
    const recordAudit = (status: number) => {
      this.auditLog({
        callerKind: input.caller.callerKind,
        requestId:  input.caller.requestId,
        ...(input.caller.executionContext?.agent_id ? { agentId: input.caller.executionContext.agent_id } : {}),
        ...(input.caller.executionContext?.pod_id ? { podId: input.caller.executionContext.pod_id } : {}),
        method:     rawMethod,
        slug:       target.slug,
        accountId:  target.accountId,
        path:       auditPath,
        status,
        durationMs: Math.max(0, this.now() - startedAt),
      });
    };

    try {
      const svc = await this.getIntegrationService();
      await svc.initialize();

      const baseUrlValue = await svc.getIntegrationValue(target.slug, 'base_url', target.accountId);
      const resolvedBaseUrl = baseUrlValue?.value || IntegrationProxyExecutionHandler.DEFAULT_INTEGRATION_BASE_URLS[target.slug];
      if (!resolvedBaseUrl) {
        recordAudit(400);
        return {
          ok:           false,
          status:       400,
          errorCode:    'missing_base_url',
          errorMessage: `No base_url configured for integration "${ target.slug }" account "${ target.accountId }". Set it via Settings → Integrations.`,
        };
      }

      let url: URL;
      try {
        url = this.destinationResolver.resolve(resolvedBaseUrl, reqPath, query);
      } catch (error) {
        recordAudit(400);
        return {
          ok:           false,
          status:       400,
          errorCode:    error instanceof IntegrationProxyDestinationError ? error.code : 'invalid_proxy_destination',
          errorMessage: error instanceof Error ? error.message : 'Proxy destination or path is invalid',
        };
      }

      const headers = this.headerSanitizer.buildUpstreamHeaders(extraHeaders);
      if (target.slug === 'grok') {
        const grokHeaders = await this.getGrokCliHeaders();
        for (const [name, value] of Object.entries(grokHeaders)) {
          if (!this.headerSanitizer.hasHeaderCaseInsensitive(headers, name)) {
            headers[name] = value;
          }
        }
      }

      const combinedSignal = this.combineSignals(input.disconnectSignal, input.dispatchSignal);
      const containerVaultActive = this.usesContainerVault();
      const brokerRequired = containerVaultActive || input.forwardedDispatch === true;
      const broker = this.getCredentialBroker();

      // Fail-closed broker authority: direct/legacy fetch is strictly unreachable whenever
      // usesContainerVaultAuthority() is true OR forwardedDispatch is set.
      if (brokerRequired || broker) {
        if (!broker) {
          recordAudit(503);
          return {
            ok:           false,
            status:       503,
            errorCode:    'vault_unavailable',
            errorMessage: 'Vault broker service identity is not configured',
          };
        }

        const injections = await this.buildBrokerInjections(target.slug);
        if (!injections.length) {
          if (brokerRequired) {
            recordAudit(403);
            return {
              ok:           false,
              status:       403,
              errorCode:    'credential_injection_unconfigured',
              errorMessage: 'Vault credential injection is not configured for this integration account',
            };
          }
          // Only reachable when !usesContainerVaultAuthority() AND !forwardedDispatch.
          return await this.executeLegacyFetch(
            svc, target, url, rawMethod, headers, body, combinedSignal, recordAudit,
          );
        }

        // Strip any caller-supplied header that matches a Vault injection header (case-insensitively)
        // so Vault-injected auth headers strictly replace and never append or collide.
        const injectedHeaderNames = injections
          .filter(injection => injection.target === 'header')
          .map(injection => injection.name);
        this.headerSanitizer.stripHeadersCaseInsensitive(headers, injectedHeaderNames);

        try {
          const brokerCtx = await this.issueBrokerContext(input.caller, target, combinedSignal);
          const forwarded = await this.vaultAskFirstBridge.executeWithApproval({
            conversationId:   input.caller.threadId || undefined,
            channel:          input.caller.wsChannel,
            toolName:         `proxy_${ target.slug }`,
            integrationLabel: target.slug,
            signal:           combinedSignal,
            humanWaitScope:   input.humanWaitScope,
            fallbackRequest:  {
              method: rawMethod,
              url:    url.toString(),
              ref:    { integrationId: target.slug, accountId: target.accountId },
            },
            execute: approvalId => {
              const brokerRequest: GenericIntegrationProxyBrokerRequest = {
                // Set exclusively by this verified handler — never copied from requestBody.
                authenticatedRoute: 'generic-integration-proxy',
                operation:          target.slug === 'slack' ? 'slack.web-api' : 'catalog.http',
                ref:                { integrationId: target.slug, accountId: target.accountId },
                url:                url.toString(),
                method:             rawMethod,
                headers,
                body,
                injections,
                responseType:       'json',
                ...(approvalId ? { approvalId } : {}),
              };
              return broker.execute(broker.requestFor(brokerCtx, brokerRequest), combinedSignal);
            },
          });

          // Upstream response headers are intentionally not relayed to the caller.
          recordAudit(forwarded.status);
          return {
            ok:     forwarded.status < 400,
            status: forwarded.status,
            result: forwarded.body,
            ...(forwarded.status >= 400 ? {
              errorCode:    'upstream_http_error',
              errorMessage: `Upstream integration returned HTTP ${ forwarded.status }`,
            } : {}),
          };
        } catch (error) {
          if (combinedSignal?.aborted) {
            recordAudit(499);
            return {
              ok:           false,
              status:       499,
              errorCode:    'caller_gone',
              errorMessage: 'The caller went away before the proxy call finished',
              cancelled:    true,
            };
          }
          const status = error instanceof VaultBrokerError && error.status >= 400 && error.status <= 599
            ? error.status
            : 403;
          const code = error instanceof VaultBrokerError ? error.code : 'broker_error';
          const message = error instanceof Error ? error.message : 'Credential broker failed';
          recordAudit(status);
          return {
            ok:           false,
            status,
            errorCode:    code,
            errorMessage: message,
          };
        }
      }

      // Strictly unreachable when usesContainerVaultAuthority() is true or forwardedDispatch is set.
      return await this.executeLegacyFetch(
        svc, target, url, rawMethod, headers, body, combinedSignal, recordAudit,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Proxy call failed';
      recordAudit(500);
      return {
        ok:           false,
        status:       500,
        errorCode:    'proxy_failed',
        errorMessage: message,
      };
    }
  }

  private async issueBrokerContext(
    caller: AuthenticatedIntegrationProxyCaller,
    target: { accountId: string; slug: string },
    combinedSignal: AbortSignal | undefined,
  ): Promise<ToolExecutionContext> {
    const contextSignal = combinedSignal
      ? AbortSignal.any([combinedSignal, AbortSignal.timeout(60_000)])
      : AbortSignal.timeout(60_000);

    // local_installation_cli NEVER mints synthetic agent_id claims.
    if (caller.mode === 'local_installation_cli' || !caller.executionContext) {
      return this.issueLocalBrokerContext({
        credentialScope: { integration_id: target.slug, account_id: target.accountId },
        requestId:       caller.requestId,
        signal:          contextSignal,
      });
    }

    const ctx = caller.executionContext;
    const issued = await this.issueLocalBrokerContext({
      agentId:             ctx.agent_id,
      podId:               ctx.pod_id,
      credentialScope:     ctx.credential_scope ?? { integration_id: target.slug, account_id: target.accountId },
      requestId:           caller.requestId,
      threadId:            ctx.thread_id,
      jobId:               ctx.job_id,
      workflowExecutionId: ctx.workflow_execution_id,
      orgId:               ctx.org_id,
      signal:              contextSignal,
    });
    // Preserve verified remote origin so Vault's AgentPolicyGate enforces onServer rules.
    return ctx.on_server === true ? { ...issued, on_server: true } : issued;
  }

  private async buildBrokerInjections(slug: string): Promise<BrokerInjection[]> {
    const auth = await this.getIntegrationAuthConfig(slug);
    const injections: BrokerInjection[] = [];
    if (slug === 'slack') {
      injections.push({ field: 'bot_token', target: 'header', name: 'authorization', scheme: 'Bearer' });
    } else if (auth?.auth.type === 'oauth2' || slug === 'grok') {
      injections.push({ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' });
    } else if (auth?.auth.type === 'bearer' || slug === 'cloudflare') {
      injections.push({
        field:  slug === 'cloudflare' ? 'api_token' : 'bearer_token',
        target: 'header',
        name:   'authorization',
        scheme: 'Bearer',
      });
    } else if (auth?.auth.type === 'apiKey' && auth.auth.header) {
      injections.push({ field: 'api_key', target: 'header', name: auth.auth.header, scheme: 'raw' });
    } else if (auth?.api_key_fallback?.enabled && auth.api_key_fallback.param_name) {
      injections.push({ field: 'api_key', target: 'query', name: auth.api_key_fallback.param_name, scheme: 'raw' });
    }
    return injections;
  }

  private async executeLegacyFetch(
    svc: IntegrationProxyIntegrationServicePort,
    target: { accountId: string; slug: string },
    url: URL,
    method: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal | undefined,
    recordAudit: (status: number) => void,
  ): Promise<IntegrationProxyExecutionOutcome> {
    // Vault-resolved auth strictly replaces any caller-supplied Authorization header (case-insensitively).
    let authApplied = false;
    const bearerValue = await svc.getIntegrationValue(target.slug, 'bearer_token', target.accountId);
    if (bearerValue?.value) {
      this.headerSanitizer.setHeaderReplacing(headers, 'Authorization', `Bearer ${ bearerValue.value }`);
      authApplied = true;
    } else {
      try {
        const oauthToken = await svc.getOAuthAccessToken(target.slug, target.accountId);
        if (oauthToken) {
          this.headerSanitizer.setHeaderReplacing(headers, 'Authorization', `Bearer ${ oauthToken }`);
          authApplied = true;
        }
      } catch { /* no oauth configured */ }

      if (!authApplied && target.slug === 'cloudflare') {
        const apiToken = await svc.getIntegrationValue(target.slug, 'api_token', target.accountId);
        if (apiToken?.value) {
          this.headerSanitizer.setHeaderReplacing(headers, 'Authorization', `Bearer ${ apiToken.value }`);
          authApplied = true;
        }
      }

      if (!authApplied) {
        const [basicUser, basicPass] = await Promise.all([
          svc.getIntegrationValue(target.slug, 'basic_username', target.accountId),
          svc.getIntegrationValue(target.slug, 'basic_password', target.accountId),
        ]);
        if (basicPass?.value) {
          const encoded = Buffer.from(`${ basicUser?.value ?? '' }:${ basicPass.value }`).toString('base64');
          this.headerSanitizer.setHeaderReplacing(headers, 'Authorization', `Basic ${ encoded }`);
          authApplied = true;
        }
      }

      if (!authApplied) {
        const apiKeyValue = await svc.getIntegrationValue(target.slug, 'api_key', target.accountId);
        if (apiKeyValue?.value) {
          url.searchParams.set('key', apiKeyValue.value);
        }
      }
    }

    const fetchInit: RequestInit = {
      method,
      headers,
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    };
    if (body && this.bodyMethods.has(method)) {
      fetchInit.body = JSON.stringify(body);
    }

    const upstream = await this.fetchImpl(url.toString(), fetchInit);
    const responseText = await upstream.text();
    let responseData: unknown;
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = responseText;
    }

    recordAudit(upstream.status);
    return {
      ok:     upstream.ok,
      status: upstream.status,
      result: responseData,
      ...(!upstream.ok ? {
        errorCode:    'upstream_http_error',
        errorMessage: `Upstream integration returned HTTP ${ upstream.status }`,
      } : {}),
    };
  }

  private combineSignals(
    disconnectSignal?: AbortSignal,
    dispatchSignal?: AbortSignal,
  ): AbortSignal | undefined {
    if (disconnectSignal && dispatchSignal) {
      return AbortSignal.any([disconnectSignal, dispatchSignal]);
    }
    return disconnectSignal ?? dispatchSignal;
  }

  private sanitizeAuditPath(reqPath: string): string {
    const queryIndex = reqPath.indexOf('?');
    const withoutQuery = queryIndex === -1 ? reqPath : reqPath.slice(0, queryIndex);
    const hashIndex = withoutQuery.indexOf('#');
    return hashIndex === -1 ? withoutQuery : withoutQuery.slice(0, hashIndex);
  }

  private mapPolicyOrAuthError(error: unknown): IntegrationProxyExecutionOutcome {
    if (error instanceof IntegrationProxySlugPolicyError) {
      return {
        ok:           false,
        status:       error.statusCode,
        errorCode:    error.code,
        errorMessage: error.message,
      };
    }
    if (error instanceof IntegrationProxyAuthError) {
      return {
        ok:           false,
        status:       error.statusCode,
        errorCode:    error.code,
        errorMessage: error.message,
      };
    }
    return {
      ok:           false,
      status:       403,
      errorCode:    'proxy_unauthorized',
      errorMessage: error instanceof Error ? error.message : 'Generic integration proxy caller is not authorized',
    };
  }
}
