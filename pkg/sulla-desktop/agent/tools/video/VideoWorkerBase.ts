// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, type ToolResponse } from '../base';
import { MediaCatalogService } from './MediaCatalogService';
import { VideoToolRuntime } from './VideoToolRuntime';

export abstract class VideoWorkerBase extends BaseTool {
  name = '';
  description = '';
  protected readonly catalog: MediaCatalogService;

  constructor(protected readonly runtime = new VideoToolRuntime()) {
    super();
    this.catalog = new MediaCatalogService(runtime.validation, runtime.probes, runtime.sessions);
  }

  protected async runWithInput(
    input: any,
    action: (runtime: VideoToolRuntime, catalog: MediaCatalogService, signal?: AbortSignal) => Promise<Record<string, unknown>>,
  ): Promise<ToolResponse> {
    const runtime = input?.target === 'vm' ? new VideoToolRuntime('vm') : this.runtime;
    const catalog = runtime === this.runtime ? this.catalog : new MediaCatalogService(runtime.validation, runtime.probes, runtime.sessions);
    const metadata = (this.state as any)?.metadata;
    const signals = [this.approvalSignal, metadata?.options?.abort?.signal]
      .filter((signal): signal is AbortSignal => Boolean(signal && typeof signal.addEventListener === 'function'));
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    return this.run(() => action(runtime, catalog, signal));
  }

  protected async run(action: () => Promise<Record<string, unknown>>): Promise<ToolResponse> {
    try {
      const result = await action();
      return { successBoolean: true, responseString: JSON.stringify(result) };
    } catch (error) {
      return { successBoolean: false, responseString: error instanceof Error ? error.message : String(error) };
    }
  }
}
