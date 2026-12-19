// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { existsSync } from 'node:fs';
import path from 'node:path';

import type { TwilioCaller, TwilioClient } from '../../../../agent/integrations/twilio/TwilioClient';
import { TwilioVoiceBridgePortRegistry } from '../../../../agent/tools/twilio/TwilioVoiceBridgePort';
import type { ToolExecutionContext } from '../../../../agent/tools/executionContext';
import type { VaultBrokerServiceProvider } from '../../../../vault-broker/VaultBrokerServiceProvider';
import { ModelRepository, type ModelManifest } from '../../engine/ModelRepository';
import type { VoiceLogger } from '../../engine/VoiceEngines';
import voiceModelManifest from '../../models/voice-model-manifest.json';
import { TwilioVoiceBridgeProviderRegistry } from '../lifecycle/TwilioVoiceBridgeProviderRegistry';
import { TwilioVoiceShutdownRegistry } from '../lifecycle/TwilioVoiceShutdownRegistry';
import {
  TwilioVoiceDefaults,
  type TwilioVoiceBridgeModelsReady,
  type TwilioVoiceLogger,
} from '../TwilioVoiceTypes';
import { TwilioChatTurnRunner } from './TwilioChatTurnRunner';
import type { TwilioPlaybackTtsPort } from './TwilioVoicePlaybackPacer';
import {
  TwilioVoiceBridgeService,
  type TwilioBridgeConfigResponse,
  type TwilioVoiceBridgeTwilioApi,
  type TwilioVoiceCallRuntime,
  type TwilioVoiceRuntimeFactory,
} from './TwilioVoiceBridgeService';

const DEFAULT_RESTORE_TIMEOUT_MS = 5_000;
const RESTORE_AGENT_ID = 'twilio-voice-bridge';
const RESTORE_POD_ID = 'desktop-main';

export interface TwilioVoiceBrokerProviderPort {
  requireConfiguredCredentialBroker: VaultBrokerServiceProvider['requireConfiguredCredentialBroker'];
  issueLocalBrokerContext: VaultBrokerServiceProvider['issueLocalBrokerContext'];
}

export interface TwilioVoiceBridgeBootstrapOptions {
  twilioApi?: TwilioVoiceBridgeTwilioApi;
  runtimeFactory?: TwilioVoiceRuntimeFactory;
  brokerProvider?: TwilioVoiceBrokerProviderPort;
  createRestoreCaller?: (accountId: string | undefined, signal?: AbortSignal) => Promise<unknown>;
  userDataPath?: () => Promise<string> | string;
  ortEntryPath?: () => Promise<string> | string;
  restoreTimeoutMs?: number;
  shutdownRegistry?: TwilioVoiceShutdownRegistry;
  portRegistry?: TwilioVoiceBridgePortRegistry;
  providerRegistry?: TwilioVoiceBridgeProviderRegistry;
  logger?: TwilioVoiceLogger;
  forceReinstall?: boolean;
}

/**
 * Desktop Twilio REST adapter backed by `TwilioClient.createDesktop()` for
 * normal tool-invoked operations and a dedicated no-`approvalBridge` client
 * for bounded shutdown/crash webhook restore calls.
 */
class DesktopTwilioBridgeApiAdapter implements TwilioVoiceBridgeTwilioApi {
  private readonly restoreCallers: WeakSet<object>;
  private readonly brokerProviderOverride?: TwilioVoiceBrokerProviderPort;
  private desktopClient: TwilioClient | null = null;
  private restoreClient: TwilioClient | null = null;

  constructor(
    restoreCallers: WeakSet<object>,
    brokerProviderOverride?: TwilioVoiceBrokerProviderPort,
  ) {
    this.restoreCallers = restoreCallers;
    this.brokerProviderOverride = brokerProviderOverride;
  }

  async getConfig(accountId: string | undefined, caller: unknown): Promise<TwilioBridgeConfigResponse> {
    const client = await this.getClientForCaller(caller);
    return client.getConfig(caller as TwilioCaller, accountId);
  }

  async listNumbers(
    input: { accountId?: string; phoneNumber?: string },
    caller: unknown,
  ): Promise<unknown> {
    const client = await this.getClientForCaller(caller);
    return client.named('list_numbers', input as Record<string, unknown>, caller as TwilioCaller);
  }

