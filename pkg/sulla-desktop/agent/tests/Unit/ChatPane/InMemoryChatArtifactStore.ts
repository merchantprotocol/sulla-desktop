// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatArtifactRecord, ChatArtifactRevision } from '@pkg/shared/chatArtifacts';

/** Thread-scoped artifact store with the same lookup rules as ChatArtifactModel (id or name, within one thread). */
export class InMemoryChatArtifactStore {
  readonly records: ChatArtifactRecord[] = [];
  private nextId = 0;

  async list(threadId: string, includeClosed = false): Promise<ChatArtifactRecord[]> {
    return this.records.filter(record => record.threadId === threadId && !record.isDeleted && (includeClosed || record.isOpen));
  }

  async get(threadId: string, idOrName: string, includeDeleted = false): Promise<ChatArtifactRecord | null> {
    return this.records.find(record => record.threadId === threadId && (record.id === idOrName || record.name === idOrName) && (includeDeleted || !record.isDeleted)) ?? null;
  }

  async create(input: { threadId: string; name: string; kind: any; content: string; status: any }): Promise<ChatArtifactRecord> {
    const now = new Date(0).toISOString();
    const record: ChatArtifactRecord = {
      id:                        `artifact-${ ++this.nextId }`,
      threadId:                  input.threadId,
      name:                      input.name,
      kind:                      input.kind,
      content:                   input.content,
      status:                    input.status,
      isOpen:                    true,
      isDeleted:                 false,
      version:                   1,
      filesRegistrationStatus:   'synced',
      filesRegistrationAttempts: 0,
      createdAt:                 now,
      updatedAt:                 now,
    };
    this.records.push(record);
    return { ...record };
  }

  async mutate(input: { threadId: string; idOrName: string; mutate: (current: ChatArtifactRecord) => Partial<ChatArtifactRecord> }): Promise<ChatArtifactRecord> {
    const record = await this.get(input.threadId, input.idOrName, true);
    if (!record) throw new Error(`Artifact "${ input.idOrName }" was not found in this chat.`);
    Object.assign(record, input.mutate({ ...record }), { version: record.version + 1 });
    return { ...record };
  }

  async history(): Promise<ChatArtifactRevision[]> { return [] }
  async revision(): Promise<ChatArtifactRevision | null> { return null }
  async recordFilesRegistration(): Promise<ChatArtifactRecord | null> { return null }
}
