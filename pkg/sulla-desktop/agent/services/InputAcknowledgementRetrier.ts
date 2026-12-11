// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '../../utils/logging';

export interface InputAcknowledgementLogger {
  log(line: string): void;
}

export interface InputAcknowledgementDelay {
  wait(milliseconds: number): Promise<void>;
}

export class TimerInputAcknowledgementDelay implements InputAcknowledgementDelay {
  wait(milliseconds: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
  }
}

/** Retries only the idempotent source-row acknowledgement; it never redispatches provider work. */
export class InputAcknowledgementRetrier {
  constructor(
    private readonly logger: InputAcknowledgementLogger = Logging.perf,
    private readonly delay: InputAcknowledgementDelay = new TimerInputAcknowledgementDelay(),
    private readonly retryDelaysMs: readonly number[] = [1_000, 5_000, 30_000],
  ) {}

  async acknowledge(inputIds: readonly string[], action: () => Promise<void> | void): Promise<boolean> {
    const ids = [...new Set(inputIds.map(id => String(id)).filter(Boolean))];
    let retryIndex = 0;

    while (true) {
      try {
        await action();
        return true;
      } catch {
        if (retryIndex >= this.retryDelaysMs.length) break;
        const attempt = retryIndex + 1;
        for (const id of ids) this.logger.log(`[InputAck] retry id=${ this.safeId(id) } attempt=${ attempt }`);
        await this.delay.wait(this.retryDelaysMs[retryIndex]);
        retryIndex++;
      }
    }

    for (const id of ids) this.logger.log(`[InputAck] gave up id=${ this.safeId(id) }`);
    return false;
  }

  private safeId(value: string): string {
    return value.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 200) || 'unknown';
  }
}
