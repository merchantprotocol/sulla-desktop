// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseLanguageModel, type ChatMessage, type NormalizedResponse, type StreamCallbacks, type LLMServiceConfig, FinishReason } from './BaseLanguageModel';
import { QuotaExceeded } from './failures';
import { ModelDetectionService } from './ModelDetectionService';
import { readSSEEvents } from './SSEStreamReader';
import { providerFetch } from './providerBroker';
import { usesContainerVaultAuthority } from '../../vault-broker';

import type { BrokerInjection } from '../../vault-broker';

/**
 * OpenAI-compatible remote LLM provider base class.
 *
 * Handles:
 * - /chat/completions endpoint (standard OpenAI shape)
 * - Automatic retry on 429/5xx
 * - Normalized token usage & timing
 *
 * Providers that use the OpenAI-compatible API (Grok, OpenAI, Kimi, NVIDIA, Custom)
 * extend this class directly. Non-compatible providers (Anthropic, Google) extend
 * BaseLanguageModel instead.
 *
 * @extends BaseLanguageModel
 */
export class OpenAICompatibleService extends BaseLanguageModel {
  protected declare config: LLMServiceConfig;
  protected retryCount = 3;
  protected defaultTimeoutMs = 180_000;
  protected chatEndpoint = '/chat/completions';

  constructor(config: LLMServiceConfig) {
    super(config);
    this.config = config;
  }

  override getContextWindow(): number {
    return 128_000;
  }

  /**
   * Set number of retries on rate-limit/server errors.
   */
  public setRetryCount(count: number): void {
    this.retryCount = Math.max(0, Math.min(10, count));
  }

  /** Seconds to wait for a request when the caller passes no timeout. */
  public setDefaultTimeoutSeconds(seconds: number): void {
    this.defaultTimeoutMs = Math.max(1, seconds) * 1000;
  }

  /**
   * Lightweight health check — verifies config presence.
   * Override in subclass for real ping if needed.
   */
  protected async healthCheck(): Promise<boolean> {
    return !!this.baseUrl && (usesContainerVaultAuthority() || !!this.apiKey);
  }

