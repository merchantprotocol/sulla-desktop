// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface RemoteParentThreadReference {
  deviceId: string;
  jobId: string;
  taskIndex: number;
}

/** Encodes the non-local parent of an executor job without pretending it is a chat thread. */
export class RemoteParentThreadId {
  static readonly PREFIX = 'remote-parent:';

  create(reference: RemoteParentThreadReference): string {
    return `${ RemoteParentThreadId.PREFIX }${ reference.deviceId }:${ reference.jobId }:${ reference.taskIndex }`;
  }

  parse(value: string | undefined): RemoteParentThreadReference | undefined {
    if (!value?.startsWith(RemoteParentThreadId.PREFIX)) return undefined;
    const parts = value.slice(RemoteParentThreadId.PREFIX.length).split(':');
    if (parts.length < 3) return undefined;
    const taskIndexText = parts.pop()!;
    const jobId = parts.slice(1).join(':');
    const taskIndex = Number(taskIndexText);
    if (!parts[0] || !jobId || !Number.isInteger(taskIndex) || taskIndex < 0) return undefined;
    return { deviceId: parts[0], jobId, taskIndex };
  }

  isRemote(value: string | undefined): boolean {
    return this.parse(value) !== undefined;
  }
}
