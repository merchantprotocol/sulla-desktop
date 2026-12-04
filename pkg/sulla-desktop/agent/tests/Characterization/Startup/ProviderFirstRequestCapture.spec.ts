// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, request as createHttpRequest, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { createCodexService } from '../../../languagemodels/CodexService';
import { buildCodexMcpOverrides } from '../../../languagemodels/codexMcpConfig';
import {
  withProviderExecutionTransport,
  type ProviderExecutionTransport,
  type ProviderName,
  type ProviderProcessLaunch,
  type ProviderTerminationRequest,
  type ProviderTransportContext,
} from '../../../languagemodels/ProviderExecutionTransport';

const syntheticFixtures = vi.hoisted(() => ({
  mcpUrl: '',
  sessionNumber: 0,
  host: {
    running: true,
    registerSession: vi.fn(() => ({
      id: 'synthetic-mcp-session',
      url: 'http://127.0.0.1/mcp',
      header: 'Bearer synthetic-mcp-session',
      revoke: vi.fn(),
    })),
    rebindSession: vi.fn(() => false),
  },
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: () => syntheticFixtures.host }));
vi.mock('@pkg/main/firstRun/firstRunTrace', () => ({ firstRunTrace: () => undefined }));
vi.mock('../../../languagemodels/providerSessionStore', () => ({
  providerSessionStore: { get: async() => undefined, set: async() => undefined, delete: async() => undefined },
}));
vi.mock('../../../services/AgentContainerRuntimeRegistry', () => ({ currentAgentContainerRuntime: () => undefined }));
vi.mock('../../../tools/agents/workerMessaging', () => ({ prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => prompt }));

type CapturedComponents = {
  provider: ProviderName;
  cwd: string;
  model: string;
  system: string;
  messages: string;
  inlinePromptInInput: boolean;
  toolSchema: string;
  toolIdentities: string[];
  metadata: string | null;
};

type SafeDiff = { provider: string; changedCategories: string[]; changedCount: number; requests: number };

type CapturePhase =
  | 'network_preflight'
  | 'cli_preflight'
  | 'fixture_setup'
  | 'provider_receiver_setup'
  | 'synthetic_mcp_setup'
  | 'claude_service_setup'
  | 'claude_first_request'
  | 'claude_second_request'
  | 'claude_compare'
  | 'codex_service_setup'
  | 'codex_first_request'
  | 'codex_second_request'
  | 'codex_compare'
  | 'cleanup';

class LoopbackMcpServer {
  private readonly app = express();
  private readonly server: Server = createServer(this.app);
  private started = false;