  async updateNumber(
    input: {
      accountId?: string;
      phoneNumberSid: string;
      voiceUrl?: string;
      voiceMethod?: 'GET' | 'POST';
      voiceFallbackUrl?: string;
      voiceFallbackMethod?: 'GET' | 'POST';
    },
    caller: unknown,
  ): Promise<unknown> {
    const client = await this.getClientForCaller(caller);
    return client.named('update_number', input as Record<string, unknown>, caller as TwilioCaller);
  }

  async makeCall(
    input: {
      accountId?: string;
      from: string;
      to: string;
      url: string;
      method: 'POST';
      timeout?: number;
      statusCallback?: string;
    },
    caller: unknown,
  ): Promise<unknown> {
    const client = await this.getClientForCaller(caller);
    return client.named('make_call', input as Record<string, unknown>, caller as TwilioCaller);
  }

  private async getClientForCaller(caller: unknown): Promise<TwilioClient> {
    const isRestore = Boolean(caller && typeof caller === 'object' && this.restoreCallers.has(caller));
    if (isRestore) {
      return this.getRestoreClient();
    }
    return this.getDesktopClient();
  }

  private async getDesktopClient(): Promise<TwilioClient> {
    if (this.desktopClient) {
      return this.desktopClient;
    }
    const { TwilioClient: TwilioClientCtor } = await import('../../../../agent/integrations/twilio/TwilioClient');
    this.desktopClient = TwilioClientCtor.createDesktop();
    return this.desktopClient;
  }

  private async getRestoreClient(): Promise<TwilioClient> {
    if (this.restoreClient) {
      return this.restoreClient;
    }
    const [{ TwilioClient: TwilioClientCtor, TwilioError }, vaultBrokerMod] = await Promise.all([
      import('../../../../agent/integrations/twilio/TwilioClient'),
      import('../../../../vault-broker'),
    ]);
    const provider = this.brokerProviderOverride ?? vaultBrokerMod.configuredVaultBrokerProvider;

    this.restoreClient = new TwilioClientCtor({
      broker: provider.requireConfiguredCredentialBroker(),
      context: async (caller: TwilioCaller, accountId?: string): Promise<ToolExecutionContext> => {
        const execution = caller.revalidate ? await caller.revalidate() : caller.execution;
        if (!execution) {
          throw new TwilioError(403, 'This Twilio restore call is missing a trusted local broker context.');
        }
        const existing = execution.credential_scope;
        if (
          !execution.sub ||
          !execution.agent_id?.trim() ||
          !execution.pod_id?.trim() ||
          (existing?.integration_id && existing.integration_id !== 'twilio') ||
          (existing?.account_id && accountId && existing.account_id !== accountId) ||
          existing?.item_id ||
          existing?.repository ||
          execution.exp <= Math.floor(Date.now() / 1_000)
        ) {
          throw new TwilioError(403, 'This Twilio restore session is not authorized for Twilio.');
        }
        const scopedAccountId = accountId ?? existing?.account_id;
        return {
          ...execution,
          credential_scope: {
            integration_id: 'twilio',
            ...(scopedAccountId ? { account_id: scopedAccountId } : {}),
          },
        };
      },
    });
    return this.restoreClient;
  }
}

/**
 * Local voice stack runtime factory wiring `ModelRepository`, `OrtInferenceClient`,
 * `OrtSileroVad`, `OrtSmartTurn`, `WhisperOrtSpeechToText`, `KokoroTextToSpeech`,
 * `VoiceEngineSession`, and `TwilioChatTurnRunner`.
 *
 * All Electron and ORT imports are resolved lazily so Linux unit tests remain hermetic.
 */
class DesktopTwilioVoiceRuntimeFactory implements TwilioVoiceRuntimeFactory {
  private readonly userDataPathResolver?: () => Promise<string> | string;
  private readonly ortEntryPathResolver?: () => Promise<string> | string;
  private readonly activeOrtClients = new Set<{ dispose(): void }>();

  constructor(options: {
    userDataPath?: () => Promise<string> | string;
    ortEntryPath?: () => Promise<string> | string;
  } = {}) {
    this.userDataPathResolver = options.userDataPath;
    this.ortEntryPathResolver = options.ortEntryPath;
  }

