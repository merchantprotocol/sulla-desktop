// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// risk: data loss — external agent/FUSE edits must notify live editors with exact before/after heads.
import * as Automerge from '@automerge/automerge';
import { describe, expect, it } from 'vitest';
import { editTextDocument, newTextDocument, utf8Text } from '../src/automergeText.js';
import { LiveTextSessions, type LiveEvent } from '../src/liveText.js';

describe('LiveTextSessions remote edits', () => {
  it('retains a UTF-8 BOM in service-side decoding used by live sessions and version merges', () => {
    // risk: data loss — the server must not drop the BOM on its first live flush.
    const text = '\uFEFFfirst\r\nsecond';
    expect(utf8Text(Buffer.from(text, 'utf8'))).toBe(text);
    expect(utf8Text(Buffer.from([0x66, 0x80]))).toBeUndefined();
  });

  it('emits a writer-attributed event with heads that resolve to before and after text', async() => {
    // risk: data loss — remote edits need a resolvable pre/post snapshot for conflict UI.
    const sessions = new LiveTextSessions(60_000);
    const id = 'remote-edit-test';
    const original = newTextDocument('before');
    sessions.open(id, original, async() => undefined);
    const peer = sessions.join(id, { name: 'editor', kind: 'user', owner: 'desktop-user', editable: true });
    const events:LiveEvent[] = [];
    const unsubscribe = sessions.subscribe(id, peer.peerId, event => events.push(event));
    const updated = editTextDocument(Automerge.clone(original), 'after');

    sessions.adopt(id, updated, { name: 'job-remote-writer', kind: 'agent', remote: true });

    const event = events.find((value):value is Extract<LiveEvent, {type:'remote-edit'}> => value.type === 'remote-edit');
    expect(event).toBeDefined();
    expect(event).toMatchObject({ type: 'remote-edit', writer: { name: 'job-remote-writer', kind: 'agent' } });
    expect(event!.headsBefore).not.toEqual(event!.headsAfter);
    const current = sessions.document(id)!;
    expect(Automerge.view(current, event!.headsBefore).text).toBe('before');
    expect(Automerge.view(current, event!.headsAfter).text).toBe('after');

    unsubscribe();
    await sessions.close();
  });

  it('does not announce a local writer as a remote edit', async() => {
    // risk: data integrity — local edits must not be presented as external changes.
    const sessions = new LiveTextSessions(60_000);
    const id = 'local-edit-test';
    const original = newTextDocument('before');
    sessions.open(id, original, async() => undefined);
    const peer = sessions.join(id, { name: 'editor', kind: 'user', owner: 'desktop-user', editable: true });
    const events:LiveEvent[] = [];
    const unsubscribe = sessions.subscribe(id, peer.peerId, event => events.push(event));
    sessions.adopt(id, editTextDocument(Automerge.clone(original), 'after'), { name: 'desktop-user', kind: 'user', remote: false });
    expect(events.some(event => event.type === 'remote-edit')).toBe(false);
    unsubscribe();
    await sessions.close();
  });
});