  constructor() {
    this.app.use(express.json({ limit: '64kb' }));
    this.app.post('/mcp', async(request, response) => {
      if (request.body?.jsonrpc === '2.0' && request.body?.method === 'notifications/initialized') {
        response.sendStatus(202);
        return;
      }

      const mcp = new McpServer({ name: 'sulla-native', version: '1.0.0' }, { capabilities: { tools: {} } });
      mcp.registerTool('synthetic_probe', { description: 'Harmless synthetic startup evidence tool.' }, async() => ({
        content: [{ type: 'text' as const, text: 'synthetic tool response' }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      response.on('close', () => {
        try { transport.close() } catch { /* already closed */ }
        try { mcp.close() } catch { /* already closed */ }
      });
      await mcp.connect(transport);
      await transport.handleRequest(request as never, response as never, request.body);
    });
    this.app.get('/mcp', (_request, response) => response.sendStatus(405));
    this.app.delete('/mcp', (_request, response) => response.sendStatus(405));
  }

  async start(): Promise<string> {
    if (this.started) throw new Error('synthetic MCP server already started');
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    this.started = true;
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('synthetic MCP listener did not bind');
    return `http://127.0.0.1:${ address.port }/mcp`;
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    this.started = false;
  }
}

type LoopbackHttpResponse = { statusCode: number; text: () => Promise<string>; cancel: () => void };

class LoopbackHttpClient {
  send(url: string, method: string, body?: string): Promise<LoopbackHttpResponse> {
    const target = new URL(url);
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') {
      throw new Error('synthetic HTTP client requires a 127.0.0.1 endpoint');
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const outgoing = createHttpRequest(target, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
      }, (incoming: IncomingMessage) => {
        settled = true;
        let bodyPromise: Promise<string> | undefined;
        resolve({
          statusCode: incoming.statusCode ?? 0,
          text: () => {
            bodyPromise ??= new Promise((resolveBody, rejectBody) => {
              const chunks: Buffer[] = [];
              incoming.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
              incoming.on('end', () => {
                const bytes = Buffer.concat(chunks);
                chunks.forEach(part => part.fill(0));
                resolveBody(bytes.toString('utf8'));
                bytes.fill(0);
              });
              incoming.on('error', error => {
                chunks.forEach(part => part.fill(0));
                rejectBody(error);
              });
            });
            return bodyPromise;
          },
          cancel: () => {
            incoming.destroy();
            outgoing.destroy();
          },
        });
      });
      outgoing.once('error', error => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      outgoing.end(body);
    });
  }
}

class RequestPrefixProjector {
  project(provider: ProviderName, cwd: string, body: unknown): CapturedComponents {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('unsupported provider request schema');
    const request = body as Record<string, unknown>;
    const inlinePromptInInput = provider === 'codex' && request.instructions === undefined && Array.isArray(request.input);
    const systemField = provider === 'claude-code' ? request.system : request.instructions ?? (inlinePromptInInput ? '' : undefined);
    const messagesField = provider === 'claude-code' ? request.messages : request.input;
    const rawTools = request.tools;
    if (typeof request.model !== 'string' || systemField === undefined || messagesField === undefined || !Array.isArray(rawTools)) {
      const schemaIndicators = new Map<string, boolean>([
        ['model_string', typeof request.model === 'string'],
        ['system', request.system !== undefined],
        ['instructions', request.instructions !== undefined],
        ['messages_array', Array.isArray(request.messages)],
        ['input_array', Array.isArray(request.input)],
        ['tools_array', Array.isArray(request.tools)],
      ]);
      const present = [...schemaIndicators].filter(([, exists]) => exists).map(([name]) => name).join(',') || 'none';
      throw new Error(`unsupported provider request schema; present=${ present }`);
    }

    const toolIdentities = rawTools.map(tool => this.classifyTool(tool));
    if (!toolIdentities.some(identity => identity.startsWith('function:') && identity.includes('synthetic_probe'))) {
      throw new Error(`synthetic MCP tool missing from request; shape=${ this.toolShapeSummary(rawTools) }`);
    }

    const system = JSON.stringify(systemField);
    const messages = JSON.stringify(messagesField);
    const agentPrompt = inlinePromptInInput ? messages : system;
    if (!agentPrompt.includes('SYNTHETIC_AGENT_PROMPT_SENTINEL') || !messages.includes('SYNTHETIC_USER_REQUEST_SENTINEL')) {
      throw new Error('synthetic agent prompt not present in provider request');
    }
    const metadata = request.metadata === undefined ? null : JSON.stringify(request.metadata);
    if (metadata === undefined) throw new Error('unsupported provider metadata schema');

    return {
      provider,
      cwd,
      model: request.model,
      system,
      messages,
      inlinePromptInInput,
      // Preserve every descriptor and field verbatim for exact prefix comparison.
      toolSchema: JSON.stringify(rawTools),
      toolIdentities,
      metadata,
    };
  }

  private classifyTool(tool: unknown): string {
    const reject = (): never => {
      const itemType = tool === null ? 'null' : Array.isArray(tool) ? 'array' : typeof tool;
      const descriptor = tool && typeof tool === 'object' && !Array.isArray(tool)
        ? tool as Record<string, unknown>
        : {};
      throw new Error(`unsupported provider tool schema; shape=item_${ itemType }_type_${ this.shapeType(descriptor.type) }_name_${ this.shapeType(descriptor.name) }`);
    };

    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return reject();
    const descriptor = tool as Record<string, unknown>;
    if (descriptor.type === undefined || descriptor.type === 'function') {
      if (typeof descriptor.name !== 'string' || descriptor.name.length === 0) return reject();
      return `function:${ descriptor.name }`;
    }
    if (typeof descriptor.type !== 'string' || descriptor.type.length === 0 ||
      (descriptor.name !== undefined && typeof descriptor.name !== 'string')) return reject();
    return `non_function:${ descriptor.type }`;
  }

  private shapeType(value: unknown): string {
    if (value === undefined) return 'missing';
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
  }

  private toolShapeSummary(rawTools: unknown[]): string {
    const shapes = rawTools.slice(0, 6).map((tool, index) => {
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
        return `item_${ index }_${ this.shapeType(tool) }`;
      }
      const descriptor = tool as Record<string, unknown>;
      const nestedFunction = descriptor.function && typeof descriptor.function === 'object' && !Array.isArray(descriptor.function)
        ? descriptor.function as Record<string, unknown>
        : {};
      return `item_${ index }_object_type_${ this.shapeType(descriptor.type) }_name_${ this.shapeType(descriptor.name) }_function_${ this.shapeType(descriptor.function) }_function_name_${ this.shapeType(nestedFunction.name) }_mcp_${ this.shapeType(descriptor.mcp) }`;
    });
    if (rawTools.length > shapes.length) shapes.push(`more_${ rawTools.length - shapes.length }`);
    return `count_${ rawTools.length }_${ shapes.join('__') || 'empty'}`;
  }

  compare(first: CapturedComponents, second: CapturedComponents): SafeDiff {
    const categories = new Set<string>();
    this.classifySerializedText(first.system, second.system, 'system_context', first.cwd, second.cwd, categories);
    const messageCategory = first.inlinePromptInInput ? 'request_input' : 'user_message_context';
    this.classifySerializedText(first.messages, second.messages, messageCategory, first.cwd, second.cwd, categories);

    if (first.inlinePromptInInput !== second.inlinePromptInInput) categories.add('request_schema');
    if (first.model !== second.model) categories.add('model');
    if (first.toolIdentities.join('\0') !== second.toolIdentities.join('\0')) categories.add('tool_order_or_set');
    else if (first.toolSchema !== second.toolSchema) categories.add('tool_schema');
    if (first.metadata !== second.metadata) categories.add('metadata');
    return {
      provider: first.provider,
      changedCategories: [...categories],
      changedCount: categories.size,
      requests: 2,
    };
  }

  private classifySerializedText(
    firstValue: string,
    secondValue: string,
    generalCategory: string,
    firstCwd: string,
    secondCwd: string,
    categories: Set<string>,
  ): void {
    if (firstValue === secondValue) return;

    // Compare raw serialized text first. Only classify the difference as a
    // synthetic cwd change when substituting each known synthetic path makes
    // the exact strings equal; no normalized value is used as evidence.
    const cwdOnly = firstCwd !== secondCwd && firstValue.includes(firstCwd) && secondValue.includes(secondCwd) &&
      firstValue.split(firstCwd).join('<synthetic-workspace>') === secondValue.split(secondCwd).join('<synthetic-workspace>');
    categories.add(cwdOnly ? 'working_directory' : generalCategory);
  }
}

class LoopbackProviderReceiver {
  private readonly server = createServer((request, response) => { void this.handleRequest(request, response) });
  private pending: {
    provider: ProviderName;
    cwd: string;
    resolve: (capture: CapturedComponents) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private readonly projector = new RequestPrefixProjector();
  private readonly httpClient = new LoopbackHttpClient();
  private started = false;
  private port = 0;

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('synthetic provider listener did not bind');
    this.port = address.port;
    this.started = true;
  }

  baseUrl(provider: ProviderName): string {
    if (!this.started) throw new Error('synthetic provider listener is not ready');
    const origin = `http://127.0.0.1:${ this.port }`;
    return provider === 'codex' ? `${ origin }/v1` : origin;
  }

