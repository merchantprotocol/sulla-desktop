// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface FunctionRuntimePostOptions {
  signal?: AbortSignal;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  safeErrors?: boolean;
}

/** HTTP boundary for function runtimes, with its acquisition and transport dependencies injected. */
export class FunctionRuntimeHttpClient {
  constructor(
    private readonly runtimeUrls: Record<string, string>,
    private readonly acquireRuntime: (runtime: string) => Promise<() => void>,
    private readonly fetcher: typeof fetch,
  ) {}

  async post(url: string, body: unknown, options: FunctionRuntimePostOptions = {}): Promise<any> {
    // Hold the runtime for the full request so the idle reaper cannot stop it mid-call.
    const runtime = Object.keys(this.runtimeUrls).find(name => url.startsWith(`${ this.runtimeUrls[name] }/`));
    const release = runtime ? await this.acquireRuntime(runtime) : () => undefined;
    const parseSafeResponse = (text: string): unknown => {
      try { return JSON.parse(text) } catch {
        if (options.safeErrors) throw new Error('FUNCTION_RUNTIME_FAILURE');
        return { detail: 'non-JSON response' };
      }
    };

    try {
      const serializedBody = JSON.stringify(body);
      if (typeof serializedBody !== 'string') throw new Error(options.safeErrors ? 'FUNCTION_RUNTIME_FAILURE' : 'Function runtime request is not serializable');
      if (options.maxRequestBytes !== undefined && Buffer.byteLength(serializedBody, 'utf8') > options.maxRequestBytes) {
        throw new Error('FUNCTION_REQUEST_TOO_LARGE');
      }
      const request: RequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: serializedBody,
      };
      if (options.signal) request.signal = options.signal;
      const response = await this.fetcher(url, request);
      let json: any;
      if (options.maxResponseBytes === undefined) {
        json = await response.json().catch(() => ({ detail: `non-JSON response (status ${ response.status })` }));
      } else {
        const declaredLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > options.maxResponseBytes) {
          await response.body?.cancel();
          throw new Error('FUNCTION_RESPONSE_TOO_LARGE');
        }
        const reader = response.body?.getReader();
        if (!reader) {
          if (response.body) throw new Error('FUNCTION_RESPONSE_UNAVAILABLE');
          const responseText = await response.text();
          if (Buffer.byteLength(responseText, 'utf8') > options.maxResponseBytes) throw new Error('FUNCTION_RESPONSE_TOO_LARGE');
          json = parseSafeResponse(responseText);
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
          json = parseSafeResponse(new TextDecoder().decode(bytes));
        }
      }
      if (!response.ok) {
        if (options.safeErrors) throw new Error('FUNCTION_RUNTIME_FAILURE');
        const detail = (json)?.detail ?? JSON.stringify(json);
        throw new Error(`HTTP ${ response.status }: ${ detail }`);
      }
      return json;
    } finally {
      release();
    }
  }
}
