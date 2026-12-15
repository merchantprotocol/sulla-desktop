// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import { lookup } from 'node:dns/promises';

import express from 'express';
import Redis from 'ioredis';
import { Pool } from 'pg';

import './toolDecisionPortRegistration.js';
import { executeCatalogTool, initializeCatalog, listTools, resolveTool, scopeToolExecutionContext } from './catalog.js';
import { config, validateConfig } from './config.js';
import { RedisRevocationStore, RequestStore } from './stores.js';
import { ProcessGuard } from './ProcessGuard.js';
import { RedisHealthProbe } from './RedisHealthProbe.js';
import { DatabaseHealthRepository } from './Repositories/DatabaseHealthRepository.js';
import { StartupDatabaseWait } from './StartupDatabaseWait.js';
import { CapabilityTokenClockRecovery } from './CapabilityTokenClockRecovery.js';
import { HostClockSyncClient } from './HostClockSyncClient.js';
import { CapabilityTokenError } from '../../../packages/runtime-protocol/src/capabilityToken.js';
import { RelayDesktopExecutor } from '../../../packages/relay-protocol/src/relayDesktopExecutor.js';
import { HttpDesktopExecutor, toolRequestRejectionStatus } from '../../../packages/runtime-protocol/src/desktopExecutor.js';

import type { ToolExecutionContext } from '../../../packages/runtime-protocol/src/executionContext.js';
import type { DesktopExecutor } from '../../../packages/runtime-protocol/src/desktopExecutor.js';
import { ToolRequestArguments } from '../../../packages/runtime-protocol/src/toolRequestArguments.js';
import { ClerkRawRequestEnvelope } from '../../../pkg/sulla-desktop/agent/integrations/clerk/ClerkRawRequestEnvelope.js';
import { ToolDeadlinePolicy } from '../../../packages/runtime-protocol/src/toolDeadlinePolicy.js';
import { LateToolResultStore } from '../../../pkg/sulla-desktop/runtime/LateToolResultStore.js';

validateConfig();
const toolDeadlines = new ToolDeadlinePolicy();
const lateToolResults = new LateToolResultStore();
process.env.SULLA_DATABASE_URL = config.databaseUrl;
process.env.SULLA_REDIS_URL = config.redisUrl;

const installationSecret = process.env.SULLA_API_TOKEN ?? '';
const hostApiPort = Number(process.env.SULLA_API_PORT ?? 3000);
const hostClockSyncClient = Buffer.byteLength(installationSecret) >= 32 && Number.isInteger(hostApiPort) && hostApiPort > 0 && hostApiPort <= 65_535
  ? new HostClockSyncClient(`http://host.sulla.internal:${ hostApiPort }/internal/runtime/sync-clock`, installationSecret)
  : undefined;
const capabilityTokenRecovery = new CapabilityTokenClockRecovery(async() => {
  if (!hostClockSyncClient) throw new Error('Authenticated Desktop clock synchronization is unavailable');
  await hostClockSyncClient.synchronize();
});

const guard = new ProcessGuard({ name: 'sulla-tools' }).catchCrashes();
const app = express();
// ioredis reconnects with backoff on its own; the listener keeps a dropped connection from
// being reported as an unhandled error and /healthz reports it until Redis is back.
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
redis.on('error', error => console.warn('[sulla-tools] Redis connection error; reconnecting:', error.message));
const pool = new Pool({ connectionString: config.databaseUrl, max: 10, connectionTimeoutMillis: 2_000 });
// An idle client dropped by Postgres is discarded and the next query reconnects.
pool.on('error', error => console.warn('[sulla-tools] idle database connection lost; reconnecting on next use:', error.message));
const databaseHealth = new DatabaseHealthRepository(pool);
const redisHealth = new RedisHealthProbe(redis);
const revocations = new RedisRevocationStore(redis);
const requests = new RequestStore(redis, pool);
const desktop: DesktopExecutor = config.relayUrl && config.relayToken
  ? new RelayDesktopExecutor({ relayUrl: config.relayUrl, serviceToken: config.relayToken, deviceId: config.relayDeviceId || undefined })
  : config.desktopExecutorUrl && config.desktopExecutorToken
    ? new HttpDesktopExecutor(config.desktopExecutorUrl, config.desktopExecutorToken)
    : { execute: async() => ({ success: false, error: { code: 'executor_unconfigured', message: 'This tool requires a configured Desktop executor or relay' } }) };

