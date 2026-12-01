// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { reactive } from 'vue';

/** A server as the rail lists it after a reload. */
export interface ConversationJoinNoticeServer {
  readonly id: string;
  readonly name: string;
}

/**
 * The approved mockup's join toast: "Joined <name> · it's on your rail". It shows only for a join Cloud
 * confirmed whose server is now on the reloaded rail, so the toast never claims something untrue. As in
 * the mockup's own JS (S.toast is cleared by the next click), it stays until the next interaction.
 */
export class ConversationJoinNotice {
  readonly state = reactive({ text: '' });

  /**
   * Shows the toast for a confirmed join. `joinedServerId` is null when the join failed or was not
   * confirmed; then nothing shows. The name comes from the rail, so a server missing there shows nothing.
   */
  confirmJoin(joinedServerId: string | null, rail: readonly ConversationJoinNoticeServer[]): boolean {
    const name = joinedServerId ? rail.find(server => server.id === joinedServerId)?.name.trim() : '';
    if (!name) return false;
    this.state.text = `Joined ${ name } · it's on your rail`;
    return true;
  }

  dismiss(): void {
    if (this.state.text) this.state.text = '';
  }
}
