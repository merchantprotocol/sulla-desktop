// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { AgentDmCloudError } from '../../../../main/cloud/AgentDmCloudError';
import { AgentDmDeliveryReceiptReporter, type AgentDmDeliveryReceiptClient, type AgentDmDeliveryReceiptLogger } from '../../../../main/cloud/AgentDmDeliveryReceiptReporter';

class FakeReceiptClient implements AgentDmDeliveryReceiptClient {
  readonly calls: Array<{ dmId: string; messageId: string }> = [];
  constructor(private readonly outcomes: unknown[] = []) {}
  async markDelivered(dmId: string, messageId: string): Promise<void> {
    this.calls.push({ dmId, messageId });
    const outcome = this.outcomes.shift();
    if (outcome !== undefined) throw outcome;
  }
}

class FakeReceiptLogger implements AgentDmDeliveryReceiptLogger {
  readonly infos: string[] = [];
  readonly warnings: string[] = [];
  info(message: string): void { this.infos.push(message); }
  warn(message: string): void { this.warnings.push(message); }
}

describe('AgentDmDeliveryReceiptReporter', () => {
  it('marks a delivered message once on success', async() => { // risk: duplicate receipt writes
    const client = new FakeReceiptClient();
    const logger = new FakeReceiptLogger();
    await new AgentDmDeliveryReceiptReporter(client, logger).report('dm-1', 'msg-1');
    expect(client.calls).toEqual([{ dmId: 'dm-1', messageId: 'msg-1' }]);
    expect(logger.infos[0]).toMatch(/^\[AgentDM\] delivery receipt/);
    expect(logger.warnings).toHaveLength(0);
  });

  it('does not retry a 404 and warns once', async() => { // risk: retrying a permanently unavailable DM
    const client = new FakeReceiptClient([new AgentDmCloudError('not_found', 404)]);
    const logger = new FakeReceiptLogger();
    const delay = vi.fn(async() => undefined);
    await new AgentDmDeliveryReceiptReporter(client, logger, delay).report('dm-1', 'msg-1');
    expect(client.calls).toHaveLength(1);
    expect(delay).not.toHaveBeenCalled();
    expect(logger.warnings).toHaveLength(1);
    expect(logger.warnings[0]).toMatch(/^\[AgentDM\] delivery receipt/);
  });

  it('retries a transient failure then succeeds with the base delay', async() => { // risk: offline delivery receipts are lost after one transient error
    const client = new FakeReceiptClient([new Error('temporary outage')]);
    const logger = new FakeReceiptLogger();
    const delay = vi.fn(async() => undefined);
    await new AgentDmDeliveryReceiptReporter(client, logger, delay).report('dm-1', 'msg-1');
    expect(client.calls).toHaveLength(2);
    expect(delay).toHaveBeenCalledWith(2_000);
    expect(logger.warnings).toHaveLength(0);
  });

  it('stops after maxAttempts, warns once, and resolves', async() => { // risk: unbounded retries can stall the delivery caller
    const client = new FakeReceiptClient([new Error('offline'), new Error('offline'), new Error('offline')]);
    const logger = new FakeReceiptLogger();
    const delay = vi.fn(async(_milliseconds: number) => undefined);
    const reporter = new AgentDmDeliveryReceiptReporter(client, logger, delay, 3, 2_000);
    await expect(reporter.report('dm-1', 'msg-1')).resolves.toBeUndefined();
    expect(client.calls).toHaveLength(3);
    expect(delay.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([2_000, 4_000]);
    expect(logger.warnings).toHaveLength(1);
  });
});
