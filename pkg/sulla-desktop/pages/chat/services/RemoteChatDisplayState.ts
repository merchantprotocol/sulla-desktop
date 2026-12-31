// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { shallowRef, type InjectionKey, type ShallowRef } from 'vue';
import type { MacLinkRoute } from './MacLinkPeersClient';

export type RemoteChatDisplayDevice = {
  name: string;
  route: MacLinkRoute | 'reconnecting';
  rttMs?: number;
};

/** Shares the Composer's bound Mac Link peer with the chat chrome. */
export class RemoteChatDisplayState {
  readonly device: ShallowRef<RemoteChatDisplayDevice | null> = shallowRef<RemoteChatDisplayDevice | null>(null);

  update(device: RemoteChatDisplayDevice | null): void {
    this.device.value = device;
  }
}

export const RemoteChatDisplayStateKey: InjectionKey<RemoteChatDisplayState> = Symbol('chat:remote-display-state');
