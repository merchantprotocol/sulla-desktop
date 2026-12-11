// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseLanguageModel, type ChatMessage, type NormalizedResponse, type LLMServiceConfig } from './BaseLanguageModel';
import { providerFetch } from './providerBroker';
import { getIntegrationService } from '../services/IntegrationService';
import { resolveFirstChatModel } from './ModelDiscoveryService';

/**
 * Google Gemini LLM provider.
 *
 * Handles Google-specific:
 * - /v1beta/models/{model}:generateContent endpoint
 * - API key as query param
 * - Gemini content/parts response format
 *
 * @extends BaseLanguageModel
 */
export class GoogleService extends BaseLanguageModel {
  protected declare config: LLMServiceConfig;
  private retryCount = 3;
  private defaultTimeoutMs = 60_000;
  private effort = '';

  override getContextWindow(): number {
    return 1_000_000;
  }

  override getEffort(): string { return this.effort }

  override setEffort(effort?: string): void {
    this.effort = typeof effort === 'string' ? effort.trim() : '';
  }

  /**
   * Create from IntegrationService credentials (active account).
   */
  static async create(): Promise<GoogleService> {
    const integrationService = getIntegrationService();
    const values = await integrationService.getFormValues('google');
    const valMap: Record<string, string> = {};
    for (const v of values) {
      valMap[v.property] = v.value;
    }

    const model = valMap.model || await resolveFirstChatModel('google', valMap.api_key);
    if (!model) throw new Error('Google returned no chat models; reconnect the account and choose a model');

    return new GoogleService({
      id:      'google',
      model,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey:  valMap.api_key || '',
    });
  }

  constructor(config: LLMServiceConfig) {
    super(config);
    this.config = config;
  }

  public setRetryCount(count: number): void {
    this.retryCount = Math.max(0, Math.min(10, count));
  }

  /** Seconds to wait for a request before giving up on it. */
  public setDefaultTimeoutSeconds(seconds: number): void {
    this.defaultTimeoutMs = Math.max(1, seconds) * 1000;
  }

  protected async healthCheck(): Promise<boolean> {
    return !!this.apiKey && !!this.baseUrl;
  }

  protected async sendRawRequest(messages: ChatMessage[], options: any): Promise<any> {
    const effectiveModel = options.model ?? this.model;
    const endpoint = `/models/${ effectiveModel }:generateContent`;
    const url = `${ this.baseUrl }${ endpoint }`;
    const body = this.buildRequestBody(messages, options);
    const conversationId = typeof options?.conversationId === 'string' ? options.conversationId : undefined;
    const nodeName = typeof options?.nodeName === 'string' ? options.nodeName : undefined;

    let lastError: unknown = null;

    for (let attempt = 0; attempt <= this.retryCount; attempt++) {
      try {
        if (options?.signal?.aborted) throw new DOMException('Operation aborted', 'AbortError');

        if (attempt > 0) {
          console.log(`[GoogleService] Retry ${ attempt }/${ this.retryCount } after ${ Math.pow(2, attempt - 1) }s backoff`);
          await new Promise(r => setTimeout(r, Math.pow(2, attempt - 1) * 1000));
          if (options?.signal?.aborted) throw new DOMException('Aborted during retry backoff', 'AbortError');
        }

        const signal = this.combinedSignal(options?.signal, this.defaultTimeoutMs);
        const fetchOpts = this.buildFetchOptions(body, signal);
        options?.onModelRequestStart?.();
        const res = await providerFetch(this.providerId ?? this.config.id, url, fetchOpts, options?.executionContext, {
          streaming:  false,
          injections: [{ field: 'api_key', target: 'header', name: 'x-goog-api-key', scheme: 'raw' }],
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
            lastError = new Error(`HTTP ${ res.status }: ${ text || res.statusText }`);
            console.warn(`[GoogleService] ${ res.status } on attempt ${ attempt + 1 }/${ this.retryCount + 1 }: ${ text || res.statusText }`);
            continue;
          }
          throw new Error(`HTTP ${ res.status }: ${ text || res.statusText }`);
        }

        const rawResponse = await res.json();

        // Detect empty completions — Gemini uses candidates[].content.parts[]
        const parts = rawResponse?.candidates?.[0]?.content?.parts;
        if (!parts?.length || (!parts.some((p: any) => p.text?.trim()) && !parts.some((p: any) => p.functionCall))) {
          const finishReason = rawResponse?.candidates?.[0]?.finishReason ?? 'unknown';
          console.warn(`[GoogleService] Provider returned empty response (finishReason=${ finishReason }, model=${ this.model })`);
          lastError = new Error(`Provider returned empty completion (finishReason=${ finishReason }, model=${ this.model }) — possible quota exhaustion, content filter, or model unavailability`);
          continue;
        }

        return rawResponse;
      } catch (err) {
        lastError = err;
        console.log(`[GoogleService] Error on attempt ${ attempt }:`, err);

        if (err instanceof Error && err.message.startsWith('HTTP 401:')) {
          const refreshed = await this.refreshCredentials();
          if (refreshed && attempt === 0) {
            console.log(`[GoogleService] Credentials refreshed after 401 — retrying`);
            continue;
          }
          break;
        }

        if (err instanceof Error && /HTTP 4\d\d:/.test(err.message) && !err.message.startsWith('HTTP 429:')) {
          break;
        }
      }
    }

    throw lastError ?? new Error(`All retries failed for ${ this.model }`);
  }

