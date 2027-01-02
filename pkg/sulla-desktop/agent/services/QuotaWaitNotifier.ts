// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { QuotaReasonFormatter } from '../languagemodels/quota/QuotaReasonFormatter';

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { ProviderQuotaGate } from '../languagemodels/quota/ProviderQuotaGate';
import type { QuotaGateEvent } from '../languagemodels/quota/QuotaGateTypes';

export interface QuotaWaitNoticeTarget { conversationId: string; channel: string }
export interface QuotaWaitNoticeStore {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
}
export interface QuotaWaitNoticeDecision {
  requestQuestion(input: Pick<DecisionRecord, 'conversationId' | 'channel' | 'title' | 'questions'> & Partial<Pick<DecisionRecord, 'payload'>>,
    signal?: AbortSignal, options?: { reuseOpenQuestion?: boolean }): Promise<unknown>;
  subscribe?(listener: (record: DecisionRecord) => void): () => void;
}

export interface QuotaWaitNotifierActions {
  resolveAccountKey?(providerId: string, accountRef?: string): Promise<string | undefined>;
  alternativeProvider?(providerId: string): Promise<string | undefined>;
  switchAgents?(providerId: string, accountRef?: string): Promise<{ count: number; providerId?: string }>;
  resumeSwitched?(providerId: string, accountRef?: string): Promise<void>;
  reportAction?(message: string): Promise<void>;
}

interface QuotaWaitEpisodeStart { sinceMs: number; lastUntilMs: number }
interface QuotaWaitBlockedEvent {
  type: 'blocked';
  providerId: string;
  accountRef?: string;
  kind: 'quota' | 'rate_limit';
  untilMs: number;
  reason: string;
  sinceMs?: number;
}

/** One human-facing Decide notice for each provider/account wait episode. */
export class QuotaWaitNotifier {
  private static readonly ANNOUNCED_SETTING = 'providerQuotaWait:announcedEpisodes';
  private static readonly EPISODE_STARTS_SETTING = 'providerQuotaWait:episodeStarts';
  private static readonly EPISODE_MEMORY_MS = 60 * 60_000;
  private readonly formatter = new QuotaReasonFormatter();
  private readonly announced = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly episodeStarts = new Map<string, QuotaWaitEpisodeStart>();
  private unsubscribe?: () => void;
  private unsubscribeDecision?: () => void;
  private replayRetry?: ReturnType<typeof setTimeout>;
  private started = false;
  private disposed = false;
  private readonly handledDecisions = new Set<string>();
  private ledgerWrites: Promise<void> = Promise.resolve();

  constructor(
    private readonly gate: ProviderQuotaGate,
    private readonly decisions: QuotaWaitNoticeDecision,
    private readonly mainThread: () => Promise<QuotaWaitNoticeTarget | undefined>,
    private readonly affectedAgentCount: (providerId: string, accountRef?: string) => Promise<number>,
    private readonly warn: (message: string, error?: unknown) => void = (message, error) => console.warn(message, error),
    private readonly actions: QuotaWaitNotifierActions = {},
    private readonly ledger?: QuotaWaitNoticeStore,
  ) {}

  async start(): Promise<void> {
    this.disposed = false;
    this.unsubscribe ??= this.gate.onChange(event => {
      if (event.type === 'blocked') void this.notify({ ...event, type: 'blocked' }).catch(error => {
        this.warn('[QuotaWaitNotifier] Could not deliver quota notice; replaying the active waits.', error);
        this.replayNotices();
      });
      if (event.type === 'cleared' && event.cause !== 'expired') {
        void this.clearEpisode(event.providerId, event.accountRef).catch(error => this.warn('[QuotaWaitNotifier] Could not clear quota episode.', error));
      }
    });
    this.unsubscribeDecision ??= this.decisions.subscribe?.(record => {
      void this.handleAnswer(record).catch(error => this.warn('[QuotaWaitNotifier] Could not apply quota choice.', error));
    });
    if (this.started) return;
    this.started = true;
    this.replayNotices();
  }

  private replayNotices(): void {
    void this.replay().catch(error => {
      this.warn('[QuotaWaitNotifier] Could not replay quota notices; retrying in 5 seconds.', error);
      if (this.disposed || this.replayRetry) return;
      this.replayRetry = setTimeout(() => {
        this.replayRetry = undefined;
        this.replayNotices();
      }, 5_000);
      this.replayRetry.unref?.();
    });
  }

