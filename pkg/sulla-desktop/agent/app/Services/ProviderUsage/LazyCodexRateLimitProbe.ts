// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { CodexLimitNormalizer } from './ProviderLimitNormalizers';
import type { UsageLimitSnapshot } from './ProviderUsageTypes';

type CodexProbe = { capture(): Promise<UsageLimitSnapshot | null> };

/**
 * Defers loading the Codex app-server probe and its transport/auth modules
 * until a limit refresh actually needs them. Those modules reach into the
 * desktop runtime (Electron, vault broker), so importing them eagerly made
 * every consumer of providerUsage pull in Electron at module load.
 */
export class LazyCodexRateLimitProbe implements CodexProbe {
  private probe: Promise<CodexProbe> | null = null;

  constructor(
    private readonly normalizer: CodexLimitNormalizer,
    private readonly now: () => Date,
  ) {}

  async capture(): Promise<UsageLimitSnapshot | null> {
    return (await this.load()).capture();
  }

  private load(): Promise<CodexProbe> {
    if (!this.probe) {
      this.probe = this.build().catch((error) => {
        this.probe = null;
        throw error;
      });
    }
    return this.probe;
  }

  private async build(): Promise<CodexProbe> {
    const [{ CodexRateLimitProbe }, transport, auth, pathsModule, { ModelCliStartAdmission }] = await Promise.all([
      import('./CodexRateLimitProbe'),
      import('../../../languagemodels/ProviderExecutionTransport'),
      import('../../../languagemodels/codexExecutionAuth'),
      import('@pkg/utils/paths'),
      import('../../../languagemodels/ModelCliStartAdmission'),
    ]);
    const paths = pathsModule.default;
    return new CodexRateLimitProbe(
      this.normalizer,
      transport.getProviderExecutionTransport,
      auth.resolveCodexExecutionAuth,
      () => paths.sullaRuntime,
      this.now,
      new ModelCliStartAdmission(),
    );
  }
}
