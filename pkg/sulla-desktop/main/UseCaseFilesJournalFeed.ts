// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesChangeFeed } from './sullaFilesChangeFeed';

export interface UseCaseFilesJournalChange {
  fileId?: string;
  path?: string;
}

type JournalChangeSummary = { seq:string; paths:string[]; fileIds?:string[]; more:boolean };
type FilesRequest = (endpoint:string, init?:RequestInit) => Promise<Response>;

/** Use-case projection subscriber backed by the shared FilesChangeFeed long-poll implementation. */
export class UseCaseFilesJournalFeed {
  private readonly feed:FilesChangeFeed;

  constructor(
    readonly collectionId:string,
    private readonly request:FilesRequest,
    changed:(changes:readonly UseCaseFilesJournalChange[]) => Promise<void>,
    log:(message:string) => void,
  ) {
    this.feed = new FilesChangeFeed(
      (after, head, signal) => this.read(after, head, signal),
      async(_seq, paths, fileIds) => {
        const changes:UseCaseFilesJournalChange[] = [
          ...fileIds.map(fileId => ({ fileId })),
          ...paths.map(path => ({ path })),
        ];
        if (changes.length) await changed(changes);
      },
      log,
    );
  }

  /** Baseline before the single startup reconciliation, then keep one request parked in Files. */
  start():Promise<void> { return this.feed.startAndWait() }

  stop():void { this.feed.stop() }

  private async read(after:string, head:boolean, signal?:AbortSignal):Promise<JournalChangeSummary> {
    const query = new URLSearchParams({ after, changesOnly:'true' });
    if (head) query.set('head', 'true');
    else query.set('waitMs', '25000');
    const endpoint = `/v1/collections/${ encodeURIComponent(this.collectionId) }/journal?${ query.toString() }`;
    const response = await this.request(endpoint, signal ? { signal } : undefined);
    if (!response.ok) throw new Error(`Files journal request failed (${ response.status })`);
    return response.json() as Promise<JournalChangeSummary>;
  }
}