function normalizedAddress(value: string | undefined): string {
  return String(value ?? '').replace(/^::ffff:/, '');
}

async function assertAgentContainerCaller(request: express.Request, ctx: ToolExecutionContext): Promise<void> {
  const pod = String(ctx.pod_id ?? '');
  if (!/^sulla-agent-[a-zA-Z0-9_.-]+$/.test(pod)) throw new Error('Agent-local capability is not bound to a valid container');
  const callers = new Set((await lookup(pod, { all: true })).map(result => normalizedAddress(result.address)));
  const source = normalizedAddress(request.socket.remoteAddress);
  if (!source || !callers.has(source)) throw new Error('Agent-local capability does not belong to the calling container');
}

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
// Unhealthy while Redis or Postgres is unreachable; Desktop restarts the container if it stays that way.
app.get('/healthz', async(_request, response) => {
  const [redisUp, databaseUp] = await Promise.all([redisHealth.reachable(), databaseHealth.reachable()]);

  if (redisUp && databaseUp) response.json({ status: 'ok' });
  else response.status(503).json({ status: 'unhealthy', redis: redisUp, database: databaseUp });
});

function help(category?: string): string {
  const selected = listTools(category);
  if (category) {
    return `\n## ${ category }\n${ selected.map(tool => `  ${ tool.name }\n    ${ tool.description }\n    Target: ${ tool.executionTarget }`).join('\n') }\n`;
  }
  const counts = new Map<string, number>();
  for (const tool of selected) counts.set(tool.category, (counts.get(tool.category) ?? 0) + 1);
  return `\nsulla — unified CLI for Sulla Desktop\n${ '═'.repeat(60) }\n\nCategories:\n${ [...counts].map(([name, count]) => `  ${ name.padEnd(22) } (${ count } tools)`).join('\n') }\n`;
}

app.get('/v1/tools/help', (_request, response) => response.type('text/plain').send(help()));
app.get('/v1/tools/help/:category', (request, response) => {
  const category = String(request.params.category);
  if (listTools(category).length === 0) return response.status(404).json({ success: false, error: { code: 'category_not_found', message: `Category ${ category } was not found` } });
  response.type('text/plain').send(help(category));
});