  async createSessionRuntime(options: {
    voiceId?: string;
    logger: TwilioVoiceLogger;
  }): Promise<TwilioVoiceCallRuntime> {
    const [
      userDataDir,
      ortEntryPath,
      { OrtInferenceClient },
      { OrtSileroVad, OrtSmartTurn },
      { WhisperOrtSpeechToText },
      { VoiceEngineSession },
      { KokoroModuleSynthesizer },
      { KokoroTextToSpeech },
      kokoroMod,
    ] = await Promise.all([
      this.resolveUserDataPath(),
      this.resolveOrtEntryPath(),
      import('../../inference/OrtInferenceClient'),
      import('../../inference/OrtVoiceEngines'),
      import('../../inference/WhisperOrtSpeechToText'),
      import('../../engine/VoiceEngineSession'),
      import('../../tts/KokoroModuleSynthesizer'),
      import('../../tts/KokoroTextToSpeech'),
      import('../../kokoroTts'),
    ]);

    const voiceLogger: VoiceLogger = {
      debug: (message: string, details?: unknown) => {
        options.logger.debug?.(message, details && typeof details === 'object' ? (details as Record<string, unknown>) : { details });
      },
    };

    const models = new ModelRepository(
      () => userDataDir,
      voiceModelManifest as ModelManifest,
      { fetch: (url, init) => fetch(url, init) },
    );

    const ortClient = new OrtInferenceClient(
      ortEntryPath,
      5_000,
      3,
      1,
      undefined,
      (level, message, data) => {
        if (level === 'warn') {
          options.logger.warn?.(message, data);
        } else {
          options.logger.info?.(message, data);
        }
      },
    );
    this.activeOrtClients.add(ortClient);

    try {
      const vadModelPath = await models.resolve('vad-silero-onnx');
      let smartTurnModelPath: string | null = null;
      try {
        smartTurnModelPath = await models.resolve('eot-smart-turn-v3.2-cpu');
      } catch (err) {
        options.logger.warn?.('[TwilioVoiceBridgeBootstrap] Smart Turn model unavailable; proceeding with VAD only', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const vad = new OrtSileroVad(ortClient, vadModelPath, { now: () => Date.now() });
      const semanticEndOfTurn = smartTurnModelPath
        ? new OrtSmartTurn(ortClient, smartTurnModelPath, voiceLogger)
        : null;
      const stt = new WhisperOrtSpeechToText(models, ortClient, voiceLogger);

      // TwilioCallSessionController already splits sentences into Kokoro-sized chunks,
      // so pass a single-unit splitter so each sequential speak() yields one WAV buffer.
      const kokoroTts = new KokoroTextToSpeech(
        new KokoroModuleSynthesizer(),
        voiceLogger,
        {
          voiceKey: options.voiceId ?? null,
          splitter: {
            split: (text: string) => {
              const trimmed = text.trim();
              return trimmed ? [trimmed] : [];
            },
          },
        },
      );

      const voiceSession = new VoiceEngineSession(stt, kokoroTts, voiceLogger);
      voiceSession.startTurn({ mergePrevious: false });

      const tts: TwilioPlaybackTtsPort = {
        synthesizeWav: async (text: string, signal: AbortSignal): Promise<Uint8Array | null> => {
          if (signal.aborted) {
            return null;
          }
          const onAbort = () => {
            voiceSession.cancelTurn();
            try {
              kokoroMod.cancelKokoro();
            } catch {
              // Ignore cancel errors.
            }
          };
          signal.addEventListener('abort', onAbort, { once: true });
          let wav: Uint8Array | null = null;
          try {
            for await (const chunk of voiceSession.speak(text, () => undefined)) {
              if (signal.aborted) {
                return null;
              }
              if (chunk.data.byteLength > 0) {
                wav = chunk.data;
                break;
              }
            }
            return wav;
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
        },
        cancelTurn: () => {
          voiceSession.cancelTurn();
          try {
            kokoroMod.cancelKokoro();
          } catch {
            // Ignore cancel errors.
          }
        },
      };

      const chatTurnRunner = new TwilioChatTurnRunner({ logger: options.logger });

      let disposed = false;
      return {
        vad,
        semanticEndOfTurn,
        stt,
        tts,
        chatTurnRunner,
        voiceSession,
        dispose: () => {
          if (disposed) {
            return;
          }
          disposed = true;
          try {
            voiceSession.cancelTurn();
          } catch {
            // Ignore session cancel errors.
          }
          try {
            kokoroMod.cancelKokoro();
          } catch {
            // Ignore Kokoro cancel errors.
          }
          this.activeOrtClients.delete(ortClient);
          try {
            ortClient.dispose();
          } catch {
            // Ignore ORT dispose errors.
          }
        },
      };
    } catch (err) {
      this.activeOrtClients.delete(ortClient);
      try {
        ortClient.dispose();
      } catch {
        // Ignore ORT dispose errors during rollback.
      }
      throw err;
    }
  }

  async checkModelsReady(): Promise<TwilioVoiceBridgeModelsReady> {
    let silero = false;
    let smartTurn = false;
    let whisper = false;
    let kokoro = false;

    try {
      const userDataDir = await this.resolveUserDataPath();
      const modelsDir = path.join(userDataDir, 'voice-models');
      silero = existsSync(path.join(modelsDir, 'vad-silero-onnx.model'));
      smartTurn = existsSync(path.join(modelsDir, 'eot-smart-turn-v3.2-cpu.model'));
      whisper =
        existsSync(path.join(modelsDir, 'stt-whisper-tiny-encoder-q8.model')) &&
        existsSync(path.join(modelsDir, 'stt-whisper-tiny-decoder-merged-q8.model')) &&
        existsSync(path.join(modelsDir, 'stt-whisper-tiny-tokenizer.model'));
    } catch {
      // Leave ONNX readiness flags false if userData path is unavailable.
    }

    try {
      const { getKokoroStatus } = await import('../../kokoroTts');
      kokoro = getKokoroStatus().phase === 'ready';
    } catch {
      kokoro = false;
    }

    return { silero, smartTurn, whisper, kokoro };
  }

  disposeShared(): void {
    for (const client of [...this.activeOrtClients]) {
      this.activeOrtClients.delete(client);
      try {
        client.dispose();
      } catch {
        // Ignore ORT dispose errors.
      }
    }
  }

  private async resolveUserDataPath(): Promise<string> {
    if (this.userDataPathResolver) {
      return await this.userDataPathResolver();
    }
    const { app } = await import('electron');
    return app.getPath('userData');
  }

  private async resolveOrtEntryPath(): Promise<string> {
    if (this.ortEntryPathResolver) {
      return await this.ortEntryPathResolver();
    }
    const { app } = await import('electron');
    return path.join(app.getAppPath(), 'dist', 'app', 'voiceInferenceProcess.js');
  }
}

/**
 * Decorator around `TwilioVoiceBridgeTwilioApi` that captures the arming
 * caller's `execution.agent_id` during bridge startup so shutdown webhook
 * restore mints a local broker context for the same authorized agent.
 */
class ArmingCallerTrackingTwilioApi implements TwilioVoiceBridgeTwilioApi {
  constructor(
    private readonly inner: TwilioVoiceBridgeTwilioApi,
    private readonly onArmingCaller: (caller: unknown, resetIfMissing: boolean) => void,
  ) {}

  getConfig(accountId: string | undefined, caller: unknown): Promise<TwilioBridgeConfigResponse> {
    this.onArmingCaller(caller, true);
    return this.inner.getConfig(accountId, caller);
  }

  listNumbers(
    input: { accountId?: string; phoneNumber?: string },
    caller: unknown,
  ): Promise<unknown> {
    return this.inner.listNumbers(input, caller);
  }

  updateNumber(
    input: {
      accountId?: string;
      phoneNumberSid: string;
      voiceUrl?: string;
      voiceMethod?: 'GET' | 'POST';
      voiceFallbackUrl?: string;
      voiceFallbackMethod?: 'GET' | 'POST';
    },
    caller: unknown,
  ): Promise<unknown> {
    this.onArmingCaller(caller, false);
    return this.inner.updateNumber(input, caller);
  }

  makeCall(
    input: {
      accountId?: string;
      from: string;
      to: string;
      url: string;
      method: 'POST';
      timeout?: number;
      statusCallback?: string;
    },
    caller: unknown,
  ): Promise<unknown> {
    return this.inner.makeCall(input, caller);
  }
}

/**
 * Wires and registers the Desktop `TwilioVoiceBridgeService` into both
 * `TwilioVoiceBridgePortRegistry` and `TwilioVoiceBridgeProviderRegistry`
 * with a fresh-broker-context `createRestoreCaller` factory for safe quit teardown.
 */
export class TwilioVoiceBridgeBootstrap {
  private readonly options: TwilioVoiceBridgeBootstrapOptions;
  private readonly restoreCallers = new WeakSet<object>();
  private armingAgentId: string | undefined;

  constructor(options: TwilioVoiceBridgeBootstrapOptions = {}) {
    this.options = options;
  }

  /**
   * Static convenience entry point called from Desktop `background.ts`.
   */
  static install(options: TwilioVoiceBridgeBootstrapOptions = {}): TwilioVoiceBridgeService {
    return new TwilioVoiceBridgeBootstrap(options).install();
  }

  /**
   * Creates (or returns the already-registered) `TwilioVoiceBridgeService`
   * and binds it into both Desktop provider and agent tool port registries.
   */
  install(): TwilioVoiceBridgeService {
    const portRegistry = this.options.portRegistry ?? TwilioVoiceBridgePortRegistry.getInstance();
    const providerRegistry = this.options.providerRegistry ?? TwilioVoiceBridgeProviderRegistry.getInstance();

    if (!this.options.forceReinstall) {
      const existing = providerRegistry.getProvider<TwilioVoiceBridgeService>();
      if (existing) {
        portRegistry.register(existing);
        return existing;
      }
    }

    const restoreTimeoutMs = this.options.restoreTimeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS;
    const baseTwilioApi = this.options.twilioApi ?? new DesktopTwilioBridgeApiAdapter(
      this.restoreCallers,
      this.options.brokerProvider,
    );
    const twilioApi = new ArmingCallerTrackingTwilioApi(
      baseTwilioApi,
      (caller, resetIfMissing) => this.recordArmingCaller(caller, resetIfMissing),
    );
    const createRestoreCaller = this.options.createRestoreCaller ?? ((accountId, signal) =>
      this.mintDesktopRestoreCaller(accountId, signal, restoreTimeoutMs));
    const runtimeFactory = this.options.runtimeFactory ?? new DesktopTwilioVoiceRuntimeFactory({
      userDataPath: this.options.userDataPath,
      ortEntryPath: this.options.ortEntryPath,
    });

    const service = new TwilioVoiceBridgeService({
      twilioApi,
      runtimeFactory,
      createRestoreCaller,
      pinnedAllowedCallerE164: TwilioVoiceDefaults.DEFAULT_ALLOWED_CALLER_E164,
      pinnedForwardToE164: TwilioVoiceDefaults.DEFAULT_ALLOWED_CALLER_E164,
      shutdownRegistry: this.options.shutdownRegistry ?? TwilioVoiceShutdownRegistry.getInstance(),
      restoreTimeoutMs,
      logger: this.options.logger,
    });

    portRegistry.register(service);
    providerRegistry.setProvider(service);
    return service;
  }

  private recordArmingCaller(caller: unknown, resetIfMissing: boolean): void {
    if (!caller || typeof caller !== 'object' || this.restoreCallers.has(caller)) {
      return;
    }
    const execution = (caller as { execution?: { agent_id?: unknown } }).execution;
    const agentId = typeof execution?.agent_id === 'string' ? execution.agent_id.trim() : '';
    if (agentId.length > 0) {
      this.armingAgentId = agentId;
    } else if (resetIfMissing) {
      this.armingAgentId = undefined;
    }
  }

  /**
   * Mints a fresh short-lived Desktop local broker context (`podId: 'desktop-main'`)
   * at restore time so quitting hours after starting the bridge never fails with
   * an expired `TwilioCaller`.
   */
  private async mintDesktopRestoreCaller(
    accountId: string | undefined,
    signal: AbortSignal | undefined,
    restoreTimeoutMs: number,
  ): Promise<TwilioCaller> {
    if (signal?.aborted) {
      throw new Error('Twilio restore caller mint aborted before broker context issuance.');
    }

    const restoreAgentId = this.armingAgentId || RESTORE_AGENT_ID;
    const provider = this.options.brokerProvider ?? (await import('../../../../vault-broker')).configuredVaultBrokerProvider;
    const execution = await provider.issueLocalBrokerContext({
      agentId: restoreAgentId,
      podId: RESTORE_POD_ID,
      credentialScope: {
        integration_id: 'twilio',
        ...(accountId ? { account_id: accountId } : {}),
      },
      signal,
    });

    const caller: TwilioCaller = {
      execution,
      signal,
      deadlineAt: Date.now() + restoreTimeoutMs,
      channel: restoreAgentId,
      toolName: 'update_number',
    };
    this.restoreCallers.add(caller);
    return caller;
  }
}