  private async replay(): Promise<void> {
    await this.gate.init();
    for (const entry of this.gate.activeEntries()) {
      await this.notify({
        type: 'blocked', providerId: entry.providerId, accountRef: entry.accountRef,
        kind: entry.kind, untilMs: entry.untilMs, reason: this.formatter.reason(entry),
        sinceMs: entry.sinceMs,
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.started = false;
    if (this.replayRetry) clearTimeout(this.replayRetry);
    this.replayRetry = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeDecision?.();
    this.unsubscribeDecision = undefined;
  }

  private async notify(event: QuotaWaitBlockedEvent): Promise<void> {
    if (event.kind !== 'quota') return;
    const episode = await this.episodeFor(event);
    if (this.announced.has(episode) || this.inFlight.has(episode)) return;
    this.inFlight.add(episode);
    try {
      if (await this.wasAnnounced(episode)) { this.announced.add(episode); return }
      const target = await this.mainThread();
      if (!target?.conversationId || !target.channel) return;
      const provider = this.formatter.providerLabel(event.providerId);
      const count = Math.max(1, await this.affectedAgentCount(event.providerId, event.accountRef));
      const noun = count === 1 ? 'agent' : 'agents';
      const reset = this.formatter.localTime(event.untilMs);
      const title = `${provider} quota wait until ${reset}`;
      const condition = `${provider} quota is used up on the connected account`;
      let alternative: string | undefined;
      if (this.actions.alternativeProvider) {
        try {
          const providerId = await this.actions.alternativeProvider(event.providerId);
          const label = providerId?.trim() ? this.formatter.providerLabel(providerId) : undefined;
          if (label?.toLowerCase() !== provider.toLowerCase()) alternative = label;
        } catch { /* An unavailable lookup should not prevent a quota notice. */ }
      } else {
        alternative = provider.toLowerCase() === 'claude' ? 'Codex' : 'Claude';
      }
      const example = alternative ? ` (e.g. ${alternative})` : '';
      const suchAs = alternative ? `, such as ${alternative}` : '';
      const question = `${condition}. Sulla paused ${count} ${noun} until ${reset}. Options: wait / switch those agents to another provider${example} / try now.`;
      await this.decisions.requestQuestion({
        conversationId: target.conversationId,
        channel: target.channel,
        title,
        questions: [{
          question,
          header: 'Quota wait',
          options: [
            { label: 'wait', description: 'Keep the affected agents parked until the provider wait clears.' },
            { label: 'switch', description: `Move affected agents to another connected provider${suchAs}.` },
            { label: 'try now', description: 'Clear this provider/account wait and resume the agents.' },
          ],
        }],
        payload: { quotaWait: {
          providerId: event.providerId,
          ...(event.accountRef ? { accountRef: event.accountRef } : {}),
          untilMs: event.untilMs,
          kind: event.kind,
        } },
      }, undefined, { reuseOpenQuestion: true });
      await this.remember(episode);
      this.announced.add(episode);
    } finally {
      this.inFlight.delete(episode);
    }
  }

  private wasAnnounced(episode: string): Promise<boolean> {
    if (!this.ledger) return Promise.resolve(false);
    return this.serializeLedger(async() => (await this.readEpisodes()).includes(episode));
  }

  private async episodeFor(event: QuotaWaitBlockedEvent): Promise<string> {
    const identity = this.episodeIdentity(event.providerId, event.accountRef);
    const persistedStart = this.episodeStarts.get(identity) ?? await this.readEpisodeStart(identity);
    const observedStart = this.eventSinceMs(event) ?? this.gate.activeEntries().find(entry =>
      entry.providerId.toLowerCase() === event.providerId.toLowerCase()
      && (entry.accountRef ?? '') === (event.accountRef ?? ''))?.sinceMs;
    const now = Date.now();
    const sameEpisode = persistedStart !== undefined
      && now - persistedStart.lastUntilMs <= QuotaWaitNotifier.EPISODE_MEMORY_MS;
    const episode = {
      sinceMs: sameEpisode ? persistedStart.sinceMs : observedStart ?? now,
      lastUntilMs: event.untilMs,
    };
    this.episodeStarts.set(identity, episode);
    await this.rememberEpisodeStart(identity, episode);
    return `${identity}:${episode.sinceMs}`;
  }

  private eventSinceMs(event: QuotaWaitBlockedEvent): number | undefined {
    const value = (event as typeof event & { sinceMs?: unknown }).sinceMs;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  private async readEpisodeStart(identity: string): Promise<QuotaWaitEpisodeStart | undefined> {
    if (!this.ledger) return undefined;
    let value = await this.ledger.get(QuotaWaitNotifier.EPISODE_STARTS_SETTING, {});
    if (typeof value === 'string') { try { value = JSON.parse(value) } catch { value = {} } }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const start = (value as Record<string, unknown>)[identity];
    if (typeof start === 'number' && Number.isFinite(start)) return { sinceMs: start, lastUntilMs: start };
    if (!start || typeof start !== 'object' || Array.isArray(start)) return undefined;
    const record = start as Record<string, unknown>;
    return typeof record.sinceMs === 'number' && Number.isFinite(record.sinceMs)
      && typeof record.lastUntilMs === 'number' && Number.isFinite(record.lastUntilMs)
      ? { sinceMs: record.sinceMs, lastUntilMs: record.lastUntilMs } : undefined;
  }

  private rememberEpisodeStart(identity: string, episode: QuotaWaitEpisodeStart): Promise<void> {
    if (!this.ledger) return Promise.resolve();
    return this.serializeLedger(async() => {
      let value = await this.ledger!.get(QuotaWaitNotifier.EPISODE_STARTS_SETTING, {});
      if (typeof value === 'string') { try { value = JSON.parse(value) } catch { value = {} } }
      const starts = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : {};
      const next: Record<string, QuotaWaitEpisodeStart> = {};
      for (const [key, value] of Object.entries(starts).slice(-255)) {
        if (typeof value === 'number' && Number.isFinite(value)) next[key] = { sinceMs: value, lastUntilMs: value };
        else if (value && typeof value === 'object' && !Array.isArray(value)) {
          const record = value as Record<string, unknown>;
          if (typeof record.sinceMs === 'number' && Number.isFinite(record.sinceMs)
              && typeof record.lastUntilMs === 'number' && Number.isFinite(record.lastUntilMs)) {
            next[key] = { sinceMs: record.sinceMs, lastUntilMs: record.lastUntilMs };
          }
        }
      }
      next[identity] = episode;
      await this.ledger!.set(QuotaWaitNotifier.EPISODE_STARTS_SETTING, next, 'json');
    });
  }

  private clearEpisode(providerId: string, accountRef?: string): Promise<void> {
    const identity = this.episodeIdentity(providerId, accountRef);
    this.episodeStarts.delete(identity);
    if (!this.ledger) return Promise.resolve();
    return this.serializeLedger(async() => {
      let value = await this.ledger!.get(QuotaWaitNotifier.EPISODE_STARTS_SETTING, {});
      if (typeof value === 'string') { try { value = JSON.parse(value) } catch { value = {} } }
      if (!value || typeof value !== 'object' || Array.isArray(value) || !(identity in value)) return;
      const starts = { ...(value as Record<string, unknown>) };
      delete starts[identity];
      await this.ledger!.set(QuotaWaitNotifier.EPISODE_STARTS_SETTING, starts, 'json');
    });
  }

  private episodeIdentity(providerId: string, accountRef?: string): string {
    return `${providerId.toLowerCase()}:${accountRef ?? 'provider'}`;
  }

  private remember(episode: string): Promise<void> {
    if (!this.ledger) return Promise.resolve();
    return this.serializeLedger(async() => {
      const episodes = await this.readEpisodes();
      if (!episodes.includes(episode)) {
        episodes.push(episode);
        await this.ledger!.set(QuotaWaitNotifier.ANNOUNCED_SETTING, episodes.slice(-256), 'json');
      }
    });
  }

  private async readEpisodes(): Promise<string[]> {
    let value = await this.ledger!.get(QuotaWaitNotifier.ANNOUNCED_SETTING, []);
    if (typeof value === 'string') { try { value = JSON.parse(value) } catch { value = [] } }
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  }

  private serializeLedger<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.ledgerWrites.then(operation);
    this.ledgerWrites = next.then(() => undefined, () => undefined);
    return next;
  }

  private async handleAnswer(record: DecisionRecord): Promise<void> {
    if (record.status !== 'answered' || !record.id || this.handledDecisions.has(record.id)) return;
    const payload = record.payload?.quotaWait as Record<string, unknown> | undefined;
    const providerId = typeof payload?.providerId === 'string' ? payload.providerId : '';
    const accountRef = typeof payload?.accountRef === 'string' ? payload.accountRef : undefined;
    if (!providerId) return;
    const choice = (record.answers ?? []).flatMap(answer => answer.selected ?? []).map(value => value.trim().toLowerCase());
    if (!choice.length) return;
    this.handledDecisions.add(record.id);
    if (choice.some(value => value === 'try now')) {
      const accountKey = await this.actions.resolveAccountKey?.(providerId, accountRef);
      if (accountRef && !accountKey) {
        await this.actions.reportAction?.(`I couldn't verify the connected ${this.formatter.providerLabel(providerId)} account for this saved wait, so I left it parked.`);
        return;
      }
      this.gate.clear(providerId, accountKey);
      return;
    }
    if (!choice.some(value => value === 'switch')) return;
    const switched = await this.actions.switchAgents?.(providerId, accountRef);
    if (!switched) {
      await this.actions.reportAction?.(`I couldn't switch any parked ${this.formatter.providerLabel(providerId)} agents because no alternate connected provider route was available.`);
      return;
    }
    await this.actions.resumeSwitched?.(providerId, accountRef);
    const alternative = switched.providerId ? this.formatter.providerLabel(switched.providerId) : 'the alternate provider';
    await this.actions.reportAction?.(`I switched ${switched.count} parked agent${switched.count === 1 ? '' : 's'} to ${alternative} and resumed their queued work.`);
  }
}
