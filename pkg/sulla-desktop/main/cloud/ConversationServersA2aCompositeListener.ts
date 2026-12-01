// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServersA2aRuntimeListener } from './ConversationServersA2aRuntime';

type CatchUpListener = Pick<ConversationServersA2aRuntimeListener, 'start' | 'stop' | 'onConnected' | 'onServersChanged' | 'onChannelChanged'> & {
  getLastCatchUpCount?(): number;
  getLastCatchUpMessageCount?(): number;
};

/** The periodic DM catch-up that runs while the listener is started (see ConversationAgentDmCatchUpPoller). */
export interface ConversationServersA2aDmPoller {
  start(): void;
  stop(): void;
}

/**
 * Runs the a2a-channel listener and the agent-DM listener under one runtime lifecycle.
 * Each catch-up runs both sides to completion so a failing side never starves the other;
 * the first failure is rethrown afterwards so the runtime schedules its retry.
 */
export class ConversationServersA2aCompositeListener implements ConversationServersA2aRuntimeListener {
  constructor(
    private readonly channels: CatchUpListener,
    private readonly dms: CatchUpListener,
    private readonly dmPoller?: ConversationServersA2aDmPoller,
  ) {}

  start(): void {
    this.channels.start();
    this.dms.start();
    this.dmPoller?.start();
  }

  stop(): void {
    this.dmPoller?.stop();
    this.channels.stop();
    this.dms.stop();
  }

  onConnected(): Promise<void> {
    return this.settleBoth(() => this.channels.onConnected(), () => this.dms.onConnected());
  }

  async onWakeCatchUp(): Promise<{ channelMessagesCaughtUp: number; dmMessagesCaughtUp: number }> {
    await this.onConnected();
    return {
      channelMessagesCaughtUp: this.channels.getLastCatchUpMessageCount?.() ?? 0,
      dmMessagesCaughtUp: this.dms.getLastCatchUpMessageCount?.() ?? 0,
    };
  }

  onServersChanged(): Promise<void> {
    return this.settleBoth(() => this.channels.onServersChanged(), () => this.dms.onServersChanged());
  }

  onChannelChanged(channelId: string): Promise<void> {
    return this.channels.onChannelChanged(channelId);
  }

  /** A DM id is the DM listener's channel id inside the `agent-dm` scope. */
  onDmChanged(dmId: string): Promise<void> {
    return this.dms.onChannelChanged(dmId);
  }

  private async settleBoth(first: () => Promise<void>, second: () => Promise<void>): Promise<void> {
    const results = await Promise.allSettled([
      Promise.resolve().then(first),
      Promise.resolve().then(second),
    ]);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