  protected brokerInjections(): BrokerInjection[] {
    return [{ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' }];
  }

  /** Auth lane metadata lets worker mappings reject a Grok API-key request before it leaves Desktop. */
  protected workerAuthMode(): 'api-key'|'oauth' { return 'api-key' }

  /** Credential upkeep before each brokered request (e.g. vault OAuth refresh). */
  protected async beforeProviderRequest(): Promise<void> {}

  /**
   * Send request to remote provider with retry.
   */
  protected async sendRawRequest(messages: ChatMessage[], options: any): Promise<any> {
    const endpoint = this.endpointFor(this.model);
    const url = `${ this.baseUrl }${ endpoint }`;
    let body = this.buildRequestBody(messages, options);

    // Transform request body for /responses API (uses 'input' instead of 'messages')
    if (this.usesResponsesAPIFor(this.model)) {
      body = this.transformToResponsesAPI(body);
    }
    const conversationId = typeof options?.conversationId === 'string' ? options.conversationId : undefined;
    const nodeName = typeof options?.nodeName === 'string' ? options.nodeName : undefined;

    let lastError: unknown = null;
    let nextRetryDelayMs: number | null = null;

    for (let attempt = 0; attempt <= this.retryCount; attempt++) {
      try {
        if (options?.signal?.aborted) throw new DOMException('Operation aborted', 'AbortError');

        if (attempt > 0) {
          const delayMs = nextRetryDelayMs ?? Math.pow(2, attempt - 1) * 1000;
          nextRetryDelayMs = null;
          console.log(`[${ this.constructor.name }] Retry ${ attempt }/${ this.retryCount } after ${ Math.round(delayMs / 1000) }s backoff`);
          await this.sleepWithAbort(delayMs, options?.signal);
        }

        const timeoutMs = options?.timeoutSeconds ? options.timeoutSeconds * 1000 : this.defaultTimeoutMs;
        const signal = this.combinedSignal(options?.signal, timeoutMs);
        await this.beforeProviderRequest();
        const payload = this.buildFetchOptions(body, signal);
        options?.onModelRequestStart?.();
        const res = await providerFetch(this.providerId ?? this.config.id, url, payload, options?.executionContext, {
          streaming:  false,
          preserveHttpErrors: true,
          injections: this.brokerInjections(),
          state: options?.state,
          model: this.model,
          authMode: this.workerAuthMode(),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');

          // 429 with permanent/rolling quota exhaustion — throw typed QuotaExceeded immediately
          if (res.status === 429 && this.isQuotaExhausted429(text)) {
            const parsed = this.parseProviderError(text);
            const retryAfterSeconds = this.parseRetryAfterSeconds(res.headers?.get?.('retry-after'));
            throw new QuotaExceeded(
              this.providerId ?? this.config.id,
              { status: 429, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) },
              `Quota exhausted for ${ this.model }: ${ parsed }`,
            );
          }

          if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
            nextRetryDelayMs = res.status === 429 ? this.parseRetryAfterMs(res.headers?.get?.('retry-after')) : null;
            lastError = new Error(`HTTP ${ res.status }: ${ text || res.statusText }`);
            console.warn(`[${ this.constructor.name }] ${ res.status } on attempt ${ attempt + 1 }/${ this.retryCount + 1 }: ${ text || res.statusText }`);
            continue;
          }
          throw new Error(`HTTP ${ res.status }: ${ text || res.statusText }`);
        }

        // The /responses API returns an `output` item array instead of
        // `choices` — normalize to chat-completions shape so the empty-response
        // detector below and normalizeResponse() both keep working.
        const rawJson = await res.json();
        const rawResponse = this.usesResponsesAPIFor(this.model)
          ? this.responsesToChatShape(rawJson)
          : rawJson;

        // Detect empty completions — provider returned 200 but no usable content
        const choice = rawResponse?.choices?.[0];
        if (!choice || (!choice.message?.content?.trim() && !choice.message?.tool_calls?.length)) {
          const finishReason = choice?.finish_reason ?? 'unknown';
          console.warn(`[${ this.constructor.name }] Provider returned empty response (finish_reason=${ finishReason }, model=${ this.model })`);
          lastError = new Error(`Provider returned empty completion (finish_reason=${ finishReason }, model=${ this.model }) — possible quota exhaustion, content filter, or model unavailability`);
          continue;
        }

        return rawResponse;
      } catch (err) {
        lastError = err;
        console.log(`[${ this.constructor.name }] Error on attempt ${ attempt }:`, err);

        // On 401, try refreshing credentials from DB and retry once
        if (err instanceof Error && err.message.startsWith('HTTP 401:')) {
          const refreshed = await this.refreshCredentials();
          if (refreshed && attempt === 0) {
            console.log(`[${ this.constructor.name }] Credentials refreshed after 401 — retrying`);
            continue;
          }
          break;
        }

        // Do not retry aborts, permanent/rolling quota exhaustion, or non-rate-limit 4xx client errors
        if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          break;
        }
        if (err instanceof QuotaExceeded || (err instanceof Error && (err.message.startsWith('Quota exhausted for ') || (/HTTP 4\d\d:/.test(err.message) && !err.message.startsWith('HTTP 429:'))))) {
          break;
        }
      }
    }

    throw lastError ?? new Error(`All retries failed for ${ this.model }`);
  }

  protected isQuotaExhausted429(text: string): boolean {
    return /insufficient_quota|free-usage-exhausted|usage-exhausted|quota_exceeded/i.test(text);
  }

  protected parseRetryAfterSeconds(header: string | null | undefined): number | undefined {
    if (!header) return undefined;
    const trimmed = header.trim();
    if (!trimmed) return undefined;
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
    const targetMs = Date.parse(trimmed);
    if (Number.isFinite(targetMs)) {
      const deltaSec = Math.ceil((targetMs - Date.now()) / 1_000);
      if (deltaSec > 0) return deltaSec;
    }
    return undefined;
  }

  protected parseRetryAfterMs(header: string | null | undefined): number | null {
    const seconds = this.parseRetryAfterSeconds(header);
    if (seconds === undefined) return null;
    // Cap per-retry sleep at 15s so interactive turns remain responsive and let routing fall back on long waits.
    return Math.min(15_000, Math.max(1_000, seconds * 1_000));
  }

  protected sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted during retry backoff', 'AbortError'));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted during retry backoff', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ─────────────────────────────────────────────────────────────
  // Streaming support
  // ─────────────────────────────────────────────────────────────

