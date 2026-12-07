// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import {
  withProviderExecutionTransport,
  type ProviderExecutionTransport,
} from '../../../languagemodels/ProviderExecutionTransport';

describe('ClaudeCodeService assistant message stream reconciliation', () => {
  it('replays the captured per-block CLI NDJSON without doubling the stored reply or streamed tokens', async() => {
    // Captured with Claude Code 2.1.329 against a loopback Anthropic SSE server; the prepended user replay is synthetic service input.
    // risk: duplicate narration enters textCollected/model history as well as being re-sent to the live bubble.
    class FixtureCliProcess extends EventEmitter {
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
      readonly pid = 4242;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      killed = false;

      constructor(lines: readonly string[]) {
        super();
        let openStreams = 2;
        const onStreamEnd = () => {
          if (--openStreams !== 0) return;
          this.exitCode = 0;
          this.emit('exit', 0, null);
          this.emit('close', 0, null);
        };
        this.stdout.once('end', onStreamEnd);
        this.stderr.once('end', onStreamEnd);
        queueMicrotask(() => {
          this.emit('spawn');
          for (const line of lines) this.stdout.write(`${ line }\n`);
          this.stdout.end();
          this.stderr.end();
        });
      }

      kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        this.killed = true;
        this.signalCode = signal;
        return true;
      }

      unref(): this { return this }
    }

    const fixture = readFileSync(new URL('./fixtures/ClaudeAssistantMessageStream-thinking-text.ndjson', import.meta.url), 'utf8')
      .trim()
      .split('\n');
    const process = new FixtureCliProcess(fixture);
    const configRef = 'synthetic-claude-fixture';
    const transport: ProviderExecutionTransport = {
      runtime: 'container',
      files: { write: async() => ({ path: '/synthetic/system-prompt.md', dispose: () => {} }) },
      context: input => ({
        runtime: 'container',
        provider: input.provider,
        conversationId: input.conversationId,
        auth: { kind: 'broker', opaqueConfigRef: configRef },
        session: {
          opaqueProviderConfigRef: configRef,
          providerConfig: {
            opaqueConfigRef: configRef,
            baseUrl: 'https://fixture.invalid',
            environment: {
              ANTHROPIC_API_KEY: 'synthetic-api-key',
              ANTHROPIC_BASE_URL: 'https://fixture.invalid',
            },
          },
        },
      }),
      spawn: () => process as unknown as ReturnType<ProviderExecutionTransport['spawn']>,
      terminate: () => {},
    };
    const service = new ClaudeCodeService() as any;
    // The test exercises the real NDJSON parser; session/context/usage persistence are external edges.
    service.getSession = async() => undefined;
    service.buildUserMessageContextPrefix = async() => '';
    service.usageRecorder.recordClaude = () => {};
    const tokens: string[] = [];
    const response = await withProviderExecutionTransport(transport, () => service.runClaude([
      { role: 'system', content: 'Synthetic stream-json test.' },
      { role: 'user', content: 'hi' },
    ], { onToken: token => tokens.push(token) }, { conversationId: 'synthetic-thread' }));

    expect(tokens.join('')).toBe('Checking the repo now.');
    expect(response.text).toBe('Checking the repo now.');
  });
});