app.post('/v1/proxy/:accountId/:slug', async(request, response) => {
  const requestId = String(request.header('X-Request-Id') ?? crypto.randomUUID());
  response.setHeader('X-Request-Id', requestId);
  // Track the caller from route entry, so a disconnect during verification is not missed.
  const callerGone = new AbortController();
  response.on('close', () => { if (!response.writableEnded) callerGone.abort() });
  if (request.params.slug !== 'clerk') {
    const accountId = String(request.params.accountId);
    const slug = String(request.params.slug);
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(accountId) || !/^[A-Za-z0-9._-]{1,128}$/.test(slug)) {
      return response.status(400).json({ success: false, error: { code: 'invalid_proxy_target', message: 'Proxy account and integration identifiers are invalid' }, request_id: requestId });
    }
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
      return response.status(400).json({ success: false, error: { code: 'invalid_proxy_request', message: 'Proxy request must be a JSON object' }, request_id: requestId });
    }
    const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
    let ctx: ToolExecutionContext;
    try {
      const claims = await capabilityTokenRecovery.verify(bearer, config.signingKey, {
        category: 'integration_proxy', tool: 'request', revocations,
      });
      if (claims.iss !== 'sulla-desktop' || !claims.agent_id || !claims.pod_id) {
        throw new CapabilityTokenError('invalid', 'Proxy capability is missing its authenticated caller identity');
      }
      const scope = claims.credential_scope;
      if (scope && (
        (scope.integration_id !== undefined && scope.integration_id !== slug) ||
        (scope.account_id !== undefined && scope.account_id !== accountId) ||
        scope.item_id !== undefined || scope.repository !== undefined
      )) {
        return response.status(403).json({ success: false, error: { code: 'credential_scope', message: 'Proxy target is outside the caller credential scope' }, request_id: requestId });
      }
      ctx = {
        ...claims,
        credential_scope: { integration_id: slug, account_id: accountId },
        request_id: requestId,
      };
      // A signed lease is still bound to the container that received it; reject replay from another pod.
      await assertAgentContainerCaller(request, ctx);
    } catch (error) {
      const auth = error instanceof CapabilityTokenError ? error : new CapabilityTokenError('invalid', 'Capability verification failed');
      return response.status(auth.code === 'scope' ? 403 : 401).json({ success: false, error: { code: auth.code, message: auth.message }, request_id: requestId });
    }

    if (callerGone.signal.aborted || response.destroyed) return;
    try {
      const result = await desktop.execute(ctx, 'integration_proxy', 'request', {
        accountId,
        slug,
        request: request.body,
      }, { deadlineMs: config.requestTimeoutMs, signal: callerGone.signal });
      if (!result.success) {
        const details = result.error?.details && typeof result.error.details === 'object' ? result.error.details as Record<string, unknown> : {};
        const resultStatus = (result as typeof result & { status?: unknown }).status;
        const status = typeof details.httpStatus === 'number' && Number.isInteger(details.httpStatus) && details.httpStatus >= 400 && details.httpStatus <= 599
          ? details.httpStatus
          : typeof resultStatus === 'number' && Number.isInteger(resultStatus) && resultStatus >= 400 && resultStatus <= 599
            ? resultStatus
            : toolRequestRejectionStatus(result.error?.code) ?? (result.error?.code === 'deadline_exceeded' ? 504 : 503);
        return response.status(status).json({ ...result, request_id: requestId });
      }
      return response.json({ ...result, request_id: requestId });
    } catch {
      return response.status(503).json({ success: false, error: { code: 'desktop_unavailable', message: 'Desktop proxy dispatch is unavailable' }, request_id: requestId });
    }
  }
  const tool = resolveTool('clerk', 'raw_request');
  if (!tool) return response.status(503).json({ success: false, error: { code: 'clerk_unavailable', message: 'Clerk is not available in this tool catalog.' }, request_id: requestId });
  const body = request.body;
  const proxyRefusal = new ClerkRawRequestEnvelope().refusal(body, 'proxy');
  if (proxyRefusal) {
    return response.status(400).json({ success: false, error: { code: 'invalid_clerk_envelope', message: proxyRefusal }, request_id: requestId });
  }
  const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
  let ctx: ToolExecutionContext;
  try {
    const claims = await capabilityTokenRecovery.verify(bearer, config.signingKey, { category: 'clerk', tool: tool.name, revocations });
    ctx = { ...claims, request_id: requestId };
  } catch (error) {
    const auth = error instanceof CapabilityTokenError ? error : new CapabilityTokenError('invalid', 'Capability verification failed');
    return response.status(auth.code === 'scope' ? 403 : 401).json({ success: false, error: { code: auth.code, message: auth.message }, request_id: requestId });
  }
  const args = { ...(body as Record<string, unknown>), accountId: String(request.params.accountId) };
  try {
    ctx = await scopeToolExecutionContext(ctx, tool, args);
    const deadlineMs = toolDeadlines.deadlineMs(tool.name, tool.operationTypes, { category: tool.category, manifestDeadlineMs: tool.deadlineMs, args });
    // A disconnected caller ends the Desktop call and any approval wait; one already gone sends nothing.
    if (callerGone.signal.aborted || response.destroyed) return;
    const result = await desktop.execute(ctx, 'clerk', 'raw_request', args, { deadlineMs, operationTypes: tool.operationTypes, signal: callerGone.signal, clerkToolSession: request.header('X-Sulla-Tool-Session') });
    if (!result.success) {
      const details = result.error?.details && typeof result.error.details === 'object' ? result.error.details as Record<string, unknown> : {};
      const resultStatus = (result as typeof result & { status?: unknown }).status;
      const status = typeof details.httpStatus === 'number' && Number.isInteger(details.httpStatus) && details.httpStatus >= 400 && details.httpStatus <= 599
        ? details.httpStatus
        : typeof resultStatus === 'number' && Number.isInteger(resultStatus) && resultStatus >= 400 && resultStatus <= 599
          ? resultStatus
        : toolRequestRejectionStatus(result.error?.code) ?? (result.error?.code === 'deadline_exceeded' ? 504 : 503);
      const retry = details.retryAfter ?? (result as typeof result & { retryAfter?: unknown }).retryAfter;
      const retryAfter = typeof retry === 'string' && /^\d{1,15}$/.test(retry) && Number.isSafeInteger(Number(retry)) && Number(retry) > 0
        ? String(Number(retry))
        : undefined;
      if (status === 429 && retryAfter) response.setHeader('Retry-After', retryAfter);
      return response.status(status).json({ ...result, ...(retryAfter ? { retryAfter } : {}), request_id: requestId });
    }
    return response.json({ ...result, request_id: requestId });
  } catch (error) {
    return response.status(503).json({ success: false, error: { code: 'clerk_unavailable', message: 'Clerk needs a running Desktop executor.' }, request_id: requestId });
  }
});