  /**
   * Initiate a streaming request to the OpenAI-compatible endpoint.
   * Returns the raw Response whose body is an SSE stream.
   */
  protected override async sendStreamRequest(
    messages: ChatMessage[],
    options: any,
  ): Promise<Response | null> {
    const endpoint = this.endpointFor(this.model);
    const url = `${ this.baseUrl }${ endpoint }`;
    let body = this.buildRequestBody(messages, options);

    // Transform request body for /responses API (uses 'input' instead of 'messages')
    if (this.usesResponsesAPIFor(this.model)) {
      body = this.transformToResponsesAPI(body);
    }

    body.stream = true;

    let lastError: unknown = null;
    let nextRetryDelayMs: number | null = null;

    for (let attempt = 0; attempt <= this.retryCount; attempt++) {
      try {
        if (options?.signal?.aborted) {
          throw new DOMException('Operation aborted', 'AbortError');
        }

        if (attempt > 0) {
          const delayMs = nextRetryDelayMs ?? Math.pow(2, attempt - 1) * 1000;
          nextRetryDelayMs = null;
          console.log(`[${ this.constructor.name }] Stream retry ${ attempt }/${ this.retryCount } after ${ Math.round(delayMs / 1000) }s backoff`);
          await this.sleepWithAbort(delayMs, options?.signal);
        }

        const timeoutMs = options?.timeoutSeconds
          ? options.timeoutSeconds * 1000
          : this.defaultTimeoutMs;
        const signal = this.combinedSignal(options?.signal, timeoutMs);
        await this.beforeProviderRequest();
        const payload = this.buildFetchOptions(body, signal);
        options?.onModelRequestStart?.();
        const res = await providerFetch(this.providerId ?? this.config.id, url, payload, options?.executionContext, {
          streaming:  true,
          preserveHttpErrors: true,
          injections: this.brokerInjections(),
          state: options?.state,
          model: this.model,
          authMode: this.workerAuthMode(),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');

          // 429 with permanent/rolling quota exhaustion — throw typed QuotaExceeded immediately
          if (res.status === 429 && this.isQuotaExhausted429(text)) {
            const parsed = this.parseProviderError(text);
            const retryAfterSeconds = this.parseRetryAfterSeconds(res.headers?.get?.('retry-after'));
            throw new QuotaExceeded(
              this.providerId ?? this.config.id,
              { status: 429, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) },
              `Quota exhausted for ${ this.model }: ${ parsed }`,
            );
          }

          if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
            nextRetryDelayMs = res.status === 429 ? this.parseRetryAfterMs(res.headers?.get?.('retry-after')) : null;
            console.warn(`[${ this.constructor.name }] Stream ${ res.status } on attempt ${ attempt + 1 }/${ this.retryCount + 1 }: ${ text || res.statusText }`);
            continue;
          }
          throw new Error(`HTTP ${ res.status }: ${ text || res.statusText }`);
        }

        return res;
      } catch (err) {
        lastError = err;

        if (err instanceof Error && err.message.startsWith('HTTP 401:') && attempt === 0) {
          if (await this.refreshCredentials()) continue;
        }
        if (err instanceof QuotaExceeded || (err instanceof Error && (err.message.startsWith('Quota exhausted for ') || (/HTTP 4\d\d:/.test(err.message) && !err.message.startsWith('HTTP 429:'))))) {
          // Preserve the HTTP body for Grok's unsupported-native-tools fallback,
          // and never fall back to non-streaming on quota exhaustion.
          throw err;
        }
        if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      }
    }

    // On stream failure, return null to fall back to non-streaming chat()
    console.warn(`[${ this.constructor.name }] Streaming failed, falling back to non-streaming:`, lastError);

