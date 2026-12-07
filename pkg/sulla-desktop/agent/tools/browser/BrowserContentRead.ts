// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GuestBridge } from '@pkg/main/browserTabs/GuestBridge';
import type { ToolResponse } from '../base';

/** Holds the fill epoch and document generation for a whole browser tool read. */
export class BrowserContentRead {
  private readonly stamp: string;

  constructor(private readonly bridge: GuestBridge, private readonly assetId: string) {
    this.stamp = bridge.contentReadStamp();
  }

  changed(): boolean {
    return this.stamp !== this.bridge.contentReadStamp();
  }

  async restricted(): Promise<ToolResponse> {
    const stamp = this.bridge.contentReadStamp();
    const text = this.bridge.getCredentialFilledProjection() ? await this.bridge.getRestrictedMarkdown() : '';
    const page = this.bridge.getCredentialFilledProjection();
    return {
      successBoolean: true,
      responseString: page
        ? `[asset: ${ this.assetId }]\n# ${ page.title }\n**URL**: ${ page.url }\n\n${ stamp === this.bridge.contentReadStamp() ? text : '' }`
        : `[asset: ${ this.assetId }] Page changed during this read. Read it again.`,
    };
  }
}
