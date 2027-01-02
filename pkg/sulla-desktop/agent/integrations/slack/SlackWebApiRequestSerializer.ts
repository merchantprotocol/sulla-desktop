// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SlackWebApiEncodingPolicy, type SlackWebApiEncodingMode } from './SlackWebApiEncodingPolicy';

export interface SerializedSlackWebApiRequest {
  readonly method: string;
  readonly mode: SlackWebApiEncodingMode;
  readonly httpMethod: 'POST';
  readonly contentType: string;
  readonly body: string | Record<string, unknown>;
}

export class SlackWebApiRequestSerializer {
  constructor(private readonly policy: SlackWebApiEncodingPolicy = new SlackWebApiEncodingPolicy()) {}

  public serialize(method: string, body: Record<string, unknown> | undefined | null): SerializedSlackWebApiRequest {
    const normalizedMethod = this.policy.validateMethod(method);
    const source: Record<string, unknown> = body == null || typeof body !== 'object' || Array.isArray(body) ? {} : body;
    const mode = this.policy.resolve(normalizedMethod);

    if (mode === 'form') {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined || value === null || typeof value === 'function' || typeof value === 'symbol') continue;
        if (typeof value === 'string') {
          params.set(key, value);
        } else if (typeof value === 'boolean') {
          params.set(key, value ? 'true' : 'false');
        } else if (typeof value === 'number') {
          if (Number.isFinite(value)) params.set(key, String(value));
        } else if (typeof value === 'bigint') {
          params.set(key, value.toString());
        } else if (value instanceof Date) {
          if (!Number.isNaN(value.getTime())) params.set(key, value.toISOString());
        } else {
          const encoded = JSON.stringify(value);
          if (encoded !== undefined) params.set(key, encoded);
        }
      }

      return {
        method: normalizedMethod,
        mode,
        httpMethod: 'POST',
        contentType: 'application/x-www-form-urlencoded; charset=utf-8',
        body: params.toString(),
      };
    }

    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (key === '__proto__' || value === undefined || typeof value === 'function' || typeof value === 'symbol') {
        continue;
      }
      clean[key] = value;
    }
    return {
      method: normalizedMethod,
      mode,
      httpMethod: 'POST',
      contentType: 'application/json; charset=utf-8',
      body: clean,
    };
  }
}