    return null;
  }

  /**
   * Parse an OpenAI-compatible SSE stream into token callbacks + NormalizedResponse.
   *
   * SSE format: data: {"choices":[{"delta":{"content":"..."},"finish_reason":null}]}
   * Terminator: data: [DONE]
   */
  protected override async parseStreamResponse(
    response: Response,
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<NormalizedResponse> {
    if (!response.body) {
      throw new Error('Response has no body for streaming');
    }

    // The /responses API streams typed events (response.output_text.delta,
    // response.output_item.done, response.completed) rather than
    // chat-completions delta chunks — route to the dedicated parser.
    if (this.usesResponsesAPIFor(this.model)) {
      return this.parseResponsesStream(response, callbacks, signal);
    }

    let content = '';
    let finishReason: string | undefined;
    let reportedModel: string | undefined;
    let reasoning = '';
    const toolCallDeltas = new Map<number, { id?: string; name: string; arguments: string }>();
    let promptTokens = 0;
    let completionTokens = 0;

    for await (const event of readSSEEvents(response.body, signal)) {
      if (event.data === '[DONE]') {
        break;
      }

      let parsed: any;

      try {
        parsed = JSON.parse(event.data);
      } catch {
        continue;
      }

      const choice = parsed.choices?.[0];
      if (choice && typeof parsed.model === 'string') reportedModel = parsed.model;

      if (!choice) {
        // Usage-only chunk (some providers send usage in a separate final chunk)
        if (parsed.usage) {
          promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
          completionTokens = parsed.usage.completion_tokens ?? completionTokens;
        }
        continue;
      }

      const delta = choice.delta;

      if (delta?.content) {
        content += delta.content;
        callbacks.onToken(delta.content);
      }

      if (delta?.reasoning_content || delta?.reasoning) {
        reasoning += delta.reasoning_content || delta.reasoning || '';
      }

      // Accumulate streamed tool calls by index
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;

          if (!toolCallDeltas.has(idx)) {
            toolCallDeltas.set(idx, {
              id:        tc.id || '',
              name:      tc.function?.name || '',
              arguments: '',
            });
          }

          const existing = toolCallDeltas.get(idx)!;

          if (tc.id) {
            existing.id = tc.id;
          }
          if (tc.function?.name) {
            existing.name = tc.function.name;
          }
          if (tc.function?.arguments) {
            existing.arguments += tc.function.arguments;
          }
        }
      }

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }

      // Capture usage from the chunk if present
      if (parsed.usage) {
        promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
        completionTokens = parsed.usage.completion_tokens ?? completionTokens;
      }
    }

    // Assemble tool calls from accumulated deltas
    const toolCalls: { id?: string; name: string; args: any }[] = [];

    for (const [, tc] of toolCallDeltas) {
      let args: any = {};

      try {
        args = JSON.parse(tc.arguments || '{}');
      } catch {
        args = tc.arguments || {};
      }
      toolCalls.push({ id: tc.id, name: tc.name, args });
    }

    // Build rawProviderContent (Anthropic-style content blocks for state persistence)
    let rawProviderContent: any;

    if (toolCalls.length > 0) {
      const blocks: any[] = [];

      if (content.trim()) {
        blocks.push({ type: 'text', text: content.trim() });
      }
      for (const tc of toolCalls) {
        blocks.push({
          type:  'tool_use',
          id:    tc.id,
          name:  tc.name,
          input: tc.args ?? {},
        });
      }
      rawProviderContent = blocks;
    }

    return {
      content:  content.trim(),
      metadata: {
        tokens_used:        promptTokens + completionTokens,
        time_spent:         0, // filled by chatStream()
        prompt_tokens:      promptTokens,
        completion_tokens:  completionTokens,
        model:              this.model,
        reportedModel,
        tool_calls:         toolCalls.length > 0 ? toolCalls : undefined,
        finish_reason:      this.normalizeFinishReason(finishReason),
        reasoning:          reasoning.trim() || undefined,
        rawProviderContent,
      },
    };
  }

  /**
   * Which endpoint path a model uses. Defaults to name-based detection;
   * providers whose endpoint depends on auth mode rather than model name
   * (e.g. Grok's subscription proxy) override this.
   */
  protected endpointFor(model: string): string {
    return ModelDetectionService.getEndpoint(model);
  }

  /**
   * Whether requests/responses for a model use the /responses API shape.
   * Kept as an instance hook for the same reason as endpointFor().
   */
  protected usesResponsesAPIFor(model: string): boolean {
    return ModelDetectionService.usesResponsesAPI(model);
  }

  /**
   * Convert a non-streaming /responses API payload into chat-completions
   * shape ({ choices, usage }) so the rest of the pipeline —
   * empty-completion detection, normalizeResponse(), conversation logging —
   * needs no knowledge of the Responses API.
   */
  protected responsesToChatShape(raw: any): any {
    // Already chat shape (or unrecognizable) — pass through untouched.
    if (!raw || raw.choices) {
      return raw;
    }

    const output = Array.isArray(raw.output) ? raw.output : [];
    const textParts: string[] = [];
    let reasoning = '';
    const toolCalls: any[] = [];
    const citationUrls = new Set<string>();

    for (const citation of Array.isArray(raw.citations) ? raw.citations : []) {
      const url = typeof citation === 'string' ? citation : citation?.url;
      if (typeof url === 'string' && /^https?:\/\//.test(url)) citationUrls.add(url);
    }

    for (const item of output) {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (block?.type === 'output_text' && typeof block.text === 'string') {
            textParts.push(block.text);
            for (const annotation of Array.isArray(block.annotations) ? block.annotations : []) {
              if (annotation?.type === 'url_citation' && typeof annotation.url === 'string') {
                citationUrls.add(annotation.url);
              }
            }
          } else if (block?.type === 'refusal' && typeof block.refusal === 'string') {
            textParts.push(block.refusal);
          }
        }
      } else if (item?.type === 'function_call') {
        toolCalls.push({
          id:       item.call_id ?? item.id,
          type:     'function',
          function: {
            name:      item.name,
            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
          },
        });
      } else if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
        reasoning += item.summary.map((s: any) => (typeof s?.text === 'string' ? s.text : '')).join('\n');
      }
    }

    // Some servers also send the convenience `output_text` aggregate.
    let content = textParts.join('') || (typeof raw.output_text === 'string' ? raw.output_text : '');
    // Responses API inline citations are enabled by default. Also preserve the
    // complete citation list for proxies that omit inline markdown.
    const missingCitationUrls = [...citationUrls].filter(url => !content.includes(url));
    if (missingCitationUrls.length > 0) {
      content += `${ content.trim() ? '\n\n' : '' }Sources:\n${ missingCitationUrls.map(url => `- ${ url }`).join('\n') }`;
    }
    const finishReason = toolCalls.length > 0
      ? 'tool_calls'
      : raw.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'stop';

    return {
      id:      raw.id,
      model:   raw.model,
      choices: [{
        message: {
          content,
          ...(reasoning.trim() ? { reasoning: reasoning.trim() } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      }],
      usage: {
        prompt_tokens:     raw.usage?.input_tokens ?? 0,
        completion_tokens: raw.usage?.output_tokens ?? 0,
        total_tokens:      raw.usage?.total_tokens ??
          ((raw.usage?.input_tokens ?? 0) + (raw.usage?.output_tokens ?? 0)),
      },
    };
  }

  /**
   * Parse a /responses API SSE stream into token callbacks + NormalizedResponse.
   *
   * Event types handled (identified via the JSON `type` field, falling back
   * to the SSE `event:` name): response.output_text.delta,
   * response.reasoning_text.delta / response.reasoning_summary_text.delta,
   * response.output_item.done (function calls), response.completed /
   * response.incomplete (usage + finish), response.failed / error.
   */
  protected async parseResponsesStream(
    response: Response,
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<NormalizedResponse> {
    if (!response.body) {
      throw new Error('Response has no body for streaming');
    }

    let content = '';
    let reasoning = '';
    let finishReason: string | undefined;
    let reportedModel: string | undefined;
    const toolCalls: { id?: string; name: string; args: any }[] = [];
    let promptTokens = 0;
    let completionTokens = 0;

    for await (const event of readSSEEvents(response.body, signal)) {
      if (event.data === '[DONE]') {
        break;
      }

      let parsed: any;

      try {
        parsed = JSON.parse(event.data);
      } catch {
        continue;
      }

      const type = parsed.type ?? event.event;

      switch (type) {
      case 'response.output_text.delta':
        if (typeof parsed.delta === 'string') {
          content += parsed.delta;
          callbacks.onToken(parsed.delta);
        }
        break;

      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
        if (typeof parsed.delta === 'string') {
          reasoning += parsed.delta;
        }
        break;

      case 'response.output_item.done': {
        const item = parsed.item;

        if (item?.type === 'function_call') {
          let args: any = {};

          try {
            args = JSON.parse(item.arguments || '{}');
          } catch {
            args = item.arguments || {};
          }
          toolCalls.push({ id: item.call_id ?? item.id, name: item.name, args });
        }
        break;
      }

      case 'response.completed':
      case 'response.incomplete': {
        if (typeof parsed.response?.model === 'string') reportedModel = parsed.response.model;
        const usage = parsed.response?.usage;

        if (usage) {
          promptTokens = usage.input_tokens ?? promptTokens;
          completionTokens = usage.output_tokens ?? completionTokens;
        }
        finishReason = type === 'response.incomplete'
          ? 'length'
          : toolCalls.length > 0 ? 'tool_calls' : 'stop';
        break;
      }

      case 'response.failed':
        throw new Error(`Responses stream failed: ${ parsed.response?.error?.message ?? 'unknown error' }`);

      case 'error':
        throw new Error(`Responses stream error: ${ parsed.message ?? event.data }`);
      }
    }

    // Build rawProviderContent (Anthropic-style blocks) when tools were called,
    // mirroring the chat-completions stream parser above.
    let rawProviderContent: any;

    if (toolCalls.length > 0) {
      const blocks: any[] = [];

      if (content.trim()) {
        blocks.push({ type: 'text', text: content.trim() });
      }
      for (const tc of toolCalls) {
        blocks.push({
          type: 'tool_use', id: tc.id, name: tc.name, input: tc.args ?? {},
        });
      }
      rawProviderContent = blocks;
    }

    return {
      content:  content.trim(),
      metadata: {
        tokens_used:       promptTokens + completionTokens,
        time_spent:        0, // filled by chatStream()
        prompt_tokens:     promptTokens,
        completion_tokens: completionTokens,
        model:             this.model,
        reportedModel,
        tool_calls:        toolCalls.length > 0 ? toolCalls : undefined,
        finish_reason:     this.normalizeFinishReason(finishReason),
        reasoning:         reasoning.trim() || undefined,
        rawProviderContent,
      },
    };
  }

  /**
   * Build OpenAI-compatible request body.
   * Subclasses can override for custom body shapes.
   */
  protected buildRequestBody(messages: ChatMessage[], options: any): any {
    const openaiMessages = this.convertToOpenAIMessages(messages);

    // Some servers (e.g. vLLM with DeepSeek chat templates) require system
    // messages to appear before any other role. Hoist them to the front while
    // preserving relative order within each group.
    const systemMsgs = openaiMessages.filter((m: any) => m.role === 'system');
    const otherMsgs = openaiMessages.filter((m: any) => m.role !== 'system');
    const orderedMessages = [...systemMsgs, ...otherMsgs];

    // Defensive: ensure no message has null content (sanitize before sending)
    const sanitizedMessages = orderedMessages.map((m: any) => {
      if (m.content === null || m.content === undefined) {
        return { ...m, content: '' };
      }
      return m;
    });

    const body: any = {
      model:    options.model ?? this.model,
      messages: sanitizedMessages,
    };

    if (options.maxTokens) {
      // Newer models (gpt-5.x, o1, o3) use 'max_completion_tokens'
      if (ModelDetectionService.usesMaxCompletionTokens(this.model)) {
        body.max_completion_tokens = options.maxTokens;
      } else {
        body.max_tokens = options.maxTokens;
      }
    }

    if (options.tools?.length) {
      body.tools = options.tools;
    }

    if (options.format === 'json') {
      body.response_format = { type: 'json_object' };
    }

    return body;
  }

  /**
   * Transform request body for the /responses API.
   * The /responses API uses 'input' instead of 'messages'.
   */
  protected transformToResponsesAPI(body: any): any {
    const input: any[] = [];
    const toResponsesContent = (content: any): any => {
      if (!Array.isArray(content)) return content ?? '';

      return content.map((block: any) => {
        if (block?.type === 'text') {
          return { type: 'input_text', text: block.text ?? '' };
        }
        if (block?.type === 'image_url') {
          const image = block.image_url;

          return {
            type:      'input_image',
            image_url: typeof image === 'string' ? image : image?.url,
            ...(typeof image?.detail === 'string' ? { detail: image.detail } : {}),
          };
        }
        return block;
      });
    };

    for (const msg of body.messages as any[]) {
      // Chat Completions represents an assistant turn and its function calls
      // in one message. Responses expects the text message (when present) and
      // each call as separate input items.
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        const { tool_calls: toolCalls, ...assistantMessage } = msg;
        const content = toResponsesContent(assistantMessage.content);

        if ((typeof content === 'string' && content.length > 0) ||
            (Array.isArray(content) && content.length > 0)) {
          input.push({ ...assistantMessage, content });
        }

        for (const toolCall of toolCalls) {
          const fn = toolCall?.function;

          if (!fn || typeof fn.name !== 'string') continue;
          input.push({
            type:      'function_call',
            call_id:   toolCall.id,
            name:      fn.name,
            arguments: typeof fn.arguments === 'string'
              ? fn.arguments
              : JSON.stringify(fn.arguments ?? {}),
          });
        }
        continue;
      }

      // A Chat Completions role:tool message is the output for a preceding
      // tool call. Responses links that output with call_id instead.
      if (msg.role === 'tool') {
        input.push({
          type:    'function_call_output',
          call_id: msg.tool_call_id,
          output:  typeof msg.content === 'string'
            ? msg.content
            : JSON.stringify(msg.content ?? ''),
        });
        continue;
      }

      // The Responses API rejects null content — replace with empty string.
      input.push({ ...msg, content: toResponsesContent(msg.content) });
    }

    const transformed: any = {
      model: body.model,
      input,
    };

    // The Responses API renamed `max_tokens` / `max_completion_tokens`
    // (Chat Completions) to `max_output_tokens`. Sending the old names returns
    // 400 "Unsupported parameter".
    const maxOut = body.max_completion_tokens ?? body.max_tokens;
    if (typeof maxOut === 'number' && maxOut > 0) {
      transformed.max_output_tokens = maxOut;
    }

    if (body.tools?.length) {
      // Chat Completions shape: { type: 'function', function: { name, description, parameters } }
      // Responses API shape:    { type: 'function', name, description, parameters, strict }
      // Without this flattening the Responses API returns
      // 400 "Missing required parameter: 'tools[0].name'".
      transformed.tools = body.tools.map((t: any) => {
        if (t?.type === 'function' && t.function && typeof t.function === 'object') {
          return {
            type:        'function',
            name:        t.function.name,
            description: t.function.description,
            parameters:  t.function.parameters,
            strict:      typeof t.function.strict === 'boolean' ? t.function.strict : false,
          };
        }
        // Already flattened or unknown tool type — pass through unchanged.
        return t;
      });
    }

    if (body.response_format) {
      transformed.text = { format: body.response_format };
    }

    return transformed;
  }

  /**
   * Convert internal state messages (which may contain Anthropic-style
   * tool_use/tool_result content blocks) into proper OpenAI chat format:
   *
   * - Assistant messages with tool_use blocks → { role: "assistant", content, tool_calls }
   * - User messages with tool_result blocks → one { role: "tool", content, tool_call_id } per result
   * - Everything else → { role, content } with string content
   */
  protected convertToOpenAIMessages(messages: ChatMessage[]): any[] {
    const result: any[] = [];

    for (const m of messages) {
      // Skip legacy role:tool messages (we reconstruct them from content blocks)
      if (m.role === 'tool') continue;

      // --- Assistant message with Anthropic-style tool_use content blocks ---
      if (m.role === 'assistant' && Array.isArray(m.content)) {
        const toolUseBlocks = m.content.filter((b: any) => b?.type === 'tool_use');
        const textBlocks = m.content.filter((b: any) => b?.type === 'text' && b?.text?.trim());
        const textContent = textBlocks.map((b: any) => b.text).join('\n').trim() || '';

        if (toolUseBlocks.length > 0) {
          const toolCalls = toolUseBlocks.map((b: any) => ({
            id:       b.id,
            type:     'function' as const,
            function: {
              name:      b.name,
              arguments: typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {}),
            },
          }));

          // Alibaba / DashScope coding models require function.arguments to be
          // valid JSON.  When the LLM returns malformed arguments (e.g. a plain
          // string instead of a JSON object) we stored them as-is.  Re-validate
          // and wrap non-JSON strings so the next request doesn't get rejected.
          for (const tc of toolCalls) {
            const args = tc.function.arguments;
            if (typeof args === 'string') {
              try {
                JSON.parse(args);
              } catch {
                tc.function.arguments = JSON.stringify(args);
              }
            }
          }

          result.push({
            role:       'assistant',
            content:    textContent,
            tool_calls: toolCalls,
          });
          continue;
        }

        // Array content but no tool_use — flatten to string
        if (textContent) {
          result.push({ role: 'assistant', content: textContent });
        }
        continue;
      }

      // --- User message with Anthropic-style tool_result content blocks ---
      if (m.role === 'user' && Array.isArray(m.content)) {
        const contentArr = m.content as any[];
        const toolResultBlocks = contentArr.filter((b: any) => b?.type === 'tool_result');
        const imageBlocks = contentArr.filter((b: any) => b?.type === 'image');
        const textBlocks = contentArr.filter((b: any) => b?.type !== 'tool_result' && b?.type !== 'image');

        // Emit one role:tool message per tool_result block.
        // Images inside tool results are extracted and emitted as a separate
        // role:user message, since OpenAI-compatible APIs don't support
        // image_url content blocks in role:tool messages.
        const extractedImages: any[] = [];
        for (const block of toolResultBlocks) {
          if (Array.isArray(block.content)) {
            const textParts: string[] = [];
            for (const inner of block.content) {
              if (inner?.type === 'image' && inner?.source?.type === 'base64') {
                // Collect images to emit as a user message after all tool results
                extractedImages.push({
                  type:      'image_url',
                  image_url: { url: `data:${ inner.source.media_type };base64,${ inner.source.data }` },
                });
              } else if (inner?.type === 'text') {
                textParts.push(inner.text);
              }
            }
            result.push({
              role:         'tool',
              tool_call_id: block.tool_use_id,
              content:      textParts.join('\n') || JSON.stringify(block.content ?? ''),
            });
          } else {
            result.push({
              role:         'tool',
              tool_call_id: block.tool_use_id,
              content:      typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
            });
          }
        }

        // Emit extracted screenshot images as a user message so vision models can see them
        if (extractedImages.length > 0) {
          result.push({
            role:    'user',
            content: [
              { type: 'text', text: 'Here is the screenshot from the tool result above:' },
              ...extractedImages,
            ],
          });
        }

        // Build remaining content parts (text + images) as a user message
        const contentParts: any[] = [];
        for (const b of textBlocks) {
          const text = typeof b === 'string' ? b : (b.text ?? b.content ?? '');
          if (typeof text === 'string' && text.trim()) {
            contentParts.push({ type: 'text', text: text.trim() });
          }
        }
        for (const b of imageBlocks) {
          if (b?.source?.type === 'base64') {
            contentParts.push({
              type:      'image_url',
              image_url: { url: `data:${ b.source.media_type };base64,${ b.source.data }` },
            });
          }
        }
        if (contentParts.length > 0) {
          // Use array format only when images are present; plain string otherwise
          const hasImages = contentParts.some((p: any) => p.type === 'image_url');
          result.push({
            role:    'user',
            content: hasImages ? contentParts : contentParts.map((p: any) => p.text).join('\n'),
          });
        }
        continue;
      }

      // --- Standard string-content message ---
      const content = typeof m.content === 'string'
        ? m.content.trim()
        : String(m.content ?? '').trim();
      if (content) {
        result.push({ role: m.role, content });
      }
    }

    // Keep only complete call/result pairs. A partial parallel turn must not
    // leave orphan outputs (Responses rejects them on the next graph loop).
    const sanitized: any[] = [];
    for (let i = 0; i < result.length; i++) {
      const msg = result[i];
      if (msg.role === 'tool') continue; // orphan output
      if (msg.role !== 'assistant' || !msg.tool_calls?.length) {
        sanitized.push(msg);
        continue;
      }
      const outputs = new Map<string, any>();
      let end = i + 1;
      while (end < result.length && result[end].role === 'tool') {
        const output = result[end++];
        if (output.tool_call_id) outputs.set(output.tool_call_id, output);
      }
      const answered = msg.tool_calls.filter((call: any) => outputs.has(call.id));
      if (answered.length) {
        sanitized.push({ ...msg, tool_calls: answered });
        for (const call of answered) sanitized.push(outputs.get(call.id));
      } else if (msg.content) {
        const { tool_calls: _dropped, ...text } = msg;
        sanitized.push(text);
      }
      i = end - 1;
    }

    return sanitized;
  }

  /**
   * Extract a human-readable error message from a provider JSON error response.
   */
  protected parseProviderError(text: string): string {
    try {
      const json = JSON.parse(text);
      return json?.error?.message || json?.message || text;
    } catch {
      return text;
    }
  }

  /**
   * Build fetch options with Bearer token auth.
   * Override in subclass for custom auth headers.
   */
  protected buildFetchOptions(body: any, signal?: AbortSignal): RequestInit {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.apiKey) {
      headers.Authorization = `Bearer ${ this.apiKey }`;
    }

    return {
      method: 'POST',
      headers,
      body:   JSON.stringify(body),
      signal,
    };
  }

  private toOpenAiCompatibleRawResponse(localResponse: NormalizedResponse, model: string): any {
    const toolCalls = localResponse.metadata.tool_calls?.map((tc) => ({
      id:       tc.id,
      type:     'function',
      function: {
        name:      tc.name,
        arguments: JSON.stringify(tc.args ?? {}),
      },
    }));

    return {
      choices: [
        {
          message: {
            content: localResponse.content,
            ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: localResponse.metadata.finish_reason ?? FinishReason.Stop,
        },
      ],
      usage: {
        prompt_tokens:     localResponse.metadata.prompt_tokens ?? 0,
        completion_tokens: localResponse.metadata.completion_tokens ?? 0,
        total_tokens:      localResponse.metadata.tokens_used ??
          ((localResponse.metadata.prompt_tokens ?? 0) + (localResponse.metadata.completion_tokens ?? 0)),
      },
      model,
    };
  }
}