  waitFor(provider: ProviderName, cwd: string): Promise<CapturedComponents> {
    if (this.pending) throw new Error('only one provider capture may be active');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(new Error('loopback provider request was not captured'));
      }, 30_000);
      this.pending = { provider, cwd, resolve, reject, timer };
    });
  }

  safeDiff(first: CapturedComponents, second: CapturedComponents): SafeDiff {
    return this.projector.compare(first, second);
  }

  requestLocal(provider: ProviderName, path: string, method: string, body?: string): Promise<LoopbackHttpResponse> {
    return this.httpClient.send(new URL(path, this.baseUrl(provider)).toString(), method, body);
  }

  async close(): Promise<void> {
    if (!this.started) return;
    if (this.pending) this.settle(new Error('capture receiver closed before request arrived'));
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    this.started = false;
    this.port = 0;
  }

  private async handleRequest(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse): Promise<void> {
    const capture = this.pending;
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const expectedPath = capture?.provider === 'claude-code' ? '/v1/messages' : '/v1/responses';
    if (capture?.provider === 'claude-code' && request.method === 'HEAD' && path.startsWith('/api/')) {
      request.resume();
      response.writeHead(204, { allow: 'HEAD' }).end();
      return;
    }
    if (capture?.provider === 'claude-code' && request.method === 'POST' && path === '/v1/messages/count_tokens') {
      await this.replyToTokenCountRequest(request, response);
      return;
    }
    if (!capture || request.method !== 'POST' || path !== expectedPath) {
      request.resume();
      response.writeHead(403).end();
      if (capture) {
        this.settle(new Error(`provider used an unsupported endpoint; route=${ this.safeRouteCategory(path) }; method=${ this.safeMethodCategory(request.method) }`));
      }
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        chunks.forEach(part => part.fill(0));
        chunks.length = 0;
        request.resume();
        response.writeHead(413).end();
        this.settle(new Error('provider request exceeded the bounded capture size'));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    request.on('error', () => this.settle(new Error('provider request stream failed')));
    request.on('end', () => {
      if (this.pending !== capture) return;
      const bytes = Buffer.concat(chunks);
      let body: unknown;
      try {
        body = JSON.parse(bytes.toString('utf8'));
      } catch {
        bytes.fill(0);
        chunks.forEach(part => part.fill(0));
        this.settle(new Error('provider request was not JSON'));
        response.writeHead(400).end();
        return;
      }
      bytes.fill(0);
      chunks.forEach(part => part.fill(0));
      try {
        const projection = this.projector.project(capture.provider, capture.cwd, body);
        body = undefined;
        this.settle(undefined, projection);
        // Keep the first request open until the caller aborts its synthetic turn.
        // No provider response is fabricated, and no request is retried upstream.
        response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        response.flushHeaders();
      } catch (error) {
        body = undefined;
        this.settle(new Error(error instanceof Error ? error.message : 'provider request schema rejected'));
        response.writeHead(400).end();
      }
    });
  }

  private settle(error?: Error, value?: CapturedComponents): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else if (value) pending.resolve(value);
  }

  private safeRouteCategory(path: string): string {
    if (path === '/v1/messages') return 'v1_messages';
    if (path === '/messages') return 'messages';
    if (path === '/v1/messages/count_tokens') return 'v1_messages_count_tokens';
    if (path === '/api/v1/messages') return 'api_v1_messages';
    if (path === '/api/v1/messages/count_tokens') return 'api_v1_messages_count_tokens';
    if (path === '/v1/responses') return 'v1_responses';
    if (path === '/responses') return 'responses';
    if (path === '/api/v1/responses') return 'api_v1_responses';
    if (path === '/v1/models') return 'v1_models';
    if (path === '/models') return 'models';
    if (path === '/api/v1/models') return 'api_v1_models';
    if (path.startsWith('/v1/messages/')) return 'v1_messages_subroute';
    if (path.startsWith('/v1/responses/')) return 'v1_responses_subroute';
    if (path.startsWith('/v1/models/')) return 'v1_models_subroute';
    if (path.startsWith('/api/v1/messages/')) return 'api_v1_messages_subroute';
    if (path.startsWith('/api/v1/responses/')) return 'api_v1_responses_subroute';
    if (path.startsWith('/api/v1/models/')) return 'api_v1_models_subroute';
    if (path.endsWith('/messages')) return 'messages_subroute';
    if (path.endsWith('/responses')) return 'responses_subroute';
    if (path.endsWith('/models')) return 'models_subroute';
    if (path.startsWith('/api/v1/')) return 'api_v1_other';
    if (path.startsWith('/api/')) return 'api_other';
    if (path.startsWith('/v1/')) return 'v1_other';
    return path === '/' ? 'root' : 'other';
  }

  private safeMethodCategory(method: string): string {
    const categories = new Map<string, string>([
      ['GET', 'get'],
      ['HEAD', 'head'],
      ['POST', 'post'],
      ['PUT', 'put'],
      ['PATCH', 'patch'],
      ['DELETE', 'delete'],
      ['OPTIONS', 'options'],
      ['CONNECT', 'connect'],
    ]);
    return categories.get(method) ?? 'other';
  }

  private async replyToTokenCountRequest(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    const maxBodySize = 64 * 1024;
    let size = 0;
    let rejected = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodySize && !rejected) {
        rejected = true;
        response.writeHead(413).end();
      }
    });
    request.on('error', () => {
      if (!response.headersSent) response.writeHead(400).end();
    });
    request.on('end', () => {
      if (rejected) return;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 1 }));
    });
  }
}

class SyntheticProviderTransport implements ProviderExecutionTransport {
  readonly runtime = 'container' as const;
  readonly files = {
    write: async(request: { context: ProviderTransportContext; suggestedName: string; data: string | Buffer; mode?: number }) => {
      const fileDirectory = join(this.root, 'provider-files');
      await mkdir(fileDirectory, { recursive: true, mode: 0o700 });
      const name = `${ randomUUID() }-${ request.suggestedName.replace(/[^a-zA-Z0-9_.-]/g, '-') }`;
      const filePath = join(fileDirectory, name);
      await writeFile(filePath, request.data, { mode: request.mode ?? 0o600 });
      let disposed = false;
      return {
        path: filePath,
        dispose: () => {
          if (disposed) return;
          disposed = true;
          void rm(filePath, { force: true });
        },
      };
    },
  };
  private readonly processes = new Set<ChildProcessWithoutNullStreams>();
  private readonly claudeMcpConfig: string;
  private readonly cliHome: string;
  private readonly homeReady: Promise<void>;

