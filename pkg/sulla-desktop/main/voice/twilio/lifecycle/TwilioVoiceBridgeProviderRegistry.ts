// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Architecture-guard-compliant OOP registry decoupling the Twilio live voice
 * bridge service provider from CLI tool workers and shutdown wiring.
 */
export class TwilioVoiceBridgeProviderRegistry {
  private static instance: TwilioVoiceBridgeProviderRegistry | null = null;
  private provider: unknown = null;

  static getInstance(): TwilioVoiceBridgeProviderRegistry {
    if (!TwilioVoiceBridgeProviderRegistry.instance) {
      TwilioVoiceBridgeProviderRegistry.instance = new TwilioVoiceBridgeProviderRegistry();
    }
    return TwilioVoiceBridgeProviderRegistry.instance;
  }

  static setProvider<T>(provider: T): void {
    TwilioVoiceBridgeProviderRegistry.getInstance().setProvider(provider);
  }

  static getProvider<T>(): T | null {
    return TwilioVoiceBridgeProviderRegistry.getInstance().getProvider<T>();
  }

  static clear(): void {
    TwilioVoiceBridgeProviderRegistry.getInstance().clear();
  }

  setProvider<T>(provider: T): void {
    this.provider = provider;
  }

  getProvider<T>(): T | null {
    return (this.provider as T | null) ?? null;
  }

  clear(): void {
    this.provider = null;
  }
}
