// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationJoinNotice } from './ConversationJoinNotice';

const rail = [{ id: 'garden-srv', name: 'Gardeners' }, { id: 'makers', name: 'Makers' }];

describe('ConversationJoinNotice', () => {
  it('shows the mockup toast with the joined server name once the join is confirmed and on the rail', () => {
    // risk: data accuracy; the toast must name the server the viewer actually joined
    const notice = new ConversationJoinNotice();
    expect(notice.confirmJoin('garden-srv', rail)).toBe(true);
    expect(notice.state.text).toBe('Joined Gardeners · it\'s on your rail');
  });

  it('never shows for a failed or unconfirmed join', () => {
    // risk: membership; a failed join must never tell the viewer they joined
    const notice = new ConversationJoinNotice();
    expect(notice.confirmJoin(null, rail)).toBe(false);
    expect(notice.state.text).toBe('');
  });

  it('never claims "it\'s on your rail" for a server the reloaded rail does not list', () => {
    // risk: data accuracy; a confirmed join that has not reached the rail must not claim it is there
    const notice = new ConversationJoinNotice();
    expect(notice.confirmJoin('elsewhere', rail)).toBe(false);
    expect(notice.confirmJoin('blank', [{ id: 'blank', name: '   ' }])).toBe(false);
    expect(notice.state.text).toBe('');
  });

  it('keeps the earlier toast off after a dismiss and replaces it on the next confirmed join', () => {
    // risk: data accuracy; a stale toast must not name an earlier server
    const notice = new ConversationJoinNotice();
    notice.confirmJoin('garden-srv', rail);
    notice.dismiss();
    expect(notice.state.text).toBe('');
    notice.confirmJoin('makers', rail);
    expect(notice.state.text).toBe('Joined Makers · it\'s on your rail');
  });
});