  constructor(
    private readonly provider: ProviderName,
    private readonly root: string,
    private readonly receiver: LoopbackProviderReceiver,
    mcpUrl: string,
    private readonly cliPath: string,
  ) {
    this.claudeMcpConfig = join(root, 'synthetic-claude-mcp.json');
    this.cliHome = join(root, provider === 'codex' ? 'codex-home' : 'claude-home');
    this.homeReady = this.prepareHome(mcpUrl);
  }

  private async prepareHome(mcpUrl: string): Promise<void> {
    await mkdir(this.cliHome, { recursive: true, mode: 0o700 });
    if (this.provider === 'codex') {
      const codexHome = join(this.cliHome, '.codex');
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      await writeFile(join(codexHome, 'config.toml'), '[features]\nplugins = false\nremote_plugin = false\n', { mode: 0o600 });
    } else {
      await mkdir(join(this.cliHome, '.claude'), { recursive: true, mode: 0o700 });
      await writeFile(this.claudeMcpConfig, JSON.stringify({
        mcpServers: {
          'sulla-native': { type: 'http', url: mcpUrl, headers: { Authorization: 'Bearer ${SULLA_MCP_SESSION_TOKEN}' } },
        },
      }), { mode: 0o600 });
    }
  }

  async context(input: Parameters<ProviderExecutionTransport['context']>[0]): Promise<ProviderTransportContext> {
    await this.homeReady;
    const agentId = String(input.state?.metadata?.agentId ?? 'synthetic-cache-probe-agent');
    const cwd = join(this.root, 'workspace', this.provider, agentId, input.conversationId);
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const opaqueProviderConfigRef = `synthetic-provider-${ this.provider }`;
    const opaqueToolConfigRef = `synthetic-tools-${ input.conversationId }`;
    const baseUrl = this.receiver.baseUrl(this.provider);
    const providerEnvironment = this.provider === 'claude-code'
      ? { ANTHROPIC_API_KEY: 'synthetic-anthropic-capability', ANTHROPIC_BASE_URL: baseUrl }
      : { SULLA_PROVIDER_BRIDGE_TOKEN: 'synthetic-codex-capability' };
    const providerConfig = {
      opaqueConfigRef: opaqueProviderConfigRef,
      baseUrl,
      environment: providerEnvironment,
      ...(this.provider === 'codex' ? {
        codexConfigOverrides: [
          'model_provider="sulla"',
          'model_providers.sulla.name="Synthetic Loopback Receiver"',
          `model_providers.sulla.base_url=${ JSON.stringify(baseUrl) }`,
          'model_providers.sulla.env_key="SULLA_PROVIDER_BRIDGE_TOKEN"',
          'model_providers.sulla.wire_api="responses"',
          'model_providers.sulla.requires_openai_auth=false',
        ],
      } : {}),
    };
    const toolEnvironment = {
      SULLA_MCP_SESSION_TOKEN: `synthetic-mcp-capability-${ input.conversationId }`,
      SULLA_TOOL_SESSION: `synthetic-tool-session-${ input.conversationId }`,
    };
    const toolConfig = this.provider === 'claude-code'
      ? { opaqueConfigRef: opaqueToolConfigRef, claudeConfigPath: this.claudeMcpConfig, environment: toolEnvironment }
      : { opaqueConfigRef: opaqueToolConfigRef, codexConfigOverrides: buildCodexMcpOverrides({ url: this.mcpUrl }), environment: toolEnvironment };

    return {
      runtime: 'container',
      provider: this.provider,
      conversationId: input.conversationId,
      workspaceRoot: cwd,
      auth: { kind: 'broker', opaqueConfigRef: opaqueProviderConfigRef },
      session: {
        providerSessionId: input.providerSessionId,
        toolSessionId: input.toolSessionId,
        opaqueProviderConfigRef,
        providerConfig,
        opaqueToolConfigRef,
        toolConfig,
      },
    } as ProviderTransportContext;
  }

  spawn(request: ProviderProcessLaunch): ChildProcessWithoutNullStreams {
    const command = request.providerCommand;
    const expectedName = this.provider === 'claude-code' ? 'claude' : 'codex';
    if (command.executable !== expectedName) throw new Error('Sulla requested an unexpected provider process');
    if ((this.provider === 'claude-code' && command.args.includes('--resume')) ||
      (this.provider === 'codex' && command.args.includes('resume'))) {
      throw new Error('synthetic capture did not start a fresh provider session');
    }
    const cwd = request.context.workspaceRoot;
    if (!cwd || !cwd.startsWith(join(this.root, 'workspace') + '/')) throw new Error('provider workspace is outside synthetic storage');
    const allowlistedEnvironment = this.provider === 'claude-code'
      ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'SULLA_MCP_SESSION_TOKEN', 'SULLA_TOOL_SESSION']
      : ['SULLA_PROVIDER_BRIDGE_TOKEN', 'SULLA_MCP_SESSION_TOKEN', 'SULLA_TOOL_SESSION'];
    const env: NodeJS.ProcessEnv = {
      PATH: `${ this.cliPath.split('/').slice(0, -1).join('/') }:${ process.env.PATH ?? '/usr/bin:/bin' }`,
      HOME: this.cliHome,
      CODEX_HOME: join(this.cliHome, '.codex'),
      CLAUDE_CONFIG_DIR: join(this.cliHome, '.claude'),
      TERM: 'dumb',
      CI: '1',
      NO_COLOR: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_DISABLE_NON_ESSENTIAL_TRAFFIC: '1',
    };
    for (const key of allowlistedEnvironment) {
      const value = command.env?.[key];
      if (value) env[key] = value;
    }
    if (this.provider === 'claude-code' && env.ANTHROPIC_API_KEY !== 'synthetic-anthropic-capability') {
      throw new Error('Claude capture credential was not synthetic');
    }
    if (this.provider === 'codex' && env.SULLA_PROVIDER_BRIDGE_TOKEN !== 'synthetic-codex-capability') {
      throw new Error('Codex capture credential was not synthetic');
    }
    if (this.provider === 'claude-code' && env.ANTHROPIC_BASE_URL !== this.receiver.baseUrl(this.provider)) {
      throw new Error('Claude provider endpoint is not the synthetic loopback receiver');
    }
    if (this.provider === 'codex' && !command.args.some(arg => arg.includes(this.receiver.baseUrl(this.provider)))) {
      throw new Error('Codex provider endpoint is not the synthetic loopback receiver');
    }
    const child = spawn(this.cliPath, command.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true }) as ChildProcessWithoutNullStreams;
    child.stdout.on('data', () => undefined);
    child.stderr.on('data', () => undefined);
    this.processes.add(child);
    child.once('close', () => this.processes.delete(child));
    return child;
  }

  async terminate(request: ProviderTerminationRequest): Promise<void> {
    const child = request.process;
    if (child.exitCode !== null || child.signalCode !== null) return;
    this.signalProcessGroup(child, `SIG${ request.signal }`);
    await this.waitForClose(child, 1_000);
    if (child.exitCode === null && child.signalCode === null) {
      this.signalProcessGroup(child, 'SIGKILL');
      await this.waitForClose(child, 1_000);
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.processes].map(async process => {
      if (process.exitCode === null && process.signalCode === null) this.signalProcessGroup(process, 'SIGKILL');
      await this.waitForClose(process, 1_000);
    }));
    this.processes.clear();
  }

  private signalProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
    try {
      if (process.platform === 'linux' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      try { child.kill(signal) } catch { /* already exited */ }
    }
  }

  private async waitForClose(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await Promise.race([
      new Promise<void>(resolve => child.once('close', () => resolve())),
      new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
    ]);
  }

  workspaceFor(conversationId: string): string {
    return join(this.root, 'workspace', this.provider, 'synthetic-cache-probe-agent', conversationId);
  }

  get mcpUrl(): string {
    return syntheticFixtures.mcpUrl;
  }
}

