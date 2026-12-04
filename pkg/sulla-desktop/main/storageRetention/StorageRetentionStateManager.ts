// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  StorageRetentionPolicyValidator,
  StorageRetentionReceiptValidator,
  type StorageRetentionState,
  type StorageRetentionStateRepository,
} from './StorageRetentionPolicy';

/** Serializes policy/receipt writes while exposing only validated path-free state. */
export class StorageRetentionStateManager {
  private readonly policyValidator = new StorageRetentionPolicyValidator();
  private readonly receiptValidator = new StorageRetentionReceiptValidator();
  private serial: Promise<void> = Promise.resolve();

  constructor(private readonly repository: StorageRetentionStateRepository) {}

  async read(): Promise<StorageRetentionState> {
    const state = await this.repository.read();
    return {
      version: 1,
      policy: this.policyValidator.validate(state.policy),
      lastRun: this.receiptValidator.validate(state.lastRun),
    };
  }

  async getState(): Promise<StorageRetentionState> {
    return structuredClone(await this.read());
  }

  async updatePolicy(input: unknown): Promise<StorageRetentionState['policy']> {
    const policy = this.policyValidator.validate(input);
    await this.update(state => ({ ...state, policy }));
    return structuredClone(policy);
  }

  async update(update: (state: StorageRetentionState) => StorageRetentionState): Promise<StorageRetentionState> {
    const operation = this.serial.then(async() => {
      const current = await this.repository.read();
      const next = update(structuredClone(current));
      await this.repository.write(next);
      return structuredClone(next);
    });
    this.serial = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