app.post('/v1/tools/internal/:category/:tool/call', async(request, response) => {
  const requestId = String(request.header('X-Request-Id') ?? crypto.randomUUID());
  // A stopped or disconnected caller ends a forwarded Desktop call, including an approval wait it is in.
  // Tracked from route entry, so a disconnect during verification is not missed.
  const callerGone = new AbortController();
  response.on('close', () => { if (!response.writableEnded) callerGone.abort() });
  response.setHeader('X-Request-Id', requestId);
  const category = String(request.params.category);
  const requested = String(request.params.tool);
  const tool = resolveTool(category, requested);
  if (!tool) return response.status(404).json({ success: false, error: { code: 'tool_not_found', message: `Tool ${ category }/${ requested } was not found` }, request_id: requestId });
  const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '');
  let ctx: ToolExecutionContext;
  try {
    const claims = await capabilityTokenRecovery.verify(bearer, config.signingKey, { category, tool: tool.name, revocations });
    ctx = { ...claims, request_id: requestId };
    if (tool.executionTarget === 'agent-local') await assertAgentContainerCaller(request, ctx);
  } catch (error) {
    const auth = error instanceof CapabilityTokenError ? error : new CapabilityTokenError('invalid', 'Capability verification failed');
    const status = auth.code === 'scope' ? 403 : 401;
    return response.status(status).json({ success: false, error: { code: auth.code, message: auth.message }, request_id: requestId });
  }

  const toolRefusal = category === 'clerk' && tool.name === 'clerk_raw_request' ? new ClerkRawRequestEnvelope().refusal(request.body, 'tool') : undefined;
  if (toolRefusal) {
    return response.status(400).json({ success: false, error: { code: 'invalid_clerk_envelope', message: toolRefusal }, request_id: requestId });
  }
  const args = ToolRequestArguments.normalize(request.body);
  try {
    ctx = await scopeToolExecutionContext(ctx, tool, args);
  } catch (error) {
    return response.status(403).json({
      success: false,
      error:   { code: 'credential_scope', message: error instanceof Error ? error.message : 'Credential scope denied' },
      request_id: requestId,
    });
  }
  const idempotencyKey = category === 'clerk' ? undefined : request.header('Idempotency-Key');
  if (idempotencyKey && !await requests.reserveIdempotency(`${ ctx.sub }:${ idempotencyKey }`)) {
    return response.status(409).json({ success: false, error: { code: 'duplicate_request', message: 'Idempotency key was already used' }, request_id: requestId });
  }

  let status = 200;
  const deadlineMs = toolDeadlines.deadlineMs(tool.name, tool.operationTypes, { category: tool.category, manifestDeadlineMs: tool.deadlineMs, args });
  const startedAt = Date.now();
  try {
    const result = tool.executionTarget === 'catalog'
      ? await (async() => {
        let timedOut = false;
        const execution = executeCatalogTool(ctx, tool, args);
        execution.then(value => {
          if (!timedOut) return;
          const late = lateToolResults.record(requestId, { success: true, result: value });
          console.warn(`[sulla-tools] Late tool result for ${ requestId }: ${ late.outcome }`);
        }, error => {
          if (!timedOut) return;
          const late = lateToolResults.record(requestId, undefined, error);
          console.warn(`[sulla-tools] Late tool result for ${ requestId }: ${ late.outcome }`);
        });
        let timer!: ReturnType<typeof setTimeout>;
        try {
          return await Promise.race([
            execution,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(new Error('Tool deadline exceeded'));
              }, deadlineMs);
            }),
          ]);
        } finally {
          clearTimeout(timer!);
        }
      })()
      : await desktop.execute(ctx, category, requested, args, { deadlineMs, operationTypes: tool.operationTypes, signal: callerGone.signal,
        ...(category === 'clerk' ? { clerkToolSession: request.header('X-Sulla-Tool-Session') } : {}),
      });
    if (tool.executionTarget !== 'catalog') {
      const forwarded = result as Awaited<ReturnType<typeof desktop.execute>>;
      const details = forwarded.error?.details && typeof forwarded.error.details === 'object' ? forwarded.error.details as Record<string, unknown> : {};
      const claimedStatus = details.httpStatus ?? (forwarded as typeof forwarded & { status?: unknown }).status;
      if (!forwarded.success) status = category === 'clerk' && typeof claimedStatus === 'number' && Number.isInteger(claimedStatus) && claimedStatus >= 400 && claimedStatus <= 599
        ? claimedStatus
        : toolRequestRejectionStatus(forwarded.error?.code) ?? (forwarded.error?.code === 'deadline_exceeded' ? 504 : 503);
      const retry = details.retryAfter ?? (forwarded as typeof forwarded & { retryAfter?: unknown }).retryAfter;
      const retryAfter = category === 'clerk' && typeof retry === 'string' && /^\d{1,15}$/.test(retry) && Number.isSafeInteger(Number(retry)) && Number(retry) > 0
        ? String(Number(retry))
        : undefined;
      if (status === 429 && retryAfter) response.setHeader('Retry-After', retryAfter);
      return response.status(status).json({ ...forwarded, request_id: requestId });
    }
    response.json({ success: true, result, request_id: requestId });
  } catch (error) {
    const timedOut = error instanceof Error && /deadline exceeded/i.test(error.message);
    status = timedOut ? 504 : 500;
    response.status(status).json({
      success: false,
      error: {
        code: timedOut ? 'deadline_exceeded' : 'tool_execution_failed',
        message: error instanceof Error ? error.message : String(error),
        ...(timedOut ? { details: toolDeadlines.timeoutDetails(tool.name, deadlineMs, Date.now() - startedAt, tool.operationTypes) } : {}),
      },
      request_id: requestId,
    });
  } finally {
    await requests.audit({ requestId, jti: ctx.jti, subject: ctx.sub, category, tool: tool.name, target: tool.executionTarget, status }).catch(error => console.error('[sulla-tools] audit failed', error));
  }
});

app.use((_request: express.Request, response: express.Response) => response.status(404).json({ success: false, error: { code: 'not_found', message: 'Endpoint not found' } }));

app.use((error: any, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  response.status(error?.type === 'entity.parse.failed' ? 400 : 500).json({ success: false, error: { code: 'bad_request', message: error instanceof Error ? error.message : String(error) } });
});

async function main(): Promise<void> {
  // Postgres may still be starting (or its DNS name not registered yet): wait, bounded.
  await new StartupDatabaseWait({ name: 'sulla-tools' }).until('connect', () => pool.query('SELECT 1'));
  await initializeCatalog();
  await requests.initialize();
  const server = app.listen(config.port, '0.0.0.0', () => console.log(`[sulla-tools] listening on :${ config.port }`));
  guard.handleSignals(async() => {
    server.closeIdleConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    // Redis may already be gone; a hard disconnect still lets shutdown finish.
    await redis.quit().catch(() => redis.disconnect());
    await pool.end();
  });
}

// A failed start must end the process so Docker restarts it.
main().catch(error => guard.fatal('startup failed', error));