class LoopbackIpv6RoutePolicy {
  private readonly rejectRouteFlag = 0x0200;
  private readonly zeroAddress = '0'.repeat(32);

  assertIpv6RouteTable(contents: string): void {
    for (const row of contents.split(/\r?\n/)) {
      const trimmed = row.trim();
      if (!trimmed) continue;

      const fields = trimmed.split(/\s+/);
      if (fields.length !== 10) throw new Error('malformed IPv6 route row');
      const [destination = '', destinationPrefix = '', source = '', sourcePrefix = '', gateway = '', metric = '', refCount = '', use = '', flags = '', device = ''] = fields;
      if (!/^[0-9a-f]{32}$/i.test(destination) || !/^[0-9a-f]{2}$/i.test(destinationPrefix) ||
          !/^[0-9a-f]{32}$/i.test(source) || !/^[0-9a-f]{2}$/i.test(sourcePrefix) ||
          !/^[0-9a-f]{32}$/i.test(gateway) || !/^[0-9a-f]{8}$/i.test(metric) ||
          !/^[0-9a-f]{8}$/i.test(refCount) || !/^[0-9a-f]{8}$/i.test(use) || !/^[0-9a-f]{8}$/i.test(flags) ||
          !device) {
        throw new Error('malformed IPv6 route row');
      }

      const destinationPrefixLength = Number.parseInt(destinationPrefix, 16);
      const sourcePrefixLength = Number.parseInt(sourcePrefix, 16);
      if (destinationPrefixLength > 128 || sourcePrefixLength > 128) throw new Error('malformed IPv6 route row');

      // Linux exposes the null/unreachable route with RTF_REJECT (0x0200).
      // It is a kernel no-route sentinel, not an egress path.
      if ((Number.parseInt(flags, 16) & this.rejectRouteFlag) !== 0) continue;
      if (device !== 'lo') throw new Error('non-loopback IPv6 route detected');
      if (destination === this.zeroAddress && destinationPrefixLength === 0) {
        throw new Error('usable IPv6 default route detected');
      }
    }
  }
}

class LoopbackInterfacePolicy {
  assertOnlyLoopback(contents: string): void {
    const lines = contents.split(/\r?\n/);
    if (lines.length < 3) throw new Error('malformed network interface table');

    const interfaces = lines.slice(2).flatMap(line => {
      const row = line.trim();
      if (!row) return [];
      const separator = row.indexOf(':');
      if (separator <= 0) throw new Error('malformed network interface row');
      const name = row.slice(0, separator).trim();
      if (!name || /\s/.test(name)) throw new Error('malformed network interface row');
      return [name];
    });

    if (interfaces.length !== 1 || interfaces[0] !== 'lo') throw new Error('non-loopback interface detected');
  }
}

class StartupRequestCaptureSuite {
  readonly mcp = new LoopbackMcpServer();
  readonly receiver = new LoopbackProviderReceiver();
  private readonly interfacePolicy = new LoopbackInterfacePolicy();
  private readonly ipv6RoutePolicy = new LoopbackIpv6RoutePolicy();
  private root = '';
  private transports: SyntheticProviderTransport[] = [];
  private phase: CapturePhase = 'network_preflight';

  async start(): Promise<void> {
    try {
      this.phase = 'network_preflight';
      await this.assertLoopbackOnlyNetwork();
      this.phase = 'cli_preflight';
      await this.validateCliPaths();
      this.phase = 'fixture_setup';
      this.root = await mkdtemp(join(tmpdir(), 'sulla-synthetic-startup-capture-'));
      this.phase = 'provider_receiver_setup';
      await this.receiver.start();
      this.phase = 'synthetic_mcp_setup';
      syntheticFixtures.mcpUrl = await this.mcp.start();
      syntheticFixtures.sessionNumber = 0;
      syntheticFixtures.host.registerSession.mockImplementation(() => {
        const sessionNumber = ++syntheticFixtures.sessionNumber;
        const id = `synthetic-tool-session-${ sessionNumber }`;
        return { id, url: syntheticFixtures.mcpUrl, header: `Bearer synthetic-mcp-capability-${ sessionNumber }`, revoke: () => undefined };
      });
    } catch (error) {
      throw this.annotateFailure(error);
    }
  }

