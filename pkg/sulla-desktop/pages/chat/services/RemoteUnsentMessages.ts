// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { asMessageId, type MessageId } from '../types/chat';

import type { ChatController }        from '../controller/ChatController';
import type { Message, UserMessage }  from '../models/Message';

/** What the unsent messages need from the open chat. */
export type UnsentMessageChat = Pick<ChatController, 'thread' | 'appendMessage' | 'updateMessage' | 'persistThread'>;

/**
 * A remote message the device has not received yet is part of the thread: a user message marked
 * `delivery: 'unsent'` (held, e.g. while the thread's stored copy is still being read) or
 * `'failed'` (the device didn't take it). It is saved like any other message, so closing the tab
 * or quitting keeps it, and it is always sent under its own id, so the device can't get it twice.
 */
export class RemoteUnsentMessages {
  constructor(private readonly chat: UnsentMessageChat) {}

  /** Add `text` to the thread now, shown and saved, to be sent later. */
  hold(text: string, stableId: MessageId = asMessageId(crypto.randomUUID())): UserMessage {
    const message: UserMessage = { kind: 'user', id: stableId, text, createdAt: Date.now(), delivery: 'unsent' };
    this.chat.appendMessage(message);
    this.chat.persistThread();
    return message;
  }

  /** The not-yet-delivered message `id`, if it is one. */
  find(id: string): UserMessage | undefined {
    const message = this.chat.thread.value.messages.find(candidate => candidate.id === id);
    return message?.kind === 'user' && message.delivery ? message : undefined;
  }

  /** The device did not take `id`: it stays in the thread, marked failed, ready to send again. */
  failed(id: MessageId): void {
    if (!this.find(id)) return;
    this.chat.updateMessage<UserMessage>(id, { delivery: 'failed' });
    this.chat.persistThread();
  }

  /** `messages` with `id` as an ordinary sent message (the device took it). */
  delivered(messages: readonly Message[], id: string): Message[] {
    return messages.map(message => message.id === id && message.kind === 'user' && message.delivery
      ? { ...message, delivery: undefined }
      : message);
  }

  /** The messages in `messages` the device has never received; a history catch-up must keep them. */
  local(messages: readonly Message[]): UserMessage[] {
    return messages.filter((message): message is UserMessage => message.kind === 'user' && !!message.delivery);
  }
}