  /**
   * Build Google Gemini generateContent request body.
   */
  private buildRequestBody(messages: ChatMessage[], options: any): any {
    const sanitizedMessages = messages
      .filter(m => m.role !== 'tool')
      .map(m => {
        if (Array.isArray(m.content)) return { ...m };
        return {
          ...m,
          content: typeof m.content === 'string' ? m.content.trim() : String(m.content ?? '').trim(),
        };
      })
      .filter(m => {
        if (Array.isArray(m.content)) return m.content.length > 0;
        return typeof m.content === 'string' && m.content.length > 0;
      });

    const contents: any[] = sanitizedMessages.map(m => {
      const role = m.role === 'assistant' ? 'model' : m.role;
      if (Array.isArray(m.content)) {
        const parts: any[] = [];
        for (const block of m.content as any[]) {
          if (block?.type === 'image' && block?.source?.type === 'base64') {
            parts.push({ inlineData: { mimeType: block.source.media_type, data: block.source.data } });
          } else if (block?.type === 'tool_result' && Array.isArray(block.content)) {
            // Extract images nested inside tool_result blocks
            for (const inner of block.content) {
              if (inner?.type === 'image' && inner?.source?.type === 'base64') {
                parts.push({ inlineData: { mimeType: inner.source.media_type, data: inner.source.data } });
              } else if (inner?.type === 'text') {
                parts.push({ text: inner.text });
              }
            }
          } else if (block?.type === 'text' && block?.text) {
            parts.push({ text: block.text });
          } else {
            parts.push({ text: JSON.stringify(block) });
          }
        }
        return { role, parts: parts.length > 0 ? parts : [{ text: '' }] };
      }
      return { role, parts: [{ text: m.content }] };
    });

    return {
      contents,
      generationConfig: {
        maxOutputTokens: options.maxTokens,
        ...(this.effort ? { thinkingConfig: { thinkingLevel: this.effort.toUpperCase() } } : {}),
      },
    };
  }

  /**
   * Google uses API key as query param (or Bearer token).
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

  /**
   * Normalize Google Gemini response.
   */
  protected normalizeResponse(raw: any): NormalizedResponse {
    const finishReason = raw.candidates?.[0]?.finishReason;
    const content = raw.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    const usage = raw.usageMetadata ?? {};

    return {
      content:  content.trim(),
      metadata: {
        tokens_used:       (usage.promptTokenCount ?? 0) + (usage.candidatesTokenCount ?? 0),
        time_spent:        0,
        prompt_tokens:     usage.promptTokenCount ?? 0,
        completion_tokens: usage.candidatesTokenCount ?? 0,
        model:             this.model,
        tool_calls:        undefined,
        finish_reason:     this.normalizeFinishReason(finishReason),
        reasoning:         undefined,
        parsed_content:    undefined,
      },
    };
  }
}

// Factory
let googleInstance: GoogleService | null = null;

export async function getGoogleService(): Promise<GoogleService> {
  if (!googleInstance) {
    googleInstance = await GoogleService.create();
  }
  return googleInstance;
}

export function resetGoogleService(): void {
  googleInstance = null;
}