  async capturePair(provider: ProviderName): Promise<SafeDiff> {
    const consoleWarning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      this.phase = provider === 'claude-code' ? 'claude_service_setup' : 'codex_service_setup';
      const cliPath = this.cliPath(provider);
      const transport = new SyntheticProviderTransport(provider, this.root, this.receiver, syntheticFixtures.mcpUrl, cliPath);
      this.transports.push(transport);
      const service = provider === 'claude-code'
        ? createClaudeCodeService('claude-sonnet-4-5') as any
        : createCodexService('gpt-5.5') as any;
      vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue(provider === 'claude-code' ? '' : { prefix: '', stableHash: '' });

      this.phase = provider === 'claude-code' ? 'claude_first_request' : 'codex_first_request';
      const first = await this.captureOne(provider, service, transport, 'synthetic-session-one');
      this.phase = provider === 'claude-code' ? 'claude_second_request' : 'codex_second_request';
      const second = await this.captureOne(provider, service, transport, 'synthetic-session-two');
      this.phase = provider === 'claude-code' ? 'claude_compare' : 'codex_compare';
      return this.receiver.safeDiff(first, second);
    } catch (error) {
      throw this.annotateFailure(error);
    } finally {
      consoleWarning.mockRestore();
    }
  }

  async close(): Promise<void> {
    try {
      this.phase = 'cleanup';
      for (const transport of this.transports) await transport.close();
      await this.receiver.close();
      await this.mcp.close();
      if (this.root) await rm(this.root, { recursive: true, force: true });
      this.root = '';
      syntheticFixtures.mcpUrl = '';
      syntheticFixtures.sessionNumber = 0;
    } catch (error) {
      throw this.annotateFailure(error);
    }
  }

  private annotateFailure(error: unknown): Error {
    const code = this.safeFailureCode(error);
    process.stdout.write(`::error title=Sulla synthetic startup capture::phase=${ this.phase };failure=${ code }\n`);
    return new Error(`synthetic startup capture failed at ${ this.phase } (${ code })`);
  }

  private safeFailureCode(error: unknown): string {
    if (!(error instanceof Error)) return 'non_error_failure';
    const message = error.message;
    const schemaShape = message.match(/unsupported provider request schema; present=([a-z_,]+)/);
    if (schemaShape) return `unsupported_request_schema_present_${ schemaShape[1].replaceAll(',', '_') }`;
    const endpointShape = message.match(/unsupported endpoint; route=([a-z_]+); method=([a-z_]+)/);
    const safeRoutes = new Set([
      'api_v1_messages_count_tokens', 'api_v1_messages_subroute', 'api_v1_responses_subroute', 'api_v1_models_subroute',
      'api_v1_messages', 'api_v1_responses', 'api_v1_models', 'api_v1_other', 'api_other',
      'v1_messages_count_tokens', 'v1_messages_subroute', 'v1_responses_subroute', 'v1_models_subroute',
      'v1_messages', 'messages', 'v1_responses', 'responses', 'v1_models', 'models', 'messages_subroute',
      'responses_subroute', 'models_subroute', 'v1_other', 'root', 'other',
    ]);
    const safeMethods = new Set(['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'connect', 'other']);
    if (endpointShape && safeRoutes.has(endpointShape[1]) && safeMethods.has(endpointShape[2])) {
      return `unsupported_endpoint_${ endpointShape[1] }_${ endpointShape[2] }`;
    }
    if (message.includes('unsupported provider request schema')) return 'unsupported_request_schema';
    const toolShape = message.match(/unsupported provider tool schema; shape=([a-z_]+)/);
    if (toolShape) return `unsupported_tool_schema_${ toolShape[1] }`;
    if (message.includes('unsupported provider tool schema')) return 'unsupported_tool_schema';
    if (message.includes('unsupported provider metadata schema')) return 'unsupported_metadata_schema';
    const missingMcpShape = message.match(/synthetic MCP tool missing from request; shape=([a-z0-9_]+)/);
    if (missingMcpShape) return `synthetic_mcp_tool_missing_${ missingMcpShape[1] }`;
    if (message.includes('synthetic MCP tool missing')) return 'synthetic_mcp_tool_missing';
    if (message.includes('synthetic agent prompt not present')) return 'synthetic_prompt_missing';
    if (message.includes('unsupported endpoint')) return 'unsupported_provider_endpoint';
    if (message.includes('request exceeded the bounded capture size')) return 'request_size_limit';
    if (message.includes('provider request was not JSON')) return 'request_not_json';
    if (message.includes('loopback provider request was not captured')) return 'request_timeout';
    if (message.includes('provider exited before the first request was captured')) return 'provider_exited_before_request';
    if (message.includes('did not stop cleanly after capture')) return 'provider_abort_not_clean';
    if (message.includes('malformed IPv6 route row')) return 'malformed_ipv6_route_row';
    if (message.includes('usable IPv6 default route detected')) return 'usable_ipv6_default_route';
    if (message.includes('malformed network interface')) return 'malformed_network_interface_table';
    if (message.includes('pinned ') && message.includes('CLI is unavailable')) return 'pinned_cli_unavailable';
    if (message.includes('non-loopback interface detected')) return 'non_loopback_interface';
    if (message.includes('non-loopback IPv4 route detected')) return 'non_loopback_ipv4_route';
    if (message.includes('non-loopback IPv6 route detected')) return 'non_loopback_ipv6_route';
    if (message.includes('Linux network namespace')) return 'linux_namespace_required';
    return error.name === 'AbortError' ? 'abort_error' : 'unclassified_error';
  }

  private async captureOne(provider: ProviderName, service: any, transport: SyntheticProviderTransport, conversationId: string): Promise<CapturedComponents> {
    const cwd = transport.workspaceFor(conversationId);
    const controller = new AbortController();
    const received = this.receiver.waitFor(provider, cwd);
    const state = {
      metadata: {
        agentId: 'synthetic-cache-probe-agent',
        threadId: `synthetic-thread-${ conversationId }`,
        conversationId,
      },
    };
    const messages = [
      { role: 'system', content: 'SYNTHETIC_AGENT_PROMPT_SENTINEL. No real user data is present.' },
      { role: 'user', content: 'SYNTHETIC_USER_REQUEST_SENTINEL. Return a harmless acknowledgement.' },
    ];
    let run: Promise<unknown> | undefined;
    try {
      const running = withProviderExecutionTransport(transport, () => service.chatStream(messages, {}, {
        conversationId,
        state,
        signal: controller.signal,
        disableCliRecovery: true,
      }));
      run = running;
      const projection = await Promise.race([
        received,
        running.then(
          () => Promise.reject(new Error('provider exited before the first request was captured')),
          () => Promise.reject(new Error('provider exited before the first request was captured')),
        ),
      ]);
      controller.abort();
      const error = await running.then(() => undefined, cause => cause);
      if (!(error instanceof Error) || error.name !== 'AbortError') throw new Error('synthetic provider turn did not stop cleanly after capture');
      return projection;
    } finally {
      controller.abort();
      await run?.catch(() => undefined);
    }
  }

  private cliPath(provider: ProviderName): string {
    const value = provider === 'claude-code'
      ? process.env.SULLA_STARTUP_CAPTURE_CLAUDE_CLI
      : process.env.SULLA_STARTUP_CAPTURE_CODEX_CLI;
    if (!value?.startsWith('/')) throw new Error(`missing absolute ${ provider } CLI path`);
    return value;
  }

  private async validateCliPaths(): Promise<void> {
    for (const provider of ['claude-code', 'codex'] as const) {
      await access(this.cliPath(provider), fsConstants.X_OK).catch(() => {
        throw new Error(`pinned ${ provider } CLI is unavailable`);
      });
    }
  }

  private async assertLoopbackOnlyNetwork(): Promise<void> {
    if (process.platform !== 'linux') throw new Error('serialized request capture requires a Linux network namespace');
    this.interfacePolicy.assertOnlyLoopback(await readFile('/proc/net/dev', 'utf8'));
    const ipv4Routes = (await readFile('/proc/net/route', 'utf8')).trim().split('\n').slice(1).filter(Boolean);
    if (ipv4Routes.some(route => {
      const fields = route.split(/\s+/);
      return fields[0] !== 'lo' || fields[1] === '00000000';
    })) throw new Error('non-loopback IPv4 route detected');
    this.ipv6RoutePolicy.assertIpv6RouteTable(await readFile('/proc/net/ipv6_route', 'utf8'));
  }
}

const enabled = process.env.SULLA_STARTUP_CAPTURE_ENABLED === '1';
const suite = new StartupRequestCaptureSuite();

describe('synthetic Codex inline-input projection', () => {
  it('preserves input order when the agent prompt is serialized inline', () => {
    // risk: cache-prefix evidence — request input ordering is compared as serialized, not normalized.
    const input = [
      { type: 'message', role: 'developer', content: 'SYNTHETIC_AGENT_PROMPT_SENTINEL' },
      { type: 'message', role: 'user', content: 'SYNTHETIC_USER_REQUEST_SENTINEL' },
    ];
    const reversed = [...input].reverse();
    const projector = new RequestPrefixProjector();
    const first = projector.project('codex', '/synthetic/workspace/one', {
      model: 'synthetic-model', input, tools: [{ name: 'synthetic_probe' }],
    });
    const second = projector.project('codex', '/synthetic/workspace/two', {
      model: 'synthetic-model', input: reversed, tools: [{ name: 'synthetic_probe' }],
    });

    expect(first.inlinePromptInInput).toBe(true);
    expect(first.messages).toBe(JSON.stringify(input));
    expect(projector.compare(first, second).changedCategories).toContain('request_input');
  });

  it('classifies non-function descriptors and compares their complete raw schemas', () => {
    // risk: cache-prefix evidence — built-in tools must not be dropped just because they have no function name.
    const projector = new RequestPrefixProjector();
    const input = [
      { type: 'message', role: 'developer', content: 'SYNTHETIC_AGENT_PROMPT_SENTINEL' },
      { type: 'message', role: 'user', content: 'SYNTHETIC_USER_REQUEST_SENTINEL' },
    ];
    const firstTools = [
      { type: 'function', name: 'synthetic_probe', description: 'Harmless synthetic MCP probe.' },
      { type: 'web_search_preview' },
    ];
    const secondTools = [
      { type: 'function', name: 'synthetic_probe', description: 'Harmless synthetic MCP probe.' },
      { type: 'web_search_preview', search_context_size: 'medium' },
    ];
    const first = projector.project('codex', '/synthetic/workspace', {
      model: 'synthetic-model', input, tools: firstTools,
    });
    const second = projector.project('codex', '/synthetic/workspace', {
      model: 'synthetic-model', input, tools: secondTools,
    });

    expect(first.toolIdentities).toEqual(['function:synthetic_probe', 'non_function:web_search_preview']);
    expect(first.toolSchema).toBe(JSON.stringify(firstTools));
    expect(projector.compare(first, second).changedCategories).toContain('tool_schema');
  });

  it('rejects malformed function descriptors and requires the synthetic MCP function', () => {
    // risk: synthetic-fixture integrity — malformed or absent functions cannot masquerade as MCP evidence.
    const projector = new RequestPrefixProjector();
    const input = [
      { type: 'message', role: 'developer', content: 'SYNTHETIC_AGENT_PROMPT_SENTINEL' },
      { type: 'message', role: 'user', content: 'SYNTHETIC_USER_REQUEST_SENTINEL' },
    ];
    const project = (tools: unknown[]) => projector.project('codex', '/synthetic/workspace', {
      model: 'synthetic-model', input, tools,
    });

    expect(() => project([{ type: 'function' }])).toThrow('unsupported provider tool schema');
    expect(() => project([{ type: 'web_search_preview', name: 7 }, { name: 'synthetic_probe' }]))
      .toThrow('unsupported provider tool schema');
    expect(() => project([{ type: 'web_search_preview' }])).toThrow('synthetic MCP tool missing from request');
  });
});

describe('synthetic provider ancillary routes', () => {
  it('answers token-count and API HEAD preflights without consuming the first model request capture', async() => {
    // risk: provider request evidence — ancillary traffic must not replace the first prompt-bearing request.
    const receiver = new LoopbackProviderReceiver();
    await receiver.start();
    const pending = receiver.waitFor('claude-code', '/synthetic/workspace');
    void pending.catch(() => undefined);

    try {
      const tokenCount = await receiver.requestLocal('claude-code', '/v1/messages/count_tokens', 'POST', JSON.stringify({
        model: 'synthetic-model', messages: [{ role: 'user', content: 'synthetic-only' }],
      }));
      expect(tokenCount.statusCode).toBe(200);
      expect(JSON.parse(await tokenCount.text())).toEqual({ input_tokens: 1 });

      const apiHeadProbe = await receiver.requestLocal('claude-code', '/api/health', 'HEAD');
      expect(apiHeadProbe.statusCode).toBe(204);
      apiHeadProbe.cancel();

      const oversizedTokenCount = await receiver.requestLocal('claude-code', '/v1/messages/count_tokens', 'POST', 'x'.repeat(64 * 1024 + 1));
      expect(oversizedTokenCount.statusCode).toBe(413);
      oversizedTokenCount.cancel();

      const modelRequest = await receiver.requestLocal('claude-code', '/v1/messages', 'POST', JSON.stringify({
        model: 'synthetic-model',
        system: 'SYNTHETIC_AGENT_PROMPT_SENTINEL',
        messages: [{ role: 'user', content: 'SYNTHETIC_USER_REQUEST_SENTINEL' }],
        tools: [{ name: 'synthetic_probe' }],
      }));
      const capture = await pending;
      modelRequest.cancel();

      expect(capture.provider).toBe('claude-code');
      expect(capture.system).toContain('SYNTHETIC_AGENT_PROMPT_SENTINEL');
      expect(capture.messages).toContain('SYNTHETIC_USER_REQUEST_SENTINEL');
    } finally {
      await receiver.close();
    }
  });

  it('rejects a Claude API POST alias rather than treating it as the exact model endpoint', async() => {
    // risk: provider request evidence — only POST /v1/messages may settle the Claude inference capture.
    const receiver = new LoopbackProviderReceiver();
    await receiver.start();
    const pending = receiver.waitFor('claude-code', '/synthetic/workspace');
    void pending.catch(() => undefined);

    try {
      const alias = await receiver.requestLocal('claude-code', '/api/v1/messages', 'POST',
        JSON.stringify({ model: 'synthetic-model', system: 'synthetic', messages: [], tools: [] }));

      expect(alias.statusCode).toBe(403);
      alias.cancel();
      await expect(pending).rejects.toThrow('unsupported endpoint; route=api_v1_messages; method=post');
    } finally {
      await receiver.close();
    }
  });
});

describe('synthetic loopback interface policy', () => {
  const table = (rows: string[]): string => ['Inter-| Receive | Transmit', ' face |bytes ...', ...rows].join('\n');

  it('allows the sole loopback interface without requiring an IP address', () => {
    // risk: network egress — checks all visible interfaces, including addressless devices.
    expect(() => new LoopbackInterfacePolicy().assertOnlyLoopback(table(['lo: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0']))).not.toThrow();
  });

  it('rejects addressless non-loopback interfaces and malformed rows', () => {
    // risk: network egress — a device without an assigned address can still expose a route.
    const policy = new LoopbackInterfacePolicy();
    expect(() => policy.assertOnlyLoopback(table(['lo: 0', 'dummy0: 0']))).toThrow('non-loopback interface detected');
    expect(() => policy.assertOnlyLoopback(table(['lo: 0', 'malformed row']))).toThrow('malformed network interface row');
  });
});

describe('synthetic loopback IPv6 route policy', () => {
  it('ignores a kernel reject sentinel while allowing a valid loopback route', () => {
    // risk: network egress — only explicit RTF_REJECT no-route sentinels are ignored.
    const zeroAddress = '0'.repeat(32);
    const rejectedNoRoute = [zeroAddress, '00', zeroAddress, '00', zeroAddress, 'ffffffff', '00000001', '00000000', '00200200', 'lo'].join(' ');
    const loopbackHostRoute = [`${ '0'.repeat(31) }1`, '80', zeroAddress, '00', zeroAddress, '00000400', '00000001', '00000000', '80000000', 'lo'].join(' ');

    expect(() => new LoopbackIpv6RoutePolicy().assertIpv6RouteTable(`${ rejectedNoRoute }\n${ loopbackHostRoute }`)).not.toThrow();
  });

  it('rejects usable default or non-loopback routes and malformed rows', () => {
    // risk: network egress — malformed route tables and any usable egress path must fail closed.
    const zeroAddress = '0'.repeat(32);
    const policy = new LoopbackIpv6RoutePolicy();
    const usableDefault = [zeroAddress, '00', zeroAddress, '00', zeroAddress, '00000400', '00000001', '00000000', '00000000', 'lo'].join(' ');
    const nonLoopback = ['20010db8000000000000000000000000', '40', zeroAddress, '00', zeroAddress, '00000400', '00000001', '00000000', '00000000', 'synthetic0'].join(' ');

    expect(() => policy.assertIpv6RouteTable(usableDefault)).toThrow('usable IPv6 default route detected');
    expect(() => policy.assertIpv6RouteTable(nonLoopback)).toThrow('non-loopback IPv6 route detected');
    expect(() => policy.assertIpv6RouteTable('malformed route row')).toThrow('malformed IPv6 route row');
  });
});

describe.skipIf(!enabled)('synthetic first provider request capture', () => {
  beforeAll(async() => suite.start(), 30_000);
  afterAll(async() => suite.close(), 10_000);

  it('compares two actual Claude Code first requests for one synthetic custom agent', async() => {
    // risk: cache-prefix evidence — launch metadata alone cannot prove what the provider CLI serialized.
    const diff = await suite.capturePair('claude-code');
    expect(diff.requests).toBe(2);
    expect(diff.changedCount).toBe(diff.changedCategories.length);
    expect(diff.changedCategories.every(category => /^[a-z_]+$/.test(category))).toBe(true);
    process.stdout.write(`SULLA_SYNTHETIC_STARTUP_EVIDENCE ${ JSON.stringify(diff) }\n`);
  }, 90_000);

  it('compares two actual Codex first requests for one synthetic custom agent', async() => {
    // risk: cache-prefix evidence — Codex config and stdin prompt can differ from the serialized request.
    const diff = await suite.capturePair('codex');
    expect(diff.requests).toBe(2);
    expect(diff.changedCount).toBe(diff.changedCategories.length);
    expect(diff.changedCategories.every(category => /^[a-z_]+$/.test(category))).toBe(true);
    process.stdout.write(`SULLA_SYNTHETIC_STARTUP_EVIDENCE ${ JSON.stringify(diff) }\n`);
  }, 90_000);
});
